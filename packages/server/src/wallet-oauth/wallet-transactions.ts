import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  assertConnectPermissionRequests,
  assertConnectRequestAuthentication,
  buildWalletConnectUri,
  connectAuthenticationRequestDigest,
  randomToken,
  sealRequest,
  type ConnectAuthenticationResolver,
  type ConnectRequest,
  type ConnectVerificationSymbol,
} from '@enbox/connect';
import { X25519, type Jwk } from '@enbox/crypto';
import { createDidDhtMethod, Did, DidDht, DidJwk, UniversalResolver } from '@enbox/dids';
import { canonicalJson } from '@briand/shared/record-schema';
import { deriveHkdfKey, packKeyedEnvelope, unpackKeyedEnvelope } from '../crypto-seal.js';
import { DEFAULT_DWN_ENDPOINTS } from '../dwn-endpoints.js';
import { openSecureSqliteDatabase, runSqliteTx, secureSqliteFiles } from '../sqlite.js';
import * as channels from './transactions/channels.js';
import { buildReadOnlyConnectPermissionRequests } from './transactions/grants.js';
import {
  CIPHER_VERSION_PREFIX,
  CONNECT_TOKEN_RE,
  CONNECT_VERIFICATION_ATTEMPTS,
  DEFAULT_TTL_MS,
  hashBrowserConsentToken,
  MAX_TTL_MS,
  normalizeOAuthBinding,
  SUPPORTED_DID_METHODS,
  toHttpsAudience,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type EncryptedTransactionPayload,
  type WalletConnectMode,
  type WalletTransactionStatus,
  type WalletTransactionStoreOptions,
} from './transactions/types.js';
import * as verification from './transactions/verification.js';

export {
  WalletConnectError,
  type CanonicalOAuthBinding,
  type VerifiedWalletSession,
} from './transactions/types.js';
export { buildReadOnlyConnectPermissionRequests, buildReadOnlyPermissionRequest } from './transactions/grants.js';

export interface BeginConnectInput {
  mode: WalletConnectMode;
  transportBaseUrl?: string;
  appName?: string;
  expectedOwnerDid?: string;
  oauthBinding?: CanonicalOAuthBinding;
  challengeOverride?: string;
  ttlMs?: number;
  bindBrowserConsent?: boolean;
}

export class WalletTransactionStore {
  readonly db: DatabaseSync;
  readonly issuerUrl: string;
  readonly authAudience: string;
  readonly walletConnectUrl: string;
  readonly walletOrigin: string;
  readonly appName: string;
  readonly production: boolean;
  readonly defaultDwnEndpoints: string[];
  readonly didResolver: ConnectAuthenticationResolver;
  private readonly ownsDb: boolean;
  private readonly dbPath?: string;
  private readonly payloadKey: Buffer;
  private readonly indexKey: Buffer;
  private readonly now: () => number;

