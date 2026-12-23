import { randomBytes } from 'node:crypto';
import type { ConnectAuthenticationResolver, ConnectRequest } from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import type { WalletTransactionDb } from './db.js';
import { verifyConnectResponsePayload } from './grants.js';
import {
  activeResponseBinding,
  CONNECT_VERIFICATION_ATTEMPTS,
  hashUpgradeConfirmToken,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type ConnectorEnrollmentMeta,
  type EncryptedTransactionPayload,
  type VerifiedWalletSession,
  type WalletOwnerConsentSelection,
} from './types.js';

export interface VerificationRuntimeConfig {
  didResolver: ConnectAuthenticationResolver;
  defaultDwnEndpoints: readonly string[];
  production: boolean;
}

/**
 * Durably reserves 1 of 5 verification attempts in SQLite BEFORE async JWE decryption.
 * Does NOT consume an attempt when `status === 'awaiting_wallet'` (409 `connect-response-pending`).
 */
export function reserveConnectVerification(
  txDb: WalletTransactionDb,
  input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding },
): {
  attemptNumber: number;
  payload: EncryptedTransactionPayload;
  responseJwe: string;
  responsePrivateKey: Jwk;
  activeRequest: ConnectRequest;
  activeRequestDigest: string;
  walletEpk?: Jwk;
} {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired);
    const attemptCount = Number(row.attempt_count);

    if (status === 'failed' || attemptCount >= CONNECT_VERIFICATION_ATTEMPTS) {
      throw new WalletConnectError(
        'verification-attempts-exhausted',
        429,
        'Maximum verification attempts (5) exhausted.',
      );
    }

    if (status === 'awaiting_wallet') {
      throw new WalletConnectError(
        'connect-response-pending',
        409,
        'Wallet has not submitted a callback response yet.',
      );
    }

    if (status !== 'callback_received') {
      throw new WalletConnectError('transaction-not-active', 410, `Transaction is already ${status}.`);
    }

    txDb.assertOAuthBinding(row, input.expectedOAuthBinding);

    const payload = txDb.decryptPayload(input.transactionId, row.encrypted_payload as Uint8Array | null);
    if (!payload.secrets?.responseJwe || !payload.secrets?.responsePrivateKey) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing callback ciphertext.');
    }
    const binding = activeResponseBinding(payload);
    if (!binding) {
      throw new WalletConnectError('handshake-required', 409, 'Wallet handshake key is missing.');
    }

    const nextAttempt = attemptCount + 1;
    txDb.db
      .prepare(`UPDATE wallet_transactions SET attempt_count = ?, updated_at = ? WHERE transaction_id = ?`)
      .run(nextAttempt, decisionTime, input.transactionId);

    return {
      attemptNumber: nextAttempt,
      payload,
      responseJwe: payload.secrets.responseJwe,
      responsePrivateKey: payload.secrets.responsePrivateKey,
      activeRequest: binding.request,
      activeRequestDigest: binding.requestDigest,
      walletEpk: binding.handshakeKey,
    };
  });
}

/**
 * Returns the cached verified `ownerDid` for a transaction paused in
 * `wallet_verified_pending_consent`, without repeating callback decryption or DID resolution.
 */
export function getCachedVerifiedOwnerDid(txDb: WalletTransactionDb, transactionId: string): string | undefined {
  try {
    return txDb.runTransaction((decisionTime, markExpired) => {
      const row = txDb.db
        .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
        .get(transactionId) as { status: string; expires_at: number; encrypted_payload: Uint8Array | null } | undefined;
      if (!row || row.status !== 'wallet_verified_pending_consent' || !row.encrypted_payload) {
        return undefined;
      }
      if (Number(row.expires_at) <= decisionTime) {
        markExpired(transactionId);
        return undefined;
      }
      const payload = txDb.decryptPayload(transactionId, row.encrypted_payload);
      if (!payload.verifiedCallback || payload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
        markExpired(transactionId);
        return undefined;
      }
      return payload.verifiedCallback.ownerDid;
    });
  } catch {
    return undefined;
  }
}

