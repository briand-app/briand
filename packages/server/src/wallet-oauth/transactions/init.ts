import { randomBytes } from 'node:crypto';
import {
  assertConnectPermissionRequests,
  assertConnectRequestAuthentication,
  buildWalletConnectUri,
  connectAuthenticationRequestDigest,
  randomToken,
  sealRequest,
  type ConnectRequest,
  type ConnectVerificationSymbol,
} from '@enbox/connect';
import { X25519 } from '@enbox/crypto';
import { Did, DidJwk } from '@enbox/dids';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { WalletTransactionDb } from './db.js';
import { buildReadOnlyConnectPermissionRequests } from './grants.js';
import {
  canonicalJson,
  CONNECT_TOKEN_RE,
  CONNECT_VERIFICATION_ATTEMPTS,
  DEFAULT_TTL_MS,
  hashBrowserConsentToken,
  MAX_TTL_MS,
  normalizeOAuthBinding,
  SUPPORTED_DID_METHODS,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type ConnectorEnrollmentMeta,
  type EncryptedTransactionPayload,
  type WalletConnectMode,
  type WalletTransactionStatus,
} from './types.js';

export interface BeginConnectConfig {
  issuerUrl: string;
  authAudience: string;
  walletConnectUrl: string;
  appName: string;
  production: boolean;
}

export interface BeginConnectInput {
  mode: WalletConnectMode;
  transportBaseUrl?: string;
  appName?: string;
  expectedOwnerDid?: string;
  scopeProtocols?: string[];
  extraDefinitions?: ModuleDefinition[];
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  challengeOverride?: string;
  ttlMs?: number;
  bindBrowserConsent?: boolean;
}