  constructor(options: WalletTransactionStoreOptions) {
    const keyBytes =
      typeof options.masterKey === 'string' ? Buffer.from(options.masterKey, 'utf8') : Buffer.from(options.masterKey);
    if (keyBytes.byteLength < 32) {
      throw new Error('WalletTransactionStore requires a masterKey of at least 32 bytes.');
    }

    this.production = Boolean(options.production);
    this.issuerUrl = options.issuerUrl.replace(/\/+$/, '');
    this.authAudience = toHttpsAudience(this.issuerUrl);
    this.walletConnectUrl = (options.walletConnectUrl || 'https://wallet.enbox.id/connect/app').replace(/\/+$/, '');
    this.walletOrigin = new URL(this.walletConnectUrl).origin;
    this.appName = (options.appName || 'Briand Connected Tools').slice(0, 256);
    this.defaultDwnEndpoints = [...(options.defaultDwnEndpoints ?? DEFAULT_DWN_ENDPOINTS)];
    this.now = options.now ?? Date.now;
    this.didResolver =
      options.didResolver ??
      new UniversalResolver({
        didResolvers: [options.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht, DidJwk],
      });
    this.payloadKey = deriveHkdfKey(keyBytes, 'enbox-wallet-oauth-storage-v1', `${this.authAudience}\0payload`, 32);
    this.indexKey = deriveHkdfKey(keyBytes, 'enbox-wallet-oauth-storage-v1', `${this.authAudience}\0indexes`, 32);

    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    } else {
      this.dbPath = options.dbPath || ':memory:';
      this.db = openSecureSqliteDatabase(this.dbPath);
      this.ownsDb = true;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS wallet_transactions (
        transaction_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('delegate-read')),
        status TEXT NOT NULL CHECK (
          status IN (
            'awaiting_wallet',
            'callback_received',
            'wallet_verified_pending_consent',
            'completed',
            'cancelled',
            'expired',
            'failed'
          )
        ),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        oauth_binding_hash TEXT,
        callback_response_hash TEXT,
        authorize_handle_hash TEXT NOT NULL UNIQUE,
        callback_state_hash TEXT NOT NULL UNIQUE,
        challenge_hash TEXT NOT NULL UNIQUE,
        public_meta_json TEXT NOT NULL,
        encrypted_payload BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_tx_status_exp
        ON wallet_transactions(status, expires_at);
    `);
    if (this.dbPath) secureSqliteFiles(this.dbPath);
  }

  blindIndex(domain: string, value: string): string {
    return createHmac('sha256', this.indexKey)
      .update(canonicalJson(['wallet-index-v1', this.authAudience, domain, value]), 'utf8')
      .digest('hex');
  }

  private buildPayloadAad(transactionId: string): Buffer {
    return Buffer.from(`wallet_transactions:${transactionId}:v1`, 'utf8');
  }

  encryptPayload(transactionId: string, payload: EncryptedTransactionPayload): Buffer {
    return packKeyedEnvelope(
      this.payloadKey,
      Buffer.from(canonicalJson(payload), 'utf8'),
      this.buildPayloadAad(transactionId),
      CIPHER_VERSION_PREFIX,
    );
  }

  decryptPayload(transactionId: string, encoded: Uint8Array | null): EncryptedTransactionPayload {
    if (!encoded || encoded.byteLength < 1 + 12 + 16 + 2 || encoded[0] !== CIPHER_VERSION_PREFIX[0]) {
      throw new WalletConnectError('integrity-failed', 500, 'Encrypted transaction payload is missing or corrupted.');
    }
    try {
      const plaintext = unpackKeyedEnvelope(
        this.payloadKey,
        encoded,
        this.buildPayloadAad(transactionId),
        CIPHER_VERSION_PREFIX,
      );
      const parsed = JSON.parse(plaintext.toString('utf8')) as EncryptedTransactionPayload;
      if (parsed.transactionId !== transactionId) throw new Error('Transaction ID mismatch');
      return parsed;
    } catch (err) {
      if (err instanceof WalletConnectError) throw err;
      throw new WalletConnectError('integrity-failed', 500, 'Transaction payload authentication failed.');
    }
  }

  /**
   * Synchronous `BEGIN IMMEDIATE` transaction via shared `runSqliteTx`.
   * Any expired transaction IDs marked during the operation are durably purged
   * (`status = 'expired', encrypted_payload = NULL`) even if the operation throws.
   */
  runTransaction<T>(operation: (decisionTime: number, markExpired: (transactionId: string) => void) => T): T {
    const decisionTime = this.now();
    const expiredIds = new Set<string>();
    const markExpired = (txId: string) => {
      expiredIds.add(txId);
    };
    try {
      return runSqliteTx(this.db, () => operation(decisionTime, markExpired), this.dbPath);
    } finally {
      if (expiredIds.size > 0) {
        runSqliteTx(
          this.db,
          () => {
            const stmt = this.db.prepare(
              `UPDATE wallet_transactions
               SET status = 'expired', encrypted_payload = NULL, updated_at = ?
               WHERE transaction_id = ?
                 AND status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent')`,
            );
            for (const txId of expiredIds) stmt.run(decisionTime, txId);
          },
          this.dbPath,
        );
      }
    }
  }

  assertOAuthBinding(
    row: Record<string, unknown>,
    expectedOAuthBinding: CanonicalOAuthBinding | undefined,
    message = 'OAuth request binding mismatch.',
  ): void {
    if (!expectedOAuthBinding) return;
    const expectedHash = this.blindIndex('oauth-binding', canonicalJson(normalizeOAuthBinding(expectedOAuthBinding)));
    if (row.oauth_binding_hash !== expectedHash) {
      throw new WalletConnectError('binding-mismatch', 400, message);
    }
  }

  loadActiveTx(
    transactionId: string,
    decisionTime: number,
    markExpired: (id: string) => void,
    options: {
      notFoundCode?: string;
      notFoundMessage?: string;
      expiredMessage?: string;
      expectedOAuthBinding?: CanonicalOAuthBinding;
      bindingMismatchMessage?: string;
    } = {},
  ): { row: Record<string, unknown>; status: WalletTransactionStatus; expiresAt: number } {
    const row = this.db.prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`).get(transactionId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      throw new WalletConnectError(
        options.notFoundCode ?? 'transaction-not-found',
        404,
        options.notFoundMessage ?? 'Wallet transaction not found.',
      );
    }
    const status = String(row.status) as WalletTransactionStatus;
    const expiresAt = Number(row.expires_at);
    if (expiresAt <= decisionTime || status === 'expired') {
      markExpired(transactionId);
      throw new WalletConnectError('request-expired', 410, options.expiredMessage ?? 'Wallet transaction has expired.');
    }
    this.assertOAuthBinding(row, options.expectedOAuthBinding, options.bindingMismatchMessage);
    return { row, status, expiresAt };
  }

  loadAwaitingPayload(
    lookup: { transactionId: string } | { column: 'authorize_handle_hash' | 'callback_state_hash'; hash: string },
    decisionTime: number,
    markExpired: (id: string) => void,
    options: { notFoundCode?: string; notFoundMessage?: string; unavailableMessage?: string } = {},
  ): {
    transactionId: string;
    row: Record<string, unknown>;
    payload: EncryptedTransactionPayload;
    secrets: NonNullable<EncryptedTransactionPayload['secrets']>;
    expiresAt: number;
  } {
    let transactionId: string;
    if ('transactionId' in lookup) {
      transactionId = lookup.transactionId;
    } else {
      const found = this.db
        .prepare(`SELECT transaction_id FROM wallet_transactions WHERE ${lookup.column} = ?`)
        .get(lookup.hash) as { transaction_id: string } | undefined;
      if (!found) {
        throw new WalletConnectError(
          options.notFoundCode ?? 'request-not-found',
          404,
          options.notFoundMessage ?? 'Connect request not found.',
        );
      }
      transactionId = found.transaction_id;
    }
    const { row, status, expiresAt } = this.loadActiveTx(transactionId, decisionTime, markExpired, {
      notFoundCode: options.notFoundCode,
      notFoundMessage: options.notFoundMessage,
      expiredMessage: 'Connect request has expired.',
    });
    if (status !== 'awaiting_wallet') {
      throw new WalletConnectError(
        'request-unavailable',
        410,
        options.unavailableMessage ?? 'Transaction is no longer awaiting wallet handshake.',
      );
    }
    const payload = this.decryptPayload(transactionId, row.encrypted_payload as Uint8Array | null);
    if (!payload.secrets) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
    }
    return { transactionId, row, payload, secrets: payload.secrets, expiresAt };
  }

  loadPendingVerifiedTx(
    transactionId: string,
    decisionTime: number,
    markExpired: (id: string) => void,
    options: { expectedOAuthBinding?: CanonicalOAuthBinding; checkProofExpiry?: boolean; statusMessage?: string } = {},
  ): {
    row: Record<string, unknown>;
    payload: EncryptedTransactionPayload;
    verifiedCallback: NonNullable<EncryptedTransactionPayload['verifiedCallback']>;
  } {
    const { row, status } = this.loadActiveTx(transactionId, decisionTime, markExpired, {
      expectedOAuthBinding: options.expectedOAuthBinding,
    });
    if (status !== 'wallet_verified_pending_consent') {
      throw new WalletConnectError(
        'transaction-not-pending-consent',
        409,
        options.statusMessage ?? `Transaction is already ${status}.`,
      );
    }
    const payload = this.decryptPayload(transactionId, row.encrypted_payload as Uint8Array | null);
    if (!payload.verifiedCallback) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing verified callback record.');
    }
    if (options.checkProofExpiry !== false && payload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
      markExpired(transactionId);
      throw new WalletConnectError('proof-expired', 410, 'Owner proof expired before completion.');
    }
    return { row, payload, verifiedCallback: payload.verifiedCallback };
  }

  assertBrowserConsentBinding(
    transactionId: string,
    payload: EncryptedTransactionPayload,
    csrfToken: string | undefined,
    browserNonce: string | undefined,
    required: boolean,
  ): boolean {
    if (!required && !payload.browserConsentHash) return false;
    if (
      !payload.browserConsentHash ||
      typeof csrfToken !== 'string' ||
      csrfToken.length < 16 ||
      csrfToken.length > 256 ||
      typeof browserNonce !== 'string' ||
      browserNonce.length < 16 ||
      browserNonce.length > 256
    ) {
      throw new WalletConnectError(
        'consent-session-mismatch',
        403,
        'Browser consent session cookie or CSRF token is missing or invalid.',
      );
    }
    const expectedHash = Buffer.from(payload.browserConsentHash, 'hex');
    const suppliedHash = hashBrowserConsentToken(transactionId, browserNonce, csrfToken);
    if (expectedHash.byteLength !== suppliedHash.byteLength || !timingSafeEqual(expectedHash, suppliedHash)) {
      throw new WalletConnectError(
        'consent-session-mismatch',
        403,
        'Browser consent session does not match this authorization request.',
      );
    }
    return true;
  }

  markFailedExhausted(transactionId: string): void {
    this.runTransaction(decisionTime => {
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'failed', encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ? AND status = 'callback_received'`,
        )
        .run(decisionTime, transactionId);
    });
  }

  async beginConnectTransaction(input: BeginConnectInput): Promise<{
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

    const base = (input.transportBaseUrl || this.issuerUrl).replace(/\/+$/, '');
    if (this.production && new URL(base).protocol !== 'https:') {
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
    const { permissionRequests, scopeProtocols } = buildReadOnlyConnectPermissionRequests();

    const request: ConnectRequest = {
      clientDid: signer.uri,
      appName: (input.appName || this.appName).slice(0, 256),
      requestType: 'connect',
      authentication: { version: 1, audience: this.authAudience, challenge },
      permissionRequests,
      supportedDidMethods: [...SUPPORTED_DID_METHODS],
      nonce,
      state,
      responseKey,
      reply: { mode: 'direct_post', callbackUrl },
      ...(input.expectedOwnerDid ? { expectedProviderDid: input.expectedOwnerDid } : {}),
    };
    assertConnectRequestAuthentication(request);
    assertConnectPermissionRequests(request.permissionRequests);

    const requestDigest = await connectAuthenticationRequestDigest(request);
    const requestJwe = await sealRequest({ request, signer, encryption: { mode: 'dir', requestKey } });
    const normalizedOAuth = input.oauthBinding ? normalizeOAuthBinding(input.oauthBinding) : undefined;
    const oauthBindingHash = normalizedOAuth ? this.blindIndex('oauth-binding', canonicalJson(normalizedOAuth)) : null;

    const transactionId = `wtx_${randomBytes(24).toString('base64url')}`;
    const authorizeHandleHash = this.blindIndex('authorize-handle', authorizeHandle);
    const callbackStateHash = this.blindIndex('callback-state', state);
    const challengeHash = this.blindIndex('challenge', `${this.authAudience}\0${challenge}`);
    const browserConsent = input.bindBrowserConsent
      ? { browserNonce: randomBytes(32).toString('base64url'), csrfToken: randomBytes(32).toString('base64url') }
      : undefined;
    const browserConsentHash = browserConsent
      ? hashBrowserConsentToken(transactionId, browserConsent.browserNonce, browserConsent.csrfToken).toString('hex')
      : undefined;
    const connectUri = buildWalletConnectUri({
      walletUri: this.walletConnectUrl,
      requestUri: authorizeUrl,
      encryptionKey: requestKey,
    });

    const payload: EncryptedTransactionPayload = {
      transactionId,
      mode: input.mode,
      audience: this.authAudience,
      challenge,
      authorizeHandle,
      callbackState: state,
      requestDigest,
      request,
      scopeProtocols,
      ...(input.expectedOwnerDid ? { expectedOwnerDid: input.expectedOwnerDid } : {}),
      ...(normalizedOAuth ? { oauthBinding: normalizedOAuth } : {}),
      ...(browserConsentHash ? { browserConsentHash } : {}),
      secrets: { requestKeyB64u: requestKey.toString('base64url'), requestJwe, responsePrivateKey, connectUri },
    };
    const publicMeta = {
      mode: input.mode,
      scopeProtocols,
      ...(normalizedOAuth ? { oauthBinding: normalizedOAuth } : {}),
      ...(input.expectedOwnerDid ? { expectedOwnerDid: input.expectedOwnerDid } : {}),
    };
    const encrypted = this.encryptPayload(transactionId, payload);

    const expiresAt = this.runTransaction(decisionTime => {
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'expired', encrypted_payload = NULL, updated_at = ?
           WHERE status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent')
             AND expires_at <= ?`,
        )
        .run(decisionTime, decisionTime);
      this.db
        .prepare(
          `DELETE FROM wallet_transactions
           WHERE expires_at <= ? AND status IN ('completed', 'expired', 'failed', 'cancelled')`,
        )
        .run(decisionTime - 24 * 60 * 60_000);

      if (this.db.prepare(`SELECT 1 FROM wallet_transactions WHERE challenge_hash = ?`).get(challengeHash)) {
        throw new WalletConnectError(
          'challenge-already-registered',
          409,
          'Challenge has already been used (replay tombstone active).',
        );
      }
      if (
        this.db
          .prepare(`SELECT 1 FROM wallet_transactions WHERE authorize_handle_hash = ? OR callback_state_hash = ?`)
          .get(authorizeHandleHash, callbackStateHash)
      ) {
        throw new WalletConnectError('connect-identifier-conflict', 409, 'Connect transport identifier collision.');
      }

      const exp = decisionTime + ttlMs;
      this.db
        .prepare(
          `INSERT INTO wallet_transactions (
            transaction_id, mode, status, attempt_count, expires_at, created_at, updated_at,
            completed_at, oauth_binding_hash, callback_response_hash,
            authorize_handle_hash, callback_state_hash, challenge_hash,
            public_meta_json, encrypted_payload
          ) VALUES (?, ?, 'awaiting_wallet', 0, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          transactionId,
          input.mode,
          exp,
          decisionTime,
          decisionTime,
          oauthBindingHash,
          authorizeHandleHash,
          callbackStateHash,
          challengeHash,
          JSON.stringify(publicMeta),
          encrypted,
        );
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

  readAuthorizeJwt(authorizeHandle: string): { jwe: string; expiresAt: number } {
    if (!CONNECT_TOKEN_RE.test(authorizeHandle)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid authorize handle.');
    }
    const handleHash = this.blindIndex('authorize-handle', authorizeHandle);
    return this.runTransaction((decisionTime, markExpired) => {
      const { secrets, expiresAt } = this.loadAwaitingPayload(
        { column: 'authorize_handle_hash', hash: handleHash },
        decisionTime,
        markExpired,
        { unavailableMessage: 'Connect request is no longer available.' },
      );
      if (!secrets.requestJwe) throw new WalletConnectError('request-unavailable', 410, 'Connect request unavailable.');
      return { jwe: secrets.requestJwe, expiresAt };
    });
  }

  isConnectComplete(state: string): boolean {
    if (!CONNECT_TOKEN_RE.test(state)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
    }
    const stateHash = this.blindIndex('callback-state', state);
    const row = this.db
      .prepare(`SELECT status FROM wallet_transactions WHERE callback_state_hash = ?`)
      .get(stateHash) as { status: string } | undefined;
    return row?.status === 'completed';
  }

  getPendingWalletUri(transactionId: string): string | undefined {
    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
        .get(transactionId) as { status: string; expires_at: number; encrypted_payload: Uint8Array | null } | undefined;
      if (!row || row.status !== 'awaiting_wallet') return undefined;
      if (Number(row.expires_at) <= decisionTime) {
        markExpired(transactionId);
        return undefined;
      }
      if (!row.encrypted_payload) return undefined;
      try {
        return this.decryptPayload(transactionId, row.encrypted_payload).secrets?.connectUri;
      } catch {
        return undefined;
      }
    });
  }

  getTransactionStatus(transactionId: string): {
    transactionId: string;
    mode: WalletConnectMode;
    status: WalletTransactionStatus;
    hasWalletResponse: boolean;
    verificationSymbols?: ConnectVerificationSymbol[];
    attemptsUsed: number;
    attemptsRemaining: number;
    expiresAt: number;
    oauthBinding?: CanonicalOAuthBinding;
    expectedOwnerDid?: string;
  } {
    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db.prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`).get(transactionId) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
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
        expectedOwnerDid?: string;
      };
      let verificationSymbols: ConnectVerificationSymbol[] | undefined;
      if ((status === 'awaiting_wallet' || status === 'callback_received') && row.encrypted_payload) {
        try {
          const syms = this.decryptPayload(transactionId, row.encrypted_payload as Uint8Array).secrets
            ?.verificationSymbols;
          if (syms?.length === 3) verificationSymbols = syms;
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
        ...(meta.expectedOwnerDid ? { expectedOwnerDid: meta.expectedOwnerDid } : {}),
      };
    });
  }

  getCachedVerifiedOwnerDid(transactionId: string): string | undefined {
    try {
      return this.runTransaction((decisionTime, markExpired) => {
        const row = this.db
          .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
          .get(transactionId) as
          | { status: string; expires_at: number; encrypted_payload: Uint8Array | null }
          | undefined;
        if (!row || row.status !== 'wallet_verified_pending_consent' || !row.encrypted_payload) return undefined;
        if (Number(row.expires_at) <= decisionTime) {
          markExpired(transactionId);
          return undefined;
        }
        const vc = this.decryptPayload(transactionId, row.encrypted_payload).verifiedCallback;
        if (!vc || vc.proofExpiresAt * 1000 <= decisionTime) {
          markExpired(transactionId);
          return undefined;
        }
        return vc.ownerDid;
      });
    } catch {
      return undefined;
    }
  }

  acceptWalletHandshake = (input: { state: string; walletEpk: Jwk }) => channels.acceptWalletHandshake(this, input);
  issuePopupRequest = (input: { transactionId: string; walletEpk: Jwk; walletOrigin: string }) =>
    channels.issuePopupRequest(this, input);
  acceptPopupResponse = (input: { transactionId: string; payload: string }) =>
    channels.acceptPopupResponse(this, input);
  acceptWalletCallback = (input: { state: string; idToken: string }) => channels.acceptWalletCallback(this, input);
  verifyWalletCallbackOnce = (input: Parameters<typeof verification.verifyWalletCallbackOnce>[1]) =>
    verification.verifyWalletCallbackOnce(this, input);
  markUpgradeConfirmationPending = (input: Parameters<typeof verification.markUpgradeConfirmationPending>[1]) =>
    verification.markUpgradeConfirmationPending(this, input);
  assertBrowserConsentSession = (input: Parameters<typeof verification.assertBrowserConsentSession>[1]) =>
    verification.assertBrowserConsentSession(this, input);
  consumeVerifiedTransaction = (input: Parameters<typeof verification.consumeVerifiedTransaction>[1]) =>
    verification.consumeVerifiedTransaction(this, input);
  declinePendingConfirmation = (input: Parameters<typeof verification.declinePendingConfirmation>[1]) =>
    verification.declinePendingConfirmation(this, input);

  close(): void {
    this.payloadKey.fill(0);
    this.indexKey.fill(0);
    if (this.ownsDb) this.db.close();
  }
}