function readCachedVerifiedCallback(
  txDb: WalletTransactionDb,
  transactionId: string,
  row: Record<string, unknown>,
  decisionTime: number,
  markExpired: (id: string) => void,
) {
  const payload = txDb.decryptPayload(transactionId, row.encrypted_payload as Uint8Array | null);
  if (!payload.verifiedCallback) {
    throw new WalletConnectError('integrity-failed', 500, 'Missing verified callback record.');
  }
  if (payload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
    markExpired(transactionId);
    throw new WalletConnectError('proof-expired', 410, 'Owner authentication proof expired.');
  }
  return {
    ownerDid: payload.verifiedCallback.ownerDid,
    session: payload.verifiedCallback.verifiedSession,
    ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
    ...(payload.connectorMeta ? { connectorMeta: payload.connectorMeta } : {}),
    ...(payload.ownerConsent ? { ownerConsent: payload.ownerConsent } : {}),
    alreadyVerified: true,
    hasConfirmationChallenge: Boolean(payload.verifiedCallback.confirmTokenHash),
  };
}

export interface VerifiedWalletCallbackResult {
  ownerDid: string;
  session: VerifiedWalletSession;
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  ownerConsent?: WalletOwnerConsentSelection;
  alreadyVerified: boolean;
  hasConfirmationChallenge: boolean;
}

const inflightVerificationsByDb = new WeakMap<
  WalletTransactionDb,
  Map<string, Promise<VerifiedWalletCallbackResult>>
>();

function getInflightVerifications(txDb: WalletTransactionDb): Map<string, Promise<VerifiedWalletCallbackResult>> {
  let map = inflightVerificationsByDb.get(txDb);
  if (!map) {
    map = new Map();
    inflightVerificationsByDb.set(txDb, map);
  }
  return map;
}

