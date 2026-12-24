import type { ConnectRequest } from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import type { WalletTransactionStore } from '../wallet-transactions.js';
import { verifyConnectResponsePayload } from './grants.js';
import {
  activeResponseBinding,
  CONNECT_VERIFICATION_ATTEMPTS,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type EncryptedTransactionPayload,
  type VerifiedWalletSession,
} from './types.js';

function reserveConnectVerification(
  txDb: WalletTransactionStore,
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
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
    });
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

    const payload = txDb.decryptPayload(input.transactionId, row.encrypted_payload as Uint8Array | null);
    if (!payload.secrets?.responseJwe || !payload.secrets?.responsePrivateKey) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing callback ciphertext.');
    }
    const binding = activeResponseBinding(payload);
    if (!binding) throw new WalletConnectError('handshake-required', 409, 'Wallet handshake key is missing.');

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

function readCachedVerifiedCallback(
  txDb: WalletTransactionStore,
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
    alreadyVerified: true,
    pendingUpgradeConfirm: Boolean(payload.verifiedCallback.pendingUpgradeConfirm),
  };
}

type VerifiedWalletCallbackResult = ReturnType<typeof readCachedVerifiedCallback>;

const inflightVerifications = new WeakMap<WalletTransactionStore, Map<string, Promise<VerifiedWalletCallbackResult>>>();

export async function verifyWalletCallbackOnce(
  txDb: WalletTransactionStore,
  input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding },
): Promise<VerifiedWalletCallbackResult> {
  const cached = txDb.runTransaction((decisionTime, markExpired) => {
    const { row, status } = txDb.loadActiveTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
    });
    return status === 'wallet_verified_pending_consent'
      ? readCachedVerifiedCallback(txDb, input.transactionId, row, decisionTime, markExpired)
      : undefined;
  });
  if (cached) return cached;

  let inflight = inflightVerifications.get(txDb);
  if (!inflight) inflightVerifications.set(txDb, (inflight = new Map()));
  const existing = inflight.get(input.transactionId);
  if (existing) return existing;

  const pending = (async (): Promise<VerifiedWalletCallbackResult> => {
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
        didResolver: txDb.didResolver,
        defaultDwnEndpoints: txDb.defaultDwnEndpoints,
        production: txDb.production,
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

      const verifiedPayload: EncryptedTransactionPayload = {
        ...reserved.payload,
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
        alreadyVerified: false,
        pendingUpgradeConfirm: false,
      };
    });
  })().finally(() => {
    if (inflight.get(input.transactionId) === pending) inflight.delete(input.transactionId);
  });
  inflight.set(input.transactionId, pending);
  return pending;
}

/** Marks a verified pending transaction as awaiting explicit step-2 upgrade confirmation. */
export function markUpgradeConfirmationPending(
  txDb: WalletTransactionStore,
  input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding },
): void {
  txDb.runTransaction((decisionTime, markExpired) => {
    const { payload, verifiedCallback } = txDb.loadPendingVerifiedTx(input.transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: input.expectedOAuthBinding,
      statusMessage: 'Transaction cannot pause for upgrade confirmation in its current state.',
    });
    if (verifiedCallback.pendingUpgradeConfirm) return;
    const nextPayload: EncryptedTransactionPayload = {
      ...payload,
      verifiedCallback: { ...verifiedCallback, pendingUpgradeConfirm: true },
    };
    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET encrypted_payload = ?, updated_at = ?
         WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
      )
      .run(txDb.encryptPayload(input.transactionId, nextPayload), decisionTime, input.transactionId);
  });
}

export function assertBrowserConsentSession(
  txDb: WalletTransactionStore,
  input: { transactionId: string; browserNonce?: string; csrfToken?: string; required: boolean },
): { verified: boolean; oauthBinding?: CanonicalOAuthBinding; ownerDid?: string } {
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

export function consumeVerifiedTransaction(
  txDb: WalletTransactionStore,
  input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    requireConfirmation: boolean;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
    beforeConsume?: (ctx: {
      ownerDid: string;
      oauthBinding?: CanonicalOAuthBinding;
      interactiveConsentVerified: boolean;
    }) => void;
  },
): {
  session: VerifiedWalletSession;
  oauthBinding?: CanonicalOAuthBinding;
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
    if (input.requireConfirmation && !verifiedCallback.pendingUpgradeConfirm) {
      throw new WalletConnectError('confirm-mismatch', 403, 'Upgrade confirmation is not pending for this session.');
    }
    if (!input.requireConfirmation && verifiedCallback.pendingUpgradeConfirm) {
      throw new WalletConnectError('confirm-mismatch', 403, 'Explicit upgrade confirmation is required.');
    }
    input.beforeConsume?.({
      ownerDid: verifiedCallback.ownerDid,
      oauthBinding: payload.oauthBinding,
      interactiveConsentVerified,
    });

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
      interactiveConsentVerified,
    };
  });
}

export function declinePendingConfirmation(
  txDb: WalletTransactionStore,
  input: {
    transactionId: string;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
  },
): void {
  txDb.runTransaction((decisionTime, markExpired) => {
    const { payload } = txDb.loadPendingVerifiedTx(input.transactionId, decisionTime, markExpired, {
      checkProofExpiry: false,
    });
    txDb.assertBrowserConsentBinding(
      input.transactionId,
      payload,
      input.browserConsentCsrf,
      input.browserConsentNonce,
      Boolean(input.requireBrowserConsent),
    );
    txDb.db
      .prepare(
        `UPDATE wallet_transactions
         SET status = 'cancelled', encrypted_payload = NULL, updated_at = ?
         WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
      )
      .run(decisionTime, input.transactionId);
  });
}
