import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import { createDidDhtMethod, DidDht, DidJwk, UniversalResolver } from '@enbox/dids';
import { deriveHkdfKey, packKeyedEnvelope, unpackKeyedEnvelope } from '../crypto-seal.js';
import { DEFAULT_DWN_ENDPOINTS } from '../dwn-endpoints.js';
import { openSecureSqliteDatabase, secureSqliteFiles } from '../sqlite.js';
import * as channels from './transactions/channels.js';
import * as init from './transactions/init.js';
import {
  canonicalJson,
  CIPHER_VERSION_PREFIX,
  hashBrowserConsentToken,
  hashUpgradeConfirmToken,
  normalizeOAuthBinding,
  toHttpsAudience,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type EncryptedTransactionPayload,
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
  private inTransaction = false;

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
        public_meta_json TEXT NOT NULL,
        encrypted_payload BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_tx_status_exp
        ON wallet_transactions(status, expires_at);

      CREATE TABLE IF NOT EXISTS wallet_transport_indexes (
        transaction_id TEXT NOT NULL REFERENCES wallet_transactions(transaction_id),
        authorize_handle_hash TEXT NOT NULL UNIQUE,
        callback_state_hash TEXT NOT NULL UNIQUE,
        challenge_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (transaction_id)
      );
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
      if (parsed.transactionId !== transactionId) {
        throw new Error('Transaction ID mismatch');
      }
      return parsed;
    } catch (err) {
      if (err instanceof WalletConnectError) throw err;
      throw new WalletConnectError('integrity-failed', 500, 'Transaction payload authentication failed.');
    }
  }

  /**
   * Synchronous `BEGIN IMMEDIATE` transaction with an inner `SAVEPOINT` so
   * expired-secret purges (`encrypted_payload = NULL`, `status = 'expired'`)
   * commit durably even when the caller's verification/claim throws and rolls back!
   */
  runTransaction<T>(operation: (decisionTime: number, markExpired: (transactionId: string) => void) => T): T {
    const startedOuter = !this.inTransaction;
    if (startedOuter) {
      this.db.exec('BEGIN IMMEDIATE');
      this.inTransaction = true;
    }
    const decisionTime = this.now();
    const expiredIds = new Set<string>();
    const markExpired = (txId: string) => {
      expiredIds.add(txId);
    };

    try {
      const staleRows = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transactions
           WHERE status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent')
             AND expires_at <= ?`,
        )
        .all(decisionTime) as Array<{ transaction_id: string }>;
      for (const row of staleRows) expiredIds.add(row.transaction_id);

      this.db.exec('SAVEPOINT wallet_tx_op');
      let outcome: { ok: true; value: T } | { ok: false; error: unknown };
      try {
        const value = operation(decisionTime, markExpired);
        if (value && typeof (value as unknown as { then?: unknown }).then === 'function') {
          throw new Error('Async callback is forbidden inside synchronous SQLite transaction.');
        }
        outcome = { ok: true, value };
      } catch (error) {
        this.db.exec('ROLLBACK TO SAVEPOINT wallet_tx_op');
        outcome = { ok: false, error };
      }
      this.db.exec('RELEASE SAVEPOINT wallet_tx_op');

      if (expiredIds.size > 0) {
        const expireStmt = this.db.prepare(
          `UPDATE wallet_transactions
           SET status = 'expired', encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ?
             AND status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent')`,
        );
        for (const txId of expiredIds) expireStmt.run(decisionTime, txId);
      }

      if (startedOuter) {
        if (this.dbPath) secureSqliteFiles(this.dbPath);
        this.db.exec('COMMIT');
      }
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    } catch (outerErr) {
      if (startedOuter && this.inTransaction) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Already committed or rolled back
        }
      }
      throw outerErr;
    } finally {
      if (startedOuter) this.inTransaction = false;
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
    const { row, status } = this.loadActiveTx(transactionId, decisionTime, markExpired);
    if (status !== 'wallet_verified_pending_consent') {
      throw new WalletConnectError(
        'transaction-not-pending-consent',
        409,
        options.statusMessage ?? `Transaction is already ${status}.`,
      );
    }
    this.assertOAuthBinding(row, options.expectedOAuthBinding, 'OAuth binding mismatch.');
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

  assertUpgradeConfirmBinding(
    transactionId: string,
    verifiedCallback: NonNullable<EncryptedTransactionPayload['verifiedCallback']>,
    confirmToken: string | undefined,
    browserNonce: string | undefined,
  ): void {
    if (
      !verifiedCallback.confirmTokenHash ||
      typeof confirmToken !== 'string' ||
      confirmToken.length < 16 ||
      confirmToken.length > 256 ||
      typeof browserNonce !== 'string' ||
      browserNonce.length < 16 ||
      browserNonce.length > 256
    ) {
      throw new WalletConnectError(
        'confirm-mismatch',
        403,
        'Confirmation token or browser binding cookie is missing or invalid.',
      );
    }
    const expectedHash = Buffer.from(verifiedCallback.confirmTokenHash, 'hex');
    const suppliedHash = hashUpgradeConfirmToken(transactionId, verifiedCallback.ownerDid, browserNonce, confirmToken);
    if (expectedHash.byteLength !== suppliedHash.byteLength || !timingSafeEqual(expectedHash, suppliedHash)) {
      throw new WalletConnectError('confirm-mismatch', 403, 'Confirmation token does not match this browser session.');
    }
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

  beginConnectTransaction(input: init.BeginConnectInput) {
    return init.beginConnectTransaction(this, input);
  }
  readAuthorizeJwt(authorizeHandle: string) {
    return init.readAuthorizeJwt(this, authorizeHandle);
  }
  acceptWalletHandshake(input: { state: string; walletEpk: Jwk }) {
    return channels.acceptWalletHandshake(this, input);
  }
  issuePopupRequest(input: { transactionId: string; walletEpk: Jwk; walletOrigin: string }) {
    return channels.issuePopupRequest(this, input);
  }
  acceptPopupResponse(input: { transactionId: string; payload: string }) {
    return channels.acceptPopupResponse(this, input);
  }
  acceptWalletCallback(input: { state: string; idToken: string }) {
    return channels.acceptWalletCallback(this, input);
  }
  isConnectComplete(state: string) {
    return init.isConnectComplete(this, state);
  }
  getPendingWalletUri(transactionId: string) {
    return init.getPendingWalletUri(this, transactionId);
  }
  getTransactionStatus(transactionId: string) {
    return init.getTransactionStatus(this, transactionId);
  }
  getCachedVerifiedOwnerDid(transactionId: string) {
    return verification.getCachedVerifiedOwnerDid(this, transactionId);
  }
  verifyWalletCallbackOnce(input: Parameters<typeof verification.verifyWalletCallbackOnce>[1]) {
    return verification.verifyWalletCallbackOnce(this, input);
  }
  issueUpgradeConfirmationChallenge(input: Parameters<typeof verification.issueUpgradeConfirmationChallenge>[1]) {
    return verification.issueUpgradeConfirmationChallenge(this, input);
  }
  assertBrowserConsentSession(input: Parameters<typeof verification.assertBrowserConsentSession>[1]) {
    return verification.assertBrowserConsentSession(this, input);
  }
  consumeVerifiedTransaction(input: Parameters<typeof verification.consumeVerifiedTransaction>[1]) {
    return verification.consumeVerifiedTransaction(this, input);
  }
  declinePendingConfirmation(input: Parameters<typeof verification.declinePendingConfirmation>[1]) {
    return verification.declinePendingConfirmation(this, input);
  }

  close(): void {
    this.payloadKey.fill(0);
    this.indexKey.fill(0);
    if (this.ownsDb) this.db.close();
  }
}