async function runWalletCallbackVerification(
  txDb: WalletTransactionDb,
  config: VerificationRuntimeConfig,
  input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding },
): Promise<VerifiedWalletCallbackResult> {
  const reserved = reserveConnectVerification(txDb, input);
  let verifiedProof: Awaited<ReturnType<typeof verifyConnectResponsePayload>>['verifiedProof'];
  let verifiedSession: VerifiedWalletSession;
  try {
    ({ verifiedProof, verifiedSession } = await verifyConnectResponsePayload({
      payload: reserved.payload,
      responseJwe: reserved.responseJwe,
      responsePrivateKey: reserved.responsePrivateKey,
      activeRequest: reserved.activeRequest,
      walletEpk: reserved.walletEpk,
      didResolver: config.didResolver,
      defaultDwnEndpoints: config.defaultDwnEndpoints,
      production: config.production,
    }));
  } catch {
    if (reserved.attemptNumber >= CONNECT_VERIFICATION_ATTEMPTS) {
      txDb.markFailedExhausted(input.transactionId);
      throw new WalletConnectError(
        'verification-attempts-exhausted',
        429,
        'Maximum verification attempts (5) exhausted; transaction secrets purged.',
      );
    }
    throw new WalletConnectError(
      'wallet-verification-failed',
      401,
      `Wallet response verification failed (${CONNECT_VERIFICATION_ATTEMPTS - reserved.attemptNumber} attempts remaining).`,
    );
  }

  return txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired, {
      expiredMessage: 'Wallet transaction expired during verification.',
    });
    if (status === 'wallet_verified_pending_consent') {
      return readCachedVerifiedCallback(txDb, input.transactionId, row, decisionTime, markExpired);
    }
    if (status !== 'callback_received') {
      throw new WalletConnectError('transaction-not-active', 409, 'Transaction already completed or cancelled.');
    }
    const nowSec = Math.floor(decisionTime / 1000);
    if (
      verifiedProof.audience !== reserved.payload.audience ||
      verifiedProof.challenge !== reserved.payload.challenge ||
      verifiedProof.requestDigest !== reserved.activeRequestDigest ||
      verifiedProof.expiresAt <= nowSec
    ) {
      throw new WalletConnectError('proof-expired', 410, 'Owner authentication proof expired or mismatched.');
    }

    // Re-decrypt the current row so concurrent `setOwnerConsent` updates during async DID resolution are preserved.
    const latestPayload = txDb.decryptPayload(input.transactionId, row.encrypted_payload as Uint8Array | null);
    const verifiedPayload: EncryptedTransactionPayload = {
      ...reserved.payload,
      ...(latestPayload.ownerConsent ? { ownerConsent: latestPayload.ownerConsent } : {}),
      secrets: undefined,
      verifiedCallback: {
        ownerDid: verifiedSession.ownerDid,
        proofExpiresAt: verifiedProof.expiresAt,
        verifiedSession,
      },
    };
    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET status = 'wallet_verified_pending_consent', encrypted_payload = ?, updated_at = ?
         WHERE transaction_id = ? AND status = 'callback_received'`,
      )
      .run(txDb.encryptPayload(input.transactionId, verifiedPayload), decisionTime, input.transactionId);

    return {
      ownerDid: verifiedSession.ownerDid,
      session: verifiedSession,
      ...(verifiedPayload.oauthBinding ? { oauthBinding: verifiedPayload.oauthBinding } : {}),
      ...(verifiedPayload.connectorMeta ? { connectorMeta: verifiedPayload.connectorMeta } : {}),
      ...(verifiedPayload.ownerConsent ? { ownerConsent: verifiedPayload.ownerConsent } : {}),
      alreadyVerified: false,
      hasConfirmationChallenge: false,
    };
  });
}

/**
 * Verifies the wallet callback once, purges transport secrets, and transitions
 * `callback_received -> wallet_verified_pending_consent` without mutating grants
 * or issuing an OAuth code. Reuses cached verified state on subsequent calls and
 * coalesces concurrent in-flight verifications per transaction ID.
 */
export async function verifyWalletCallbackOnce(
  txDb: WalletTransactionDb,
  config: VerificationRuntimeConfig,
  input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding },
): Promise<VerifiedWalletCallbackResult> {
  const cached = txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
    });
    if (status !== 'wallet_verified_pending_consent') return undefined;
    return readCachedVerifiedCallback(txDb, input.transactionId, row, decisionTime, markExpired);
  });
  if (cached) return cached;

  const inflightMap = getInflightVerifications(txDb);
  const existing = inflightMap.get(input.transactionId);
  if (existing) {
    return existing;
  }

  const pending = runWalletCallbackVerification(txDb, config, input).finally(() => {
    if (inflightMap.get(input.transactionId) === pending) {
      inflightMap.delete(input.transactionId);
    }
  });
  inflightMap.set(input.transactionId, pending);
  return pending;
}

/**
 * Issues a single-use confirmation token bound to the pending transaction, verified
 * owner DID, and initiating browser nonce (`HttpOnly; SameSite=Lax` cookie).
 * Persists only the SHA-256 hash while keeping status at `wallet_verified_pending_consent`.
 */
export function issueUpgradeConfirmationChallenge(
  txDb: WalletTransactionDb,
  input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    ownerConsentDraft?: WalletOwnerConsentSelection;
  },
): {
  confirmToken: string;
  browserNonce: string;
  ownerDid: string;
  session: VerifiedWalletSession;
  oauthBinding?: CanonicalOAuthBinding;
  ownerConsent?: WalletOwnerConsentSelection;
} {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, verifiedCallback } = txDb.loadPendingVerifiedTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
      statusMessage: 'Transaction cannot issue a confirmation challenge in its current state.',
    });

    const confirmToken = randomBytes(32).toString('base64url');
    const browserNonce = randomBytes(32).toString('base64url');
    const confirmTokenHash = hashUpgradeConfirmToken(
      input.transactionId,
      verifiedCallback.ownerDid,
      browserNonce,
      confirmToken,
    ).toString('hex');

    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      ...(input.ownerConsentDraft
        ? {
            ownerConsent: {
              ...(input.ownerConsentDraft.approvedScopes
                ? { approvedScopes: [...input.ownerConsentDraft.approvedScopes] }
                : {}),
              ...(input.ownerConsentDraft.allowedMemoryScopes
                ? { allowedMemoryScopes: [...input.ownerConsentDraft.allowedMemoryScopes] }
                : {}),
            },
          }
        : {}),
      verifiedCallback: {
        ...verifiedCallback,
        confirmTokenHash,
      },
    };

    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET encrypted_payload = ?, updated_at = ?
         WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
      )
      .run(txDb.encryptPayload(input.transactionId, nextPayload), decisionTime, input.transactionId);

    return {
      confirmToken,
      browserNonce,
      ownerDid: verifiedCallback.ownerDid,
      session: verifiedCallback.verifiedSession,
      ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
      ...(nextPayload.ownerConsent ? { ownerConsent: nextPayload.ownerConsent } : {}),
    };
  });
}

/**
 * Validates the browser consent session cookie + CSRF token for an active transaction
 * without mutating state. When `required` is true (production) or the transaction carries
 * a `browserConsentHash` (any HTML `/oauth/authorize` session), a valid cookie + CSRF token
 * is mandatory.
 */
export function assertBrowserConsentSession(
  txDb: WalletTransactionDb,
  input: {
    transactionId: string;
    browserNonce?: string;
    csrfToken?: string;
    required: boolean;
  },
): {
  verified: boolean;
  oauthBinding?: CanonicalOAuthBinding;
  ownerDid?: string;
} {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired);
    if (
      status !== 'awaiting_wallet' &&
      status !== 'callback_received' &&
      status !== 'wallet_verified_pending_consent'
    ) {
      throw new WalletConnectError('transaction-not-active', 409, `Transaction is already ${status}.`);
    }
    const payload = txDb.decryptPayload(input.transactionId, row.encrypted_payload as Uint8Array | null);
    const verified = txDb.assertBrowserConsentBinding(
      input.transactionId,
      payload,
      input.csrfToken,
      input.browserNonce,
      input.required,
    );
    return {
      verified,
      ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
      ...(payload.verifiedCallback ? { ownerDid: payload.verifiedCallback.ownerDid } : {}),
    };
  });
}

/**
 * Atomically validates confirmation binding (when required or when a challenge hash exists),
 * browser consent session binding (when required or present), transitions
 * `wallet_verified_pending_consent -> completed`, purges `encrypted_payload`,
 * and returns the verified session. Concurrent submissions can succeed at most once.
 */
export function consumeVerifiedTransaction(
  txDb: WalletTransactionDb,
  input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    confirmToken?: string;
    browserNonce?: string;
    requireConfirmation: boolean;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
  },
): {
  session: VerifiedWalletSession;
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  ownerConsent?: WalletOwnerConsentSelection;
  interactiveConsentVerified: boolean;
} {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, verifiedCallback } = txDb.loadPendingVerifiedTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
    });

    const interactiveConsentVerified = txDb.assertBrowserConsentBinding(
      input.transactionId,
      payload,
      input.browserConsentCsrf,
      input.browserConsentNonce,
      Boolean(input.requireBrowserConsent),
    );

    if (input.requireConfirmation || Boolean(verifiedCallback.confirmTokenHash)) {
      txDb.assertUpgradeConfirmBinding(input.transactionId, verifiedCallback, input.confirmToken, input.browserNonce);
    }

    const updateResult = txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET status = 'completed', completed_at = ?, encrypted_payload = NULL, updated_at = ?
         WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
      )
      .run(decisionTime, decisionTime, input.transactionId);
    if (Number(updateResult.changes) !== 1) {
      throw new WalletConnectError('transaction-not-pending-consent', 409, 'Confirmation has already been processed.');
    }

    return {
      session: verifiedCallback.verifiedSession,
      ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
      ...(payload.connectorMeta ? { connectorMeta: payload.connectorMeta } : {}),
      ...(payload.ownerConsent ? { ownerConsent: payload.ownerConsent } : {}),
      interactiveConsentVerified,
    };
  });
}

/**
 * Declines a pending verified confirmation after validating its single-use token,
 * browser nonce cookie, and browser consent session binding, purging confirmation
 * material and leaving prior grants intact.
 */
export function declinePendingConfirmation(
  txDb: WalletTransactionDb,
  input: {
    transactionId: string;
    confirmToken: string;
    browserNonce: string;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
  },
): void {
  txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, verifiedCallback } = txDb.loadPendingVerifiedTx(input.transactionId, decisionTime, markExpired, {
      checkProofExpiry: false,
    });
    txDb.assertBrowserConsentBinding(
      input.transactionId,
      payload,
      input.browserConsentCsrf,
      input.browserConsentNonce,
      Boolean(input.requireBrowserConsent),
    );
    txDb.assertUpgradeConfirmBinding(input.transactionId, verifiedCallback, input.confirmToken, input.browserNonce);
    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET status = 'cancelled', encrypted_payload = NULL, updated_at = ?
         WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
      )
      .run(decisionTime, input.transactionId);
  });
}

/** Binds the owner's consent selection (OAuth scopes + memory kinds) onto a pending wallet transaction. */
export function setOwnerConsent(
  txDb: WalletTransactionDb,
  transactionId: string,
  selection: WalletOwnerConsentSelection,
): void {
  txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(transactionId, decisionTime, markExpired);
    if (
      status !== 'awaiting_wallet' &&
      status !== 'callback_received' &&
      status !== 'wallet_verified_pending_consent'
    ) {
      throw new WalletConnectError('transaction-not-active', 409, 'Wallet transaction can no longer be updated.');
    }
    const payload = txDb.decryptPayload(transactionId, row.encrypted_payload as Uint8Array);
    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      ownerConsent: {
        ...(selection.approvedScopes ? { approvedScopes: [...selection.approvedScopes] } : {}),
        ...(selection.allowedMemoryScopes ? { allowedMemoryScopes: [...selection.allowedMemoryScopes] } : {}),
      },
    };
    txDb.db
      .prepare(`UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`)
      .run(txDb.encryptPayload(transactionId, nextPayload), decisionTime, transactionId);
  });
}