export async function beginConnectTransaction(
  txDb: WalletTransactionDb,
  config: BeginConnectConfig,
  input: BeginConnectInput,
): Promise<{
  transactionId: string;
  mode: WalletConnectMode;
  connectUri: string;
  authorizeUrl: string;
  callbackUrl: string;
  completeUrl: string;
  state: string;
  expiresAt: number;
  maxAttempts: number;
  browserConsent?: { browserNonce: string; csrfToken: string };
}> {
  const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_TTL_MS) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid transaction TTL.');
  }

  if (input.expectedOwnerDid !== undefined) {
    const parsed = Did.parse(input.expectedOwnerDid);
    if (
      !parsed ||
      parsed.uri !== input.expectedOwnerDid ||
      !SUPPORTED_DID_METHODS.includes(`did:${parsed.method}` as (typeof SUPPORTED_DID_METHODS)[number])
    ) {
      throw new WalletConnectError('invalid-input', 400, 'Unsupported expectedOwnerDid.');
    }
  }

  const base = (input.transportBaseUrl || config.issuerUrl).replace(/\/+$/, '');
  const baseParsed = new URL(base);
  if (config.production && baseParsed.protocol !== 'https:') {
    throw new WalletConnectError('invalid-input', 400, 'Production requires https:// transportBaseUrl.');
  }

  const signer = await DidJwk.create();
  const requestKey = randomBytes(32);
  const responsePrivateKey = await X25519.generateKey();
  const responseKey = await X25519.computePublicKey({ key: responsePrivateKey });
  const authorizeHandle = randomBytes(32).toString('base64url');
  const challenge = input.challengeOverride ?? randomBytes(32).toString('base64url');
  if (!CONNECT_TOKEN_RE.test(challenge)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid connect challenge token.');
  }
  const nonce = randomToken();
  const state = randomBytes(24).toString('base64url');

  const callbackUrl = `${base}/wallet/connect/callback`;
  const authorizeUrl = `${base}/wallet/connect/authorize/${authorizeHandle}.jwt`;
  const completeUrl = `${base}/wallet/connect/complete/${state}`;

  const { permissionRequests, scopeProtocols } = buildReadOnlyConnectPermissionRequests(
    input.scopeProtocols,
    input.extraDefinitions,
  );

  const request: ConnectRequest = {
    clientDid: signer.uri,
    appName: (input.appName || input.connectorMeta?.displayName || config.appName).slice(0, 256),
    requestType: 'connect',
    authentication: {
      version: 1,
      audience: config.authAudience,
      challenge,
    },
    permissionRequests,
    supportedDidMethods: [...SUPPORTED_DID_METHODS],
    nonce,
    state,
    responseKey,
    reply: {
      mode: 'direct_post',
      callbackUrl,
    },
    ...(input.expectedOwnerDid ? { expectedProviderDid: input.expectedOwnerDid } : {}),
  };

  assertConnectRequestAuthentication(request);
  assertConnectPermissionRequests(request.permissionRequests);

  const requestDigest = await connectAuthenticationRequestDigest(request);
  const requestJwe = await sealRequest({
    request,
    signer,
    encryption: { mode: 'dir', requestKey },
  });

  const normalizedOAuth = input.oauthBinding ? normalizeOAuthBinding(input.oauthBinding) : undefined;
  const oauthBindingHash = normalizedOAuth ? txDb.blindIndex('oauth-binding', canonicalJson(normalizedOAuth)) : null;

  const transactionId = `wtx_${randomBytes(24).toString('base64url')}`;
  const authorizeHandleHash = txDb.blindIndex('authorize-handle', authorizeHandle);
  const callbackStateHash = txDb.blindIndex('callback-state', state);
  const challengeHash = txDb.blindIndex('challenge', `${config.authAudience}\0${challenge}`);
  const browserConsent = input.bindBrowserConsent
    ? {
        browserNonce: randomBytes(32).toString('base64url'),
        csrfToken: randomBytes(32).toString('base64url'),
      }
    : undefined;
  const browserConsentHash = browserConsent
    ? hashBrowserConsentToken(transactionId, browserConsent.browserNonce, browserConsent.csrfToken).toString('hex')
    : undefined;

  const connectUri = buildWalletConnectUri({
    walletUri: config.walletConnectUrl,
    requestUri: authorizeUrl,
    encryptionKey: requestKey,
  });

  const payload: EncryptedTransactionPayload = {
    transactionId,
    mode: input.mode,
    audience: config.authAudience,
    challenge,
    authorizeHandle,
    callbackState: state,
    requestDigest,
    request,
    scopeProtocols,
    ...(input.expectedOwnerDid ? { expectedOwnerDid: input.expectedOwnerDid } : {}),
    ...(normalizedOAuth ? { oauthBinding: normalizedOAuth } : {}),
    ...(input.connectorMeta ? { connectorMeta: input.connectorMeta } : {}),
    ...(browserConsentHash ? { browserConsentHash } : {}),
    fetchedByWallet: false,
    secrets: {
      requestKeyB64u: requestKey.toString('base64url'),
      requestJwe,
      responsePrivateKey,
      connectUri,
    },
  };

  const publicMeta = {
    mode: input.mode,
    scopeProtocols,
    ...(normalizedOAuth ? { oauthBinding: normalizedOAuth } : {}),
    ...(input.connectorMeta ? { connectorMeta: input.connectorMeta } : {}),
    ...(input.expectedOwnerDid ? { expectedOwnerDid: input.expectedOwnerDid } : {}),
  };

  const encrypted = txDb.encryptPayload(transactionId, payload);

  const expiresAt = txDb.runTransaction(decisionTime => {
    const cleanupCutoff = decisionTime - 24 * 60 * 60_000;
    txDb.db
      .prepare(
        `DELETE FROM wallet_transport_indexes
         WHERE transaction_id IN (
           SELECT transaction_id FROM wallet_transactions
           WHERE expires_at <= ? AND status IN ('completed', 'expired', 'failed', 'cancelled')
         )`,
      )
      .run(cleanupCutoff);
    txDb.db
      .prepare(
        `DELETE FROM wallet_transactions
         WHERE expires_at <= ? AND status IN ('completed', 'expired', 'failed', 'cancelled')`,
      )
      .run(cleanupCutoff);

    const existingChallenge = txDb.db
      .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE challenge_hash = ?`)
      .get(challengeHash);
    if (existingChallenge) {
      throw new WalletConnectError(
        'challenge-already-registered',
        409,
        'Challenge has already been used (replay tombstone active).',
      );
    }
    const existingHandle = txDb.db
      .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE authorize_handle_hash = ?`)
      .get(authorizeHandleHash);
    const existingState = txDb.db
      .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`)
      .get(callbackStateHash);
    if (existingHandle || existingState) {
      throw new WalletConnectError('connect-identifier-conflict', 409, 'Connect transport identifier collision.');
    }

    const exp = decisionTime + ttlMs;
    txDb.db
      .prepare(
        `INSERT INTO wallet_transactions (
          transaction_id, mode, status, attempt_count, expires_at, created_at, updated_at,
          completed_at, oauth_binding_hash, callback_response_hash, public_meta_json, encrypted_payload
        ) VALUES (?, ?, 'awaiting_wallet', 0, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(
        transactionId,
        input.mode,
        exp,
        decisionTime,
        decisionTime,
        oauthBindingHash,
        JSON.stringify(publicMeta),
        encrypted,
      );

    txDb.db
      .prepare(
        `INSERT INTO wallet_transport_indexes (
          transaction_id, authorize_handle_hash, callback_state_hash, challenge_hash, created_at
        ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(transactionId, authorizeHandleHash, callbackStateHash, challengeHash, decisionTime);

    return exp;
  });

  return {
    transactionId,
    mode: input.mode,
    connectUri,
    authorizeUrl,
    callbackUrl,
    completeUrl,
    state,
    expiresAt,
    maxAttempts: CONNECT_VERIFICATION_ATTEMPTS,
    ...(browserConsent ? { browserConsent } : {}),
  };
}

/**
 * Public transport: serves the sealed request JWE while `status === 'awaiting_wallet'`.
 * Returns 410 once callback is submitted, expired, completed, cancelled, or failed; 404 if unknown.
 */
export function readAuthorizeJwt(
  txDb: WalletTransactionDb,
  authorizeHandle: string,
): { jwe: string; expiresAt: number } {
  if (!CONNECT_TOKEN_RE.test(authorizeHandle)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid authorize handle.');
  }
  const handleHash = txDb.blindIndex('authorize-handle', authorizeHandle);
  return txDb.runTransaction((decisionTime, markExpired) => {
    const idx = txDb.db
      .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE authorize_handle_hash = ?`)
      .get(handleHash) as { transaction_id: string } | undefined;
    if (!idx) {
      throw new WalletConnectError('request-not-found', 404, 'Connect request not found.');
    }
    const { row, status, expiresAt } = txDb.loadActiveTx(idx.transaction_id, decisionTime, markExpired, {
      notFoundCode: 'request-not-found',
      notFoundMessage: 'Connect request not found.',
      expiredMessage: 'Connect request has expired.',
    });
    if (status !== 'awaiting_wallet') {
      throw new WalletConnectError('request-unavailable', 410, 'Connect request is no longer available.');
    }

    const payload = txDb.decryptPayload(idx.transaction_id, row.encrypted_payload as Uint8Array | null);
    if (!payload.secrets?.requestJwe) {
      throw new WalletConnectError('request-unavailable', 410, 'Connect request unavailable.');
    }

    if (!payload.fetchedByWallet) {
      const updatedPayload: EncryptedTransactionPayload = {
        ...payload,
        fetchedByWallet: true,
      };
      txDb.db
        .prepare(`UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`)
        .run(txDb.encryptPayload(idx.transaction_id, updatedPayload), decisionTime, idx.transaction_id);
    }

    return { jwe: payload.secrets.requestJwe, expiresAt };
  });
}

/**
 * Public completion check (`GET /wallet/connect/complete/:state`).
 * Returns `true` ONLY when `status === 'completed'`.
 */
export function isConnectComplete(txDb: WalletTransactionDb, state: string): boolean {
  if (!CONNECT_TOKEN_RE.test(state)) {
    throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
  }
  const stateHash = txDb.blindIndex('callback-state', state);
  return txDb.runTransaction(decisionTime => {
    const idx = txDb.db
      .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`)
      .get(stateHash) as { transaction_id: string } | undefined;
    if (!idx) return false;
    const row = txDb.db
      .prepare(`SELECT status, expires_at FROM wallet_transactions WHERE transaction_id = ?`)
      .get(idx.transaction_id) as { status: string; expires_at: number } | undefined;
    if (!row) return false;
    void decisionTime;
    return row.status === 'completed';
  });
}

export function getPendingWalletUri(txDb: WalletTransactionDb, transactionId: string): string | undefined {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const row = txDb.db
      .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
      .get(transactionId) as { status: string; expires_at: number; encrypted_payload: Uint8Array | null } | undefined;
    if (!row || row.status !== 'awaiting_wallet') return undefined;
    if (Number(row.expires_at) <= decisionTime) {
      markExpired(transactionId);
      return undefined;
    }
    if (!row.encrypted_payload) return undefined;
    try {
      const payload = txDb.decryptPayload(transactionId, row.encrypted_payload);
      return payload.secrets?.connectUri;
    } catch {
      return undefined;
    }
  });
}

export function getTransactionStatus(
  txDb: WalletTransactionDb,
  transactionId: string,
): {
  transactionId: string;
  mode: WalletConnectMode;
  status: WalletTransactionStatus;
  hasWalletResponse: boolean;
  verificationSymbols?: ConnectVerificationSymbol[];
  attemptsUsed: number;
  attemptsRemaining: number;
  expiresAt: number;
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  expectedOwnerDid?: string;
} {
  return txDb.runTransaction((decisionTime, markExpired) => {
    const row = txDb.db.prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`).get(transactionId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
    }
    let status = String(row.status) as WalletTransactionStatus;
    const expiresAt = Number(row.expires_at);
    if (
      (status === 'awaiting_wallet' ||
        status === 'callback_received' ||
        status === 'wallet_verified_pending_consent') &&
      expiresAt <= decisionTime
    ) {
      markExpired(transactionId);
      status = 'expired';
    }
    const attemptsUsed = Number(row.attempt_count);
    const meta = JSON.parse(String(row.public_meta_json)) as {
      mode: WalletConnectMode;
      oauthBinding?: CanonicalOAuthBinding;
      connectorMeta?: ConnectorEnrollmentMeta;
      expectedOwnerDid?: string;
    };
    let verificationSymbols: ConnectVerificationSymbol[] | undefined;
    if ((status === 'awaiting_wallet' || status === 'callback_received') && row.encrypted_payload) {
      try {
        const payload = txDb.decryptPayload(transactionId, row.encrypted_payload as Uint8Array);
        if (payload.secrets?.verificationSymbols?.length === 3) {
          verificationSymbols = payload.secrets.verificationSymbols;
        }
      } catch {
        // Ignore decrypt errors on status poll
      }
    }
    return {
      transactionId,
      mode: meta.mode,
      status,
      hasWalletResponse:
        status === 'callback_received' || status === 'wallet_verified_pending_consent' || status === 'completed',
      ...(verificationSymbols ? { verificationSymbols } : {}),
      attemptsUsed,
      attemptsRemaining: Math.max(0, CONNECT_VERIFICATION_ATTEMPTS - attemptsUsed),
      expiresAt,
      ...(meta.oauthBinding ? { oauthBinding: meta.oauthBinding } : {}),
      ...(meta.connectorMeta ? { connectorMeta: meta.connectorMeta } : {}),
      ...(meta.expectedOwnerDid ? { expectedOwnerDid: meta.expectedOwnerDid } : {}),
    };
  });
}
