import { DEFAULT_DWN_ENDPOINTS, resolveOwnerDwnEndpoints } from '../dwn-endpoints.js';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDelegateX25519PrivateKey } from '@enbox/agent';
import {
  assertConnectAuthenticationRequest,
  assertConnectPermissionRequests,
  assertConnectRequestAuthentication,
  assertX25519PublicJwk,
  buildWalletConnectUri,
  connectAuthenticationRequestDigest,
  deriveConnectVerificationSymbols,
  openAuthenticationResponse,
  openResponse,
  randomToken,
  sealRequest,
  verifyOwnerAuthenticationProof,
  type ConnectAuthenticationResolver,
  type ConnectPermissionRequest,
  type ConnectRequest,
  type ConnectVerificationSymbol,
  type SessionRevocation,
} from '@enbox/connect';
import { X25519, type Jwk } from '@enbox/crypto';
import {
  createDidDhtMethod,
  Did,
  DidDht,
  DidJwk,
  isPortableDid,
  UniversalResolver,
  type DidDhtNetworkConfig,
  type PortableDid,
} from '@enbox/dids';
import {
  DwnInterfaceName,
  DwnMethodName,
  PermissionGrant,
  PermissionsModule,
  type DataEncodedRecordsWriteMessage,
  type ModuleDefinition,
} from '@enbox/dwn-sdk-js';
import { ProfileDefinition } from '@enbox/modules';
import { DATA_PROTOCOL_URI, DataProtocol } from '@briand/shared/data-protocol';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { ASSISTANT_PROTOCOL_URI, AssistantProtocol } from '@briand/shared/protocol';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';

export const CONNECT_VERIFICATION_ATTEMPTS = 5;
const CIPHER_VERSION = 0x01;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_TTL_MS = 30 * 60 * 1000;
const MAX_COMPACT_RESPONSE_CHARS = 65_536;
const CONNECT_TOKEN_RE = /^[A-Za-z0-9_-]{22,128}$/u;
const SUPPORTED_DID_METHODS = ['did:dht', 'did:jwk'] as const;


export type WalletConnectMode = 'authenticate' | 'delegate-read';

export type WalletTransactionStatus =
  | 'awaiting_wallet'
  | 'callback_received'
  | 'wallet_verified_pending_consent'
  | 'claimed'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export class WalletConnectError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number = 400,
    message = `Wallet Connect error: ${code}`,
  ) {
    super(message);
    this.name = 'WalletConnectError';
  }
}

export interface CanonicalOAuthBinding {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  requestedScopes: string[];
  state?: string;
}

export interface ConnectorEnrollmentMeta {
  clientId: string;
  displayName: string;
  verifiedOrigin?: string;
  allowedProtocols: string[];
  allowedMemoryScopes: ConnectorMemoryScope[];
  approvedScopes?: string[];
}

export interface WalletOwnerConsentSelection {
  approvedScopes?: string[];
  allowedMemoryScopes?: ConnectorMemoryScope[];
}

export interface VerifiedWalletSession {
  mode: WalletConnectMode;
  ownerDid: string;
  providerDid: string;
  authenticatedAt: number;
  delegatePortableDid?: PortableDid;
  delegateGrants?: DataEncodedRecordsWriteMessage[];
  sessionRevocations?: SessionRevocation[];
  dwnEndpoints: string[];
  scopeProtocols: string[];
}

interface EncryptedTransactionPayload {
  transactionId: string;
  mode: WalletConnectMode;
  audience: string;
  challenge: string;
  authorizeHandle: string;
  callbackState: string;
  requestDigest: string;
  request: ConnectRequest;
  scopeProtocols: string[];
  expectedOwnerDid?: string;
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  ownerConsent?: WalletOwnerConsentSelection;
  fetchedByWallet: boolean;
  secrets?: {
    requestKeyB64u: string;
    requestJwe: string;
    responsePrivateKey: Jwk;
    walletEpk?: Jwk;
    verificationSymbols?: ConnectVerificationSymbol[];
    popupRequest?: ConnectRequest;
    popupRequestDigest?: string;
    responseChannel?: 'relay' | 'popup';
    responseJwe?: string;
    connectUri?: string;
  };
  claim?: {
    tokenSha256Hex: string;
    proofExpiresAt: number;
    verifiedSession: VerifiedWalletSession;
  };
  verifiedCallback?: {
    ownerDid: string;
    proofExpiresAt: number;
    verifiedSession: VerifiedWalletSession;
    confirmTokenHash?: string;
  };
}

export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) {
    throw new WalletConnectError('invalid-input', 400, 'JSON nesting depth exceeded.');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new WalletConnectError('invalid-input', 400, 'Non-finite number in canonical JSON.');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(k => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(record[k], depth + 1)}`).join(',')}}`;
  }
  throw new WalletConnectError('invalid-input', 400, 'Unsupported JSON value.');
}

function normalizeOAuthBinding(input: CanonicalOAuthBinding): CanonicalOAuthBinding {
  const scopes = [...new Set(input.requestedScopes.map(s => s.trim()).filter(Boolean))].sort();
  return {
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: 'S256',
    resource: input.resource,
    requestedScopes: scopes,
    ...(input.state !== undefined ? { state: input.state } : {}),
  };
}

function hashClaimToken(claimToken: string): Buffer {
  return createHash('sha256').update(`enbox:wallet-claim-token:v1\0${claimToken}`, 'utf8').digest();
}

function hashUpgradeConfirmToken(
  transactionId: string,
  ownerDid: string,
  browserNonce: string,
  confirmToken: string,
): Buffer {
  return createHash('sha256')
    .update(
      `enbox:wallet-upgrade-confirm:v1\0${transactionId}\0${ownerDid}\0${browserNonce}\0${confirmToken}`,
      'utf8',
    )
    .digest();
}

export function openSecureSqliteDatabase(dbPath: string): DatabaseSync {
  if (dbPath === ':memory:') {
    const memDb = new DatabaseSync(':memory:');
    memDb.exec(
      'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;',
    );
    return memDb;
  }
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  try {
    fd = openSync(dbPath, fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600);
    fchmodSync(fd, 0o600);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const db = new DatabaseSync(dbPath);
  db.exec(
    'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;',
  );
  secureSqliteFiles(dbPath);
  return db;
}

export function secureSqliteFiles(dbPath: string): void {
  if (!dbPath || dbPath === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbPath}${suffix}`;
    if (existsSync(target)) {
      try {
        chmodSync(target, 0o600);
      } catch {
        // Ignore race if transient -shm/-wal file disappears mid-checkpoint.
      }
    }
  }
}

export function buildReadOnlyPermissionRequest(
  definition: ModuleDefinition,
): ConnectPermissionRequest {
  return {
    moduleDefinition: stripModuleAgentGuidance(definition),
    permissionScopes: [
      {
        module: definition.module,
        interface: DwnInterfaceName.Modules,
        method: DwnMethodName.Query,
      },
      {
        module: definition.module,
        interface: DwnInterfaceName.Records,
        method: DwnMethodName.Read,
      },
    ],
  };
}

export function buildReadOnlyConnectPermissionRequests(
  requestedProtocols: readonly string[] = [],
  extraDefinitions: readonly ModuleDefinition[] = [],
): { permissionRequests: ConnectPermissionRequest[]; scopeProtocols: string[] } {
  const byModuleUri = new Map<string, ModuleDefinition>();
  byModuleUri.set(ASSISTANT_PROTOCOL_URI, AssistantProtocol.definition);
  byModuleUri.set(PROFILE_PROTOCOL_URI, ProfileDefinition as unknown as ModuleDefinition);

  const requested = new Set(requestedProtocols);
  const available = new Map(PROTOCOL_CATALOG.map(bundle => [bundle.definition.module, bundle.definition]));
  for (const extra of extraDefinitions) if (!available.has(extra.module)) available.set(extra.module, extra);
  const direct = new Set([ASSISTANT_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
  const visit = (definition: ModuleDefinition, visiting = new Set<string>()) => {
    if (visiting.has(definition.module)) throw new Error('Cyclic module dependency.');
    if (byModuleUri.has(definition.module)) return;
    const next = new Set([...visiting, definition.module]);
    for (const uri of Object.values(definition.uses ?? {})) {
      const provider = available.get(uri);
      if (!provider) throw new Error('Missing module provider: ' + uri);
      visit(provider, next);
    }
    byModuleUri.set(definition.module, definition);
  };
  for (const bundle of PROTOCOL_CATALOG) if (requested.has(bundle.id)) requested.add(bundle.definition.module);
  for (const uri of requested) {
    const definition = available.get(uri);
    if (definition) { direct.add(uri); visit(definition); }
  }

  const permissionRequests: ConnectPermissionRequest[] = [];
  for (const def of byModuleUri.values()) {
    const request = buildReadOnlyPermissionRequest(def);
    if (!direct.has(def.module)) request.permissionScopes = request.permissionScopes.filter(scope => scope.interface === DwnInterfaceName.Modules);
    permissionRequests.push(request);
  }
  assertConnectPermissionRequests(permissionRequests);
  return {
    permissionRequests,
    scopeProtocols: [...direct],
  };
}

function toHttpsAudience(issuerUrl: string): string {
  const parsed = new URL(issuerUrl);
  if (parsed.protocol === 'https:') {
    return parsed.href.endsWith('/') && parsed.pathname === '/' ? parsed.origin : parsed.href.replace(/\/+$/, '');
  }
  // @enbox/connect v0.1.29 requires authentication.audience to use https://.
  // When running local dev/tests on http://127.0.0.1 or http://localhost, map to canonical https://enbox.id unless overridden.
  return 'https://enbox.id';
}

export interface WalletTransactionStoreOptions {
  db?: DatabaseSync;
  dbPath?: string;
  masterKey: string | Uint8Array;
  issuerUrl: string;
  walletConnectUrl?: string;
  appName?: string;
  production?: boolean;
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  now?: () => number;
}

export class WalletTransactionStore {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly dbPath?: string;
  private readonly payloadKey: Buffer;
  private readonly indexKey: Buffer;
  readonly issuerUrl: string;
  readonly authAudience: string;
  readonly walletConnectUrl: string;
  readonly walletOrigin: string;
  private readonly appName: string;
  private readonly production: boolean;
  private readonly defaultDwnEndpoints: string[];
  private readonly didResolver: ConnectAuthenticationResolver;
  private readonly now: () => number;
  private inTransaction = false;

  constructor(options: WalletTransactionStoreOptions) {
    this.production = Boolean(options.production);
    const keyBytes =
      typeof options.masterKey === 'string'
        ? Buffer.from(options.masterKey, 'utf8')
        : Buffer.from(options.masterKey);
    if (keyBytes.byteLength < 32) {
      throw new Error('WalletTransactionStore requires a masterKey of at least 32 bytes.');
    }

    this.issuerUrl = options.issuerUrl.replace(/\/+$/, '');
    this.authAudience = toHttpsAudience(this.issuerUrl);
    this.walletConnectUrl = (options.walletConnectUrl || 'https://wallet.enbox.id/connect/app').replace(
      /\/+$/,
      '',
    );
    this.walletOrigin = new URL(this.walletConnectUrl).origin;
    this.appName = (options.appName || 'Briand Connected Tools').slice(0, 256);
    this.defaultDwnEndpoints = [...(options.defaultDwnEndpoints ?? DEFAULT_DWN_ENDPOINTS)];
    this.now = options.now ?? Date.now;

    this.didResolver =
      options.didResolver ??
      new UniversalResolver({
        didResolvers: [
          options.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht,
          DidJwk,
        ],
      });

    this.payloadKey = Buffer.from(
      hkdfSync(
        'sha256',
        keyBytes,
        'enbox-wallet-oauth-storage-v1',
        `${this.authAudience}\0payload`,
        32,
      ),
    );
    this.indexKey = Buffer.from(
      hkdfSync(
        'sha256',
        keyBytes,
        'enbox-wallet-oauth-storage-v1',
        `${this.authAudience}\0indexes`,
        32,
      ),
    );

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
        mode TEXT NOT NULL CHECK (mode IN ('authenticate', 'delegate-read')),
        status TEXT NOT NULL CHECK (
          status IN (
            'awaiting_wallet',
            'callback_received',
            'wallet_verified_pending_consent',
            'claimed',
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
    this.migrateStatusConstraintIfNeeded();
    if (this.dbPath) secureSqliteFiles(this.dbPath);
  }

  private migrateStatusConstraintIfNeeded(): void {
    const schemaRow = this.db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wallet_transactions'`)
      .get() as { sql?: string } | undefined;
    if (!schemaRow?.sql || schemaRow.sql.includes('wallet_verified_pending_consent')) {
      return;
    }
    // Safe FK-preserving rebuild: never rename the referenced table first, because
    // SQLite 3.26+ rewrites child FK clauses to point at the renamed table.
    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.db.exec('BEGIN IMMEDIATE;');
      this.db.exec(`
        CREATE TABLE wallet_transactions_new (
          transaction_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK (mode IN ('authenticate', 'delegate-read')),
          status TEXT NOT NULL CHECK (
            status IN (
              'awaiting_wallet',
              'callback_received',
              'wallet_verified_pending_consent',
              'claimed',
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
        INSERT INTO wallet_transactions_new SELECT
          transaction_id, mode, status, attempt_count, expires_at, created_at, updated_at,
          completed_at, oauth_binding_hash, callback_response_hash, public_meta_json, encrypted_payload
        FROM wallet_transactions;
        DROP TABLE wallet_transactions;
        ALTER TABLE wallet_transactions_new RENAME TO wallet_transactions;
        CREATE INDEX IF NOT EXISTS idx_wallet_tx_status_exp
          ON wallet_transactions(status, expires_at);
      `);
      const fkIssues = this.db.prepare('PRAGMA foreign_key_check;').all();
      if (fkIssues.length > 0) {
        throw new Error(`Foreign key check failed during wallet_transactions migration (${fkIssues.length} issues).`);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors if not in transaction.
      }
      throw err;
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  private blindIndex(domain: string, value: string): string {
    return createHmac('sha256', this.indexKey)
      .update(canonicalJson(['wallet-index-v1', this.authAudience, domain, value]), 'utf8')
      .digest('hex');
  }

  private buildPayloadAad(transactionId: string): Buffer {
    return Buffer.from(`wallet_transactions:${transactionId}:v1`, 'utf8');
  }

  private encryptPayload(transactionId: string, payload: EncryptedTransactionPayload): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.payloadKey, iv);
    cipher.setAAD(this.buildPayloadAad(transactionId));
    const plaintext = Buffer.from(canonicalJson(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from([CIPHER_VERSION]), iv, tag, ciphertext]);
  }

  private decryptPayload(transactionId: string, encoded: Uint8Array | null): EncryptedTransactionPayload {
    if (!encoded || encoded.byteLength < 1 + 12 + 16 + 2 || encoded[0] !== CIPHER_VERSION) {
      throw new WalletConnectError('integrity-failed', 500, 'Encrypted transaction payload is missing or corrupted.');
    }
    try {
      const bytes = Buffer.from(encoded);
      const iv = bytes.subarray(1, 13);
      const tag = bytes.subarray(13, 29);
      const ciphertext = bytes.subarray(29);
      const decipher = createDecipheriv('aes-256-gcm', this.payloadKey, iv);
      decipher.setAAD(this.buildPayloadAad(transactionId));
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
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
  private runTransaction<T>(
    operation: (
      decisionTime: number,
      markExpired: (transactionId: string) => void,
    ) => T,
  ): T {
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
      // Sweep any already-expired active rows at the start of the lock using decisionTime
      const staleRows = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transactions
           WHERE status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent', 'claimed')
             AND expires_at <= ?`,
        )
        .all(decisionTime) as Array<{ transaction_id: string }>;
      for (const row of staleRows) {
        expiredIds.add(row.transaction_id);
      }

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
             AND status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent', 'claimed')`,
        );
        for (const txId of expiredIds) {
          expireStmt.run(decisionTime, txId);
        }
      }

      if (startedOuter) {
        if (this.dbPath) secureSqliteFiles(this.dbPath);
        this.db.exec('COMMIT');
      }
      if (!outcome.ok) {
        throw outcome.error;
      }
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
      if (startedOuter) {
        this.inTransaction = false;
      }
    }
  }

  async beginConnectTransaction(input: {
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
  }): Promise<{
    transactionId: string;
    mode: WalletConnectMode;
    connectUri: string;
    authorizeUrl: string;
    callbackUrl: string;
    completeUrl: string;
    state: string;
    expiresAt: number;
    maxAttempts: number;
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
    const baseParsed = new URL(base);
    if (
      this.production &&
      baseParsed.protocol !== 'https:'
    ) {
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

    let permissionRequests: ConnectPermissionRequest[] = [];
    let scopeProtocols: string[] = [];
    if (input.mode === 'delegate-read') {
      const built = buildReadOnlyConnectPermissionRequests(
        input.scopeProtocols,
        input.extraDefinitions,
      );
      permissionRequests = built.permissionRequests;
      scopeProtocols = built.scopeProtocols;
    }

    const request: ConnectRequest = {
      clientDid: signer.uri,
      appName: (input.appName || input.connectorMeta?.displayName || this.appName).slice(0, 256),
      requestType: input.mode === 'authenticate' ? 'authenticate' : 'connect',
      authentication: {
        version: 1,
        audience: this.authAudience,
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

    if (input.mode === 'authenticate') {
      assertConnectAuthenticationRequest(request);
    } else {
      assertConnectRequestAuthentication(request);
      assertConnectPermissionRequests(request.permissionRequests);
    }

    const requestDigest = await connectAuthenticationRequestDigest(request);
    const requestJwe = await sealRequest({
      request,
      signer,
      encryption: { mode: 'dir', requestKey },
    });

    const normalizedOAuth = input.oauthBinding
      ? normalizeOAuthBinding(input.oauthBinding)
      : undefined;
    const oauthBindingHash = normalizedOAuth
      ? this.blindIndex('oauth-binding', canonicalJson(normalizedOAuth))
      : null;

    const transactionId = `wtx_${randomBytes(24).toString('base64url')}`;
    const authorizeHandleHash = this.blindIndex('authorize-handle', authorizeHandle);
    const callbackStateHash = this.blindIndex('callback-state', state);
    const challengeHash = this.blindIndex('challenge', `${this.authAudience}\0${challenge}`);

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
      ...(input.connectorMeta ? { connectorMeta: input.connectorMeta } : {}),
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

    const encrypted = this.encryptPayload(transactionId, payload);

    const expiresAt = this.runTransaction(decisionTime => {
      const cleanupCutoff = decisionTime - 24 * 60 * 60_000;
      this.db
        .prepare(
          `DELETE FROM wallet_transport_indexes
           WHERE transaction_id IN (
             SELECT transaction_id FROM wallet_transactions
             WHERE expires_at <= ? AND status IN ('completed', 'expired', 'failed', 'cancelled')
           )`,
        )
        .run(cleanupCutoff);
      this.db
        .prepare(
          `DELETE FROM wallet_transactions
           WHERE expires_at <= ? AND status IN ('completed', 'expired', 'failed', 'cancelled')`,
        )
        .run(cleanupCutoff);

      const existingChallenge = this.db
        .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE challenge_hash = ?`)
        .get(challengeHash);
      if (existingChallenge) {
        throw new WalletConnectError(
          'challenge-already-registered',
          409,
          'Challenge has already been used (replay tombstone active).',
        );
      }
      const existingHandle = this.db
        .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE authorize_handle_hash = ?`)
        .get(authorizeHandleHash);
      const existingState = this.db
        .prepare(`SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`)
        .get(callbackStateHash);
      if (existingHandle || existingState) {
        throw new WalletConnectError('connect-identifier-conflict', 409, 'Connect transport identifier collision.');
      }

      const exp = decisionTime + ttlMs;
      this.db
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

      this.db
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
    };
  }

  /**
   * Public transport: serves the sealed request JWE while `status === 'awaiting_wallet'`.
   * Returns 410 once callback is submitted, expired, completed, cancelled, or failed; 404 if unknown.
   */
  readAuthorizeJwt(authorizeHandle: string): { jwe: string; expiresAt: number } {
    if (!CONNECT_TOKEN_RE.test(authorizeHandle)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid authorize handle.');
    }
    const handleHash = this.blindIndex('authorize-handle', authorizeHandle);
    return this.runTransaction((decisionTime, markExpired) => {
      const idx = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transport_indexes WHERE authorize_handle_hash = ?`,
        )
        .get(handleHash) as { transaction_id: string } | undefined;
      if (!idx) {
        throw new WalletConnectError('request-not-found', 404, 'Connect request not found.');
      }
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(idx.transaction_id) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('request-not-found', 404, 'Connect request not found.');
      }

      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(idx.transaction_id);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }
      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError(
          'request-unavailable',
          410,
          'Connect request is no longer available.',
        );
      }

      const payload = this.decryptPayload(
        idx.transaction_id,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets?.requestJwe) {
        throw new WalletConnectError('request-unavailable', 410, 'Connect request unavailable.');
      }

      if (!payload.fetchedByWallet) {
        const updatedPayload: EncryptedTransactionPayload = {
          ...payload,
          fetchedByWallet: true,
        };
        this.db
          .prepare(
            `UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`,
          )
          .run(this.encryptPayload(idx.transaction_id, updatedPayload), decisionTime, idx.transaction_id);
      }

      return { jwe: payload.secrets.requestJwe, expiresAt };
    });
  }

  /**
   * Public pre-approval SAS handshake (`POST /wallet/connect/handshake`).
   * Stores the wallet's ephemeral X25519 public key (`walletEpk`) write-once
   * and derives the 3 verification symbols bound to the sealed request.
   */
  async acceptWalletHandshake(input: { state: string; walletEpk: Jwk }): Promise<{ received: true; created: boolean }> {
    if (!CONNECT_TOKEN_RE.test(input.state)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
    }
    try {
      assertX25519PublicJwk(input.walletEpk);
    } catch {
      throw new WalletConnectError('invalid-input', 400, 'walletEpk must be a valid X25519 public JWK.');
    }
    const normalizedWalletEpk: Jwk = {
      kty: 'OKP',
      crv: 'X25519',
      x: String(input.walletEpk.x),
    };
    const stateHash = this.blindIndex('callback-state', input.state);

    const lookup = this.runTransaction((decisionTime, markExpired) => {
      const idx = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`,
        )
        .get(stateHash) as { transaction_id: string } | undefined;
      if (!idx) {
        throw new WalletConnectError('request-not-found', 404, 'Unknown handshake state.');
      }

      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(idx.transaction_id) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('request-not-found', 404, 'Unknown handshake state.');
      }

      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(idx.transaction_id);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }
      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError('request-unavailable', 410, 'Transaction is no longer awaiting wallet handshake.');
      }

      const payload = this.decryptPayload(
        idx.transaction_id,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      }
      if (payload.secrets.walletEpk) {
        const existingBuf = Buffer.from(String(payload.secrets.walletEpk.x ?? ''), 'utf8');
        const actualBuf = Buffer.from(String(normalizedWalletEpk.x ?? ''), 'utf8');
        if (existingBuf.length === actualBuf.length && timingSafeEqual(existingBuf, actualBuf)) {
          return { alreadyStored: true as const };
        }
        throw new WalletConnectError(
          'handshake-already-submitted',
          409,
          'A conflicting wallet handshake key was already submitted for this state.',
        );
      }

      return {
        alreadyStored: false as const,
        transactionId: idx.transaction_id,
        privateKey: payload.secrets.responsePrivateKey,
        requestJwe: payload.secrets.requestJwe,
        state: payload.request.state,
        nonce: payload.request.nonce,
        responseKey: payload.request.responseKey,
      };
    });

    if (lookup.alreadyStored) {
      return { received: true, created: false };
    }

    let symbols: readonly [ConnectVerificationSymbol, ConnectVerificationSymbol, ConnectVerificationSymbol];
    try {
      symbols = await deriveConnectVerificationSymbols({
        privateKey: lookup.privateKey,
        requestJwe: lookup.requestJwe,
        state: lookup.state,
        nonce: lookup.nonce,
        responseKey: lookup.responseKey,
        walletEpk: normalizedWalletEpk,
      });
    } catch {
      throw new WalletConnectError('invalid-input', 400, 'Invalid walletEpk for verification handshake.');
    }

    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(lookup.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('request-not-found', 404, 'Unknown handshake state.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(lookup.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }
      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError('request-unavailable', 410, 'Transaction is no longer awaiting wallet handshake.');
      }

      const payload = this.decryptPayload(
        lookup.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      }
      if (payload.secrets.walletEpk) {
        const existingBuf = Buffer.from(String(payload.secrets.walletEpk.x ?? ''), 'utf8');
        const actualBuf = Buffer.from(String(normalizedWalletEpk.x ?? ''), 'utf8');
        if (existingBuf.length === actualBuf.length && timingSafeEqual(existingBuf, actualBuf)) {
          return { received: true as const, created: false };
        }
        throw new WalletConnectError(
          'handshake-already-submitted',
          409,
          'A conflicting wallet handshake key was already submitted for this state.',
        );
      }

      const nextPayload: EncryptedTransactionPayload = {
        ...payload,
        secrets: {
          ...payload.secrets,
          walletEpk: normalizedWalletEpk,
          verificationSymbols: [...symbols],
        },
      };
      this.db
        .prepare(
          `UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`,
        )
        .run(
          this.encryptPayload(lookup.transactionId, nextPayload),
          decisionTime,
          lookup.transactionId,
        );
      return { received: true as const, created: true };
    });
  }

  private activeResponseBinding(payload: EncryptedTransactionPayload): {
    request: ConnectRequest;
    requestDigest: string;
    handshakeKey?: Jwk;
  } | undefined {
    if (payload.secrets?.responseChannel === 'popup') {
      if (!payload.secrets.popupRequest || !payload.secrets.popupRequestDigest) return undefined;
      return {
        request: payload.secrets.popupRequest,
        requestDigest: payload.secrets.popupRequestDigest,
      };
    }
    if (!payload.secrets?.walletEpk) return undefined;
    return {
      request: payload.request,
      requestDigest: payload.requestDigest,
      handshakeKey: payload.secrets.walletEpk,
    };
  }

  /**
   * Seals a fresh `post_message` connect request to the wallet popup's ephemeral X25519 key
   * so same-browser approval completes over `window.postMessage` without verification emojis.
   * Re-calling while `awaiting_wallet` (e.g. popup closed and reopened) safely replaces the
   * pending popup request while keeping the cross-device relay link intact.
   */
  async issuePopupRequest(input: {
    transactionId: string;
    walletEpk: Jwk;
    walletOrigin: string;
  }): Promise<{ jwe: string; walletOrigin: string }> {
    if (typeof input.walletOrigin !== 'string' || input.walletOrigin !== this.walletOrigin) {
      throw new WalletConnectError(
        'wallet-origin-mismatch',
        400,
        'Wallet origin does not match configured wallet.',
      );
    }
    let normalizedWalletEpk: Jwk;
    try {
      assertX25519PublicJwk(input.walletEpk);
      normalizedWalletEpk = { kty: 'OKP', crv: 'X25519', x: input.walletEpk.x };
    } catch {
      throw new WalletConnectError('invalid-input', 400, 'Invalid wallet public key.');
    }

    const snapshot = this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      if (Number(row.expires_at) <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }
      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError(
          'request-unavailable',
          410,
          'Transaction is no longer awaiting wallet handshake.',
        );
      }
      const payload = this.decryptPayload(
        input.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets?.responsePrivateKey || !payload.request) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      }
      return payload;
    });

    const popupSigner = await DidJwk.create();
    const popupRequest: ConnectRequest = {
      ...snapshot.request,
      clientDid: popupSigner.uri,
      nonce: randomToken(),
      state: randomBytes(24).toString('base64url'),
      reply: { mode: 'post_message' },
    };
    if (snapshot.mode === 'authenticate') {
      assertConnectAuthenticationRequest(popupRequest);
    } else {
      assertConnectRequestAuthentication(popupRequest);
      assertConnectPermissionRequests(popupRequest.permissionRequests);
    }
    const popupRequestDigest = await connectAuthenticationRequestDigest(popupRequest);
    const jwe = await sealRequest({
      request: popupRequest,
      signer: popupSigner,
      encryption: {
        mode: 'ecdh-es',
        walletEpk: normalizedWalletEpk,
        walletOrigin: this.walletOrigin,
      },
    });

    this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      if (Number(row.expires_at) <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }
      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError(
          'request-unavailable',
          410,
          'Transaction is no longer awaiting wallet handshake.',
        );
      }
      const latest = this.decryptPayload(
        input.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!latest.secrets) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      }
      const nextPayload: EncryptedTransactionPayload = {
        ...latest,
        secrets: {
          ...latest.secrets,
          popupRequest,
          popupRequestDigest,
        },
      };
      this.db
        .prepare(
          `UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`,
        )
        .run(
          this.encryptPayload(input.transactionId, nextPayload),
          decisionTime,
          input.transactionId,
        );
    });

    return { jwe, walletOrigin: this.walletOrigin };
  }

  /**
   * Accepts a sealed `post_message` wallet response (or `DENIED`) forwarded by the
   * same-browser `/oauth/authorize` page. First-write-wins idempotency matches the relay callback.
   */
  acceptPopupResponse(input: { transactionId: string; payload: string }): { received: true; denied: boolean } {
    const idToken = input.payload;
    if (typeof idToken !== 'string' || idToken.length === 0) {
      throw new WalletConnectError('invalid-input', 400, 'Missing wallet response payload.');
    }
    if (idToken.length > MAX_COMPACT_RESPONSE_CHARS) {
      throw new WalletConnectError('payload-too-large', 413, 'Wallet response exceeds maximum size.');
    }
    if (
      idToken !== 'DENIED' &&
      (idToken.split('.').length !== 5 || !/^[A-Za-z0-9_.-]+$/u.test(idToken))
    ) {
      throw new WalletConnectError('invalid-input', 400, 'Wallet response must be DENIED or 5-part compact JWE.');
    }

    const responseHash = this.blindIndex('callback-response', idToken);
    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }

      const existingResponseHash =
        typeof row.callback_response_hash === 'string' ? row.callback_response_hash : undefined;
      if (existingResponseHash !== undefined) {
        if (
          status === 'completed' ||
          status === 'failed' ||
          status === 'claimed' ||
          status === 'wallet_verified_pending_consent'
        ) {
          throw new WalletConnectError('request-unavailable', 410, 'Transaction is already terminal.');
        }
        const expectedBuf = Buffer.from(existingResponseHash, 'hex');
        const actualBuf = Buffer.from(responseHash, 'hex');
        if (expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)) {
          return { received: true, denied: idToken === 'DENIED' };
        }
        throw new WalletConnectError(
          'callback-already-submitted',
          409,
          'A conflicting callback response was already submitted for this transaction.',
        );
      }

      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError('request-unavailable', 410, 'Transaction is no longer awaiting wallet.');
      }
      if (idToken === 'DENIED') {
        this.db
          .prepare(
            `UPDATE wallet_transactions
             SET status = 'cancelled', callback_response_hash = ?, encrypted_payload = NULL, updated_at = ?
             WHERE transaction_id = ?`,
          )
          .run(responseHash, decisionTime, input.transactionId);
        return { received: true, denied: true };
      }

      const payload = this.decryptPayload(
        input.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets?.popupRequest || !payload.secrets?.popupRequestDigest) {
        throw new WalletConnectError(
          'handshake-required',
          409,
          'Popup handshake must be initialized before submitting a popup response.',
        );
      }
      const nextPayload: EncryptedTransactionPayload = {
        ...payload,
        secrets: {
          ...payload.secrets,
          responseChannel: 'popup',
          responseJwe: idToken,
        },
      };
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'callback_received', callback_response_hash = ?, encrypted_payload = ?, updated_at = ?
           WHERE transaction_id = ?`,
        )
        .run(
          responseHash,
          this.encryptPayload(input.transactionId, nextPayload),
          decisionTime,
          input.transactionId,
        );
      return { received: true, denied: false };
    });
  }

  /**
   * Public transport callback (`POST /wallet/connect/callback`).
   * First-write-wins idempotency: 201 on first or identical retry, 409 on conflicting submission,
   * 410 if expired/terminal, 404 if unknown.
   */
  acceptWalletCallback(input: { state: string; idToken: string }): { received: true; denied: boolean } {
    if (!CONNECT_TOKEN_RE.test(input.state)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
    }
    const idToken = input.idToken;
    if (typeof idToken !== 'string' || idToken.length === 0) {
      throw new WalletConnectError('invalid-input', 400, 'Missing id_token.');
    }
    if (idToken.length > MAX_COMPACT_RESPONSE_CHARS) {
      throw new WalletConnectError('payload-too-large', 413, 'id_token exceeds maximum size.');
    }
    if (
      idToken !== 'DENIED' &&
      (idToken.split('.').length !== 5 || !/^[A-Za-z0-9_.-]+$/u.test(idToken))
    ) {
      throw new WalletConnectError('invalid-input', 400, 'id_token must be DENIED or 5-part compact JWE.');
    }

    const stateHash = this.blindIndex('callback-state', input.state);
    const responseHash = this.blindIndex('callback-response', idToken);

    return this.runTransaction((decisionTime, markExpired) => {
      const idx = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`,
        )
        .get(stateHash) as { transaction_id: string } | undefined;
      if (!idx) {
        throw new WalletConnectError('request-not-found', 404, 'Unknown callback state.');
      }

      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(idx.transaction_id) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('request-not-found', 404, 'Unknown callback state.');
      }

      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(idx.transaction_id);
        throw new WalletConnectError('request-expired', 410, 'Connect request has expired.');
      }

      const existingResponseHash =
        typeof row.callback_response_hash === 'string' ? row.callback_response_hash : undefined;

      if (existingResponseHash !== undefined) {
        if (
          status === 'completed' ||
          status === 'failed' ||
          status === 'claimed' ||
          status === 'wallet_verified_pending_consent'
        ) {
          throw new WalletConnectError('request-unavailable', 410, 'Transaction is already terminal.');
        }
        const expectedBuf = Buffer.from(existingResponseHash, 'hex');
        const actualBuf = Buffer.from(responseHash, 'hex');
        if (expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf)) {
          return { received: true, denied: idToken === 'DENIED' };
        }
        throw new WalletConnectError(
          'callback-already-submitted',
          409,
          'A conflicting callback response was already submitted for this state.',
        );
      }

      if (status !== 'awaiting_wallet') {
        throw new WalletConnectError('request-unavailable', 410, 'Transaction is no longer awaiting wallet.');
      }

      if (idToken === 'DENIED') {
        this.db
          .prepare(
            `UPDATE wallet_transactions
             SET status = 'cancelled', callback_response_hash = ?, encrypted_payload = NULL, updated_at = ?
             WHERE transaction_id = ?`,
          )
          .run(responseHash, decisionTime, idx.transaction_id);
        return { received: true, denied: true };
      }

      const payload = this.decryptPayload(
        idx.transaction_id,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing transport secrets.');
      }
      if (!payload.secrets.walletEpk) {
        throw new WalletConnectError(
          'handshake-required',
          409,
          'Wallet handshake must be completed before submitting a callback response.',
        );
      }
      const nextPayload: EncryptedTransactionPayload = {
        ...payload,
        secrets: {
          ...payload.secrets,
          responseChannel: 'relay',
          responseJwe: idToken,
        },
      };
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'callback_received', callback_response_hash = ?, encrypted_payload = ?, updated_at = ?
           WHERE transaction_id = ?`,
        )
        .run(
          responseHash,
          this.encryptPayload(idx.transaction_id, nextPayload),
          decisionTime,
          idx.transaction_id,
        );
      return { received: true, denied: false };
    });
  }

  /**
   * Public completion check (`GET /wallet/connect/complete/:state`).
   * Returns `true` ONLY when `status === 'completed'`.
   */
  isConnectComplete(state: string): boolean {
    if (!CONNECT_TOKEN_RE.test(state)) {
      throw new WalletConnectError('invalid-input', 400, 'Invalid state parameter.');
    }
    const stateHash = this.blindIndex('callback-state', state);
    return this.runTransaction(decisionTime => {
      const idx = this.db
        .prepare(
          `SELECT transaction_id FROM wallet_transport_indexes WHERE callback_state_hash = ?`,
        )
        .get(stateHash) as { transaction_id: string } | undefined;
      if (!idx) return false;
      const row = this.db
        .prepare(`SELECT status, expires_at FROM wallet_transactions WHERE transaction_id = ?`)
        .get(idx.transaction_id) as { status: string; expires_at: number } | undefined;
      if (!row) return false;
      void decisionTime;
      return row.status === 'completed';
    });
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
        const payload = this.decryptPayload(transactionId, row.encrypted_payload);
        return payload.secrets?.connectUri;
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
    connectorMeta?: ConnectorEnrollmentMeta;
    expectedOwnerDid?: string;
  } {
    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      let status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (
        (status === 'awaiting_wallet' ||
          status === 'callback_received' ||
          status === 'wallet_verified_pending_consent' ||
          status === 'claimed') &&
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
      if (
        (status === 'awaiting_wallet' || status === 'callback_received') &&
        row.encrypted_payload
      ) {
        try {
          const payload = this.decryptPayload(
            transactionId,
            row.encrypted_payload as Uint8Array,
          );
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
          status === 'callback_received' ||
          status === 'wallet_verified_pending_consent' ||
          status === 'claimed' ||
          status === 'completed',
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

  /**
   * Read-only cryptographic verification of the wallet callback owner DID without
   * consuming the transaction or burning an attempt, used to pre-fill scope upgrades
   * on the consent screen when no Briand browser session cookie is present.
   */
  async peekCallbackOwnerDid(transactionId: string): Promise<string | undefined> {
    let snapshot: {
      payload: EncryptedTransactionPayload;
      responseJwe: string;
      responsePrivateKey: Jwk;
      activeRequest: ConnectRequest;
      walletEpk?: Jwk;
    } | undefined;
    try {
      snapshot = this.runTransaction(decisionTime => {
        const row = this.db
          .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
          .get(transactionId) as Record<string, unknown> | undefined;
        if (!row || String(row.status) !== 'callback_received' || Number(row.expires_at) <= decisionTime || !row.encrypted_payload) {
          return undefined;
        }
        const payload = this.decryptPayload(transactionId, row.encrypted_payload as Uint8Array);
        const binding = this.activeResponseBinding(payload);
        if (!payload.secrets?.responseJwe || !payload.secrets?.responsePrivateKey || !binding) {
          return undefined;
        }
        return {
          payload,
          responseJwe: payload.secrets.responseJwe,
          responsePrivateKey: payload.secrets.responsePrivateKey,
          activeRequest: binding.request,
          walletEpk: binding.handshakeKey,
        };
      });
    } catch {
      return undefined;
    }
    if (!snapshot) return undefined;
    try {
      const { payload, responseJwe, responsePrivateKey, activeRequest, walletEpk } = snapshot;
      const expected = {
        clientDid: activeRequest.clientDid,
        nonce: activeRequest.nonce,
        state: activeRequest.state,
        ...(walletEpk ? { handshakeKey: walletEpk } : {}),
        ...(payload.expectedOwnerDid ? { providerDid: payload.expectedOwnerDid } : {}),
      };
      if (payload.mode === 'authenticate') {
        const authRes = await openAuthenticationResponse({ jwe: responseJwe, recipientPrivateKey: responsePrivateKey, expected });
        const proof = await verifyOwnerAuthenticationProof({
          proof: authRes.authenticationProof,
          request: activeRequest,
          providerDid: authRes.providerDid,
          expected: { audience: payload.audience, challenge: payload.challenge },
          resolver: this.didResolver,
        });
        return proof.subject;
      }
      const connectRes = await openResponse({ jwe: responseJwe, recipientPrivateKey: responsePrivateKey, expected });
      if (!connectRes.authenticationProof) return undefined;
      const proof = await verifyOwnerAuthenticationProof({
        proof: connectRes.authenticationProof,
        request: activeRequest,
        providerDid: connectRes.providerDid,
        expected: { audience: payload.audience, challenge: payload.challenge },
        resolver: this.didResolver,
      });
      return proof.subject;
    } catch {
      return undefined;
    }
  }

  /**
   * Durably reserves 1 of 5 verification attempts in SQLite BEFORE async JWE decryption.
   * Does NOT consume an attempt when `status === 'awaiting_wallet'` (409 `connect-response-pending`).
   */
  reserveConnectVerification(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  }): {
    attemptNumber: number;
    payload: EncryptedTransactionPayload;
    responseJwe: string;
    responsePrivateKey: Jwk;
    activeRequest: ConnectRequest;
    activeRequestDigest: string;
    walletEpk?: Jwk;
  } {
    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }

      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      const attemptCount = Number(row.attempt_count);

      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Wallet transaction has expired.');
      }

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
        throw new WalletConnectError(
          'transaction-not-active',
          410,
          `Transaction is already ${status}.`,
        );
      }

      if (input.expectedOAuthBinding) {
        const expectedHash = this.blindIndex(
          'oauth-binding',
          canonicalJson(normalizeOAuthBinding(input.expectedOAuthBinding)),
        );
        if (row.oauth_binding_hash !== expectedHash) {
          throw new WalletConnectError('binding-mismatch', 400, 'OAuth request binding mismatch.');
        }
      }

      const payload = this.decryptPayload(
        input.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.secrets?.responseJwe || !payload.secrets?.responsePrivateKey) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing callback ciphertext.');
      }
      const binding = this.activeResponseBinding(payload);
      if (!binding) {
        throw new WalletConnectError('handshake-required', 409, 'Wallet handshake key is missing.');
      }

      const nextAttempt = attemptCount + 1;
      this.db
        .prepare(
          `UPDATE wallet_transactions SET attempt_count = ?, updated_at = ? WHERE transaction_id = ?`,
        )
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

  private markFailedExhausted(transactionId: string): void {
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

  private async resolveOwnerDwnEndpoints(ownerDid: string): Promise<string[]> {
    return resolveOwnerDwnEndpoints(ownerDid, this.didResolver, { fallback: this.defaultDwnEndpoints, allowLoopback: !this.production });
  }

  private assertReadOnlyGrants(
    grants: DataEncodedRecordsWriteMessage[],
    sessionRevocations: readonly SessionRevocation[],
    allowedModules: ReadonlySet<string>,
    expectedOwnerDid: string,
    expectedDelegateDid: string,
  ): void {
    if (!Array.isArray(grants) || grants.length === 0) {
      throw new Error('Delegated connect response contained no permission grants.');
    }
    const revocationGrantIds = new Map<string, string>();
    for (const rev of sessionRevocations ?? []) {
      revocationGrantIds.set(rev.revocationGrantId, rev.grantId);
    }
    const allGrantRecordIds = new Set(grants.map(g => g.recordId));

    let hasRecordReadGrant = false;
    for (const grantMsg of grants) {
      const parsed = PermissionGrant.parse(grantMsg);
      if (parsed.grantee !== expectedDelegateDid) {
        throw new Error('Permission grant grantee mismatch.');
      }
      if (parsed.grantor !== expectedOwnerDid) {
        throw new Error('Permission grant grantor mismatch.');
      }
      const scope = parsed.scope as {
        interface: string;
        method: string;
        module?: string;
        contextId?: string;
      };
      if (scope.interface === DwnInterfaceName.Messages) {
        throw new Error('MessagesRead grants are forbidden on delegated MCP sessions.');
      }

      // Per-grant contextId-scoped session-revocation grants minted by executeConnectApproval
      const revokedTargetId = revocationGrantIds.get(parsed.id);
      if (
        revokedTargetId !== undefined &&
        allGrantRecordIds.has(revokedTargetId) &&
        scope.interface === DwnInterfaceName.Records &&
        scope.method === DwnMethodName.Write &&
        scope.module === PermissionsModule.uri &&
        scope.contextId === revokedTargetId
      ) {
        continue;
      }

      if (
        scope.method === DwnMethodName.Write ||
        scope.method === DwnMethodName.Delete ||
        scope.method === DwnMethodName.Configure
      ) {
        throw new Error(`Mutating grant ${scope.interface}.${scope.method} is forbidden.`);
      }
      const isAllowedRead =
        (scope.interface === DwnInterfaceName.Records &&
          (scope.method === DwnMethodName.Read || scope.method === DwnMethodName.Query)) ||
        (scope.interface === DwnInterfaceName.Modules && scope.method === DwnMethodName.Query);
      if (!isAllowedRead) {
        throw new Error(`Unsupported grant scope ${scope.interface}.${scope.method}.`);
      }
      if (!scope.module || !allowedModules.has(scope.module)) {
        throw new Error(`Grant scope module "${String(scope.module)}" was not requested.`);
      }
      if (scope.interface === DwnInterfaceName.Records) {
        hasRecordReadGrant = true;
      }
    }
    if (!hasRecordReadGrant) {
      throw new Error('Delegated connect response lacked Records.Read grant.');
    }
  }

  /**
   * Returns the cached verified `ownerDid` for a transaction paused in
   * `wallet_verified_pending_consent`, without repeating callback decryption or DID resolution.
   */
  getCachedVerifiedOwnerDid(transactionId: string): string | undefined {
    try {
      return this.runTransaction((decisionTime, markExpired) => {
        const row = this.db
          .prepare(`SELECT status, expires_at, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
          .get(transactionId) as { status: string; expires_at: number; encrypted_payload: Uint8Array | null } | undefined;
        if (!row || row.status !== 'wallet_verified_pending_consent' || !row.encrypted_payload) {
          return undefined;
        }
        if (Number(row.expires_at) <= decisionTime) {
          markExpired(transactionId);
          return undefined;
        }
        const payload = this.decryptPayload(transactionId, row.encrypted_payload);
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

  private async verifyCallbackPayload(
    transactionId: string,
    attemptNumber: number,
    payload: EncryptedTransactionPayload,
    responseJwe: string,
    responsePrivateKey: Jwk,
    activeRequest: ConnectRequest,
    walletEpk: Jwk | undefined,
  ): Promise<{
    verifiedProof: Awaited<ReturnType<typeof verifyOwnerAuthenticationProof>>;
    verifiedSession: VerifiedWalletSession;
  }> {
    try {
      const expected = {
        clientDid: activeRequest.clientDid,
        nonce: activeRequest.nonce,
        state: activeRequest.state,
        ...(walletEpk ? { handshakeKey: walletEpk } : {}),
        ...(payload.expectedOwnerDid ? { providerDid: payload.expectedOwnerDid } : {}),
      };
      if (payload.mode === 'authenticate') {
        const authRes = await openAuthenticationResponse({
          jwe: responseJwe,
          recipientPrivateKey: responsePrivateKey,
          expected,
        });
        const verifiedProof = await verifyOwnerAuthenticationProof({
          proof: authRes.authenticationProof,
          request: activeRequest,
          providerDid: authRes.providerDid,
          expected: {
            audience: payload.audience,
            challenge: payload.challenge,
          },
          resolver: this.didResolver,
        });
        const dwnEndpoints = await this.resolveOwnerDwnEndpoints(verifiedProof.subject);
        return {
          verifiedProof,
          verifiedSession: {
            mode: 'authenticate',
            ownerDid: verifiedProof.subject,
            providerDid: authRes.providerDid,
            authenticatedAt: verifiedProof.issuedAt,
            dwnEndpoints,
            scopeProtocols: [],
          },
        };
      }
      const connectRes = await openResponse({
        jwe: responseJwe,
        recipientPrivateKey: responsePrivateKey,
        expected,
      });
      if (!connectRes.authenticationProof) {
        throw new Error('Missing mandatory authenticationProof in delegated connect response.');
      }
      const verifiedProof = await verifyOwnerAuthenticationProof({
        proof: connectRes.authenticationProof,
        request: activeRequest,
        providerDid: connectRes.providerDid,
        expected: {
          audience: payload.audience,
          challenge: payload.challenge,
        },
        resolver: this.didResolver,
      });
      if (!connectRes.delegatePortableDid || !isPortableDid(connectRes.delegatePortableDid)) {
        throw new Error('Missing valid delegatePortableDid in connect response.');
      }
      if (connectRes.delegatePortableDid.uri !== connectRes.delegateDid) {
        throw new Error('delegatePortableDid URI mismatch.');
      }
      const { portableDid: augmentedDelegateDid } = await ensureDelegateX25519PrivateKey(
        connectRes.delegatePortableDid,
      );
      this.assertReadOnlyGrants(
        connectRes.delegateGrants,
        connectRes.sessionRevocations ?? [],
        new Set(payload.scopeProtocols),
        verifiedProof.subject,
        augmentedDelegateDid.uri,
      );
      const dwnEndpoints = await this.resolveOwnerDwnEndpoints(verifiedProof.subject);
      return {
        verifiedProof,
        verifiedSession: {
          mode: 'delegate-read',
          ownerDid: verifiedProof.subject,
          providerDid: connectRes.providerDid,
          authenticatedAt: verifiedProof.issuedAt,
          delegatePortableDid: augmentedDelegateDid,
          delegateGrants: connectRes.delegateGrants,
          sessionRevocations: connectRes.sessionRevocations,
          dwnEndpoints,
          scopeProtocols: [...payload.scopeProtocols],
        },
      };
    } catch {
      if (attemptNumber >= CONNECT_VERIFICATION_ATTEMPTS) {
        this.markFailedExhausted(transactionId);
        throw new WalletConnectError(
          'verification-attempts-exhausted',
          429,
          'Maximum verification attempts (5) exhausted; transaction secrets purged.',
        );
      }
      throw new WalletConnectError(
        'wallet-verification-failed',
        401,
        `Wallet response verification failed (${CONNECT_VERIFICATION_ATTEMPTS - attemptNumber} attempts remaining).`,
      );
    }
  }

  /**
   * Verifies the wallet callback once, purges transport secrets, and transitions
   * `callback_received -> wallet_verified_pending_consent` without mutating grants
   * or issuing an OAuth code. Reuses cached verified state on subsequent calls.
   */
  async verifyWalletCallbackOnce(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  }): Promise<{
    ownerDid: string;
    session: VerifiedWalletSession;
    oauthBinding?: CanonicalOAuthBinding;
    connectorMeta?: ConnectorEnrollmentMeta;
    ownerConsent?: WalletOwnerConsentSelection;
    alreadyVerified: boolean;
    hasConfirmationChallenge: boolean;
  }> {
    const readCached = () =>
      this.runTransaction((decisionTime, markExpired) => {
        const row = this.db
          .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
          .get(input.transactionId) as Record<string, unknown> | undefined;
        if (!row) {
          throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
        }
        const status = String(row.status) as WalletTransactionStatus;
        const expiresAt = Number(row.expires_at);
        if (expiresAt <= decisionTime || status === 'expired') {
          markExpired(input.transactionId);
          throw new WalletConnectError('request-expired', 410, 'Wallet transaction has expired.');
        }
        if (input.expectedOAuthBinding) {
          const expectedHash = this.blindIndex(
            'oauth-binding',
            canonicalJson(normalizeOAuthBinding(input.expectedOAuthBinding)),
          );
          if (row.oauth_binding_hash !== expectedHash) {
            throw new WalletConnectError('binding-mismatch', 400, 'OAuth request binding mismatch.');
          }
        }
        if (status !== 'wallet_verified_pending_consent') {
          return undefined;
        }
        const payload = this.decryptPayload(
          input.transactionId,
          row.encrypted_payload as Uint8Array | null,
        );
        if (!payload.verifiedCallback) {
          throw new WalletConnectError('integrity-failed', 500, 'Missing verified callback record.');
        }
        if (payload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
          markExpired(input.transactionId);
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
      });

    const cached = readCached();
    if (cached) return cached;

    const reserved = this.reserveConnectVerification(input);
    const { verifiedProof, verifiedSession } = await this.verifyCallbackPayload(
      input.transactionId,
      reserved.attemptNumber,
      reserved.payload,
      reserved.responseJwe,
      reserved.responsePrivateKey,
      reserved.activeRequest,
      reserved.walletEpk,
    );

    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Wallet transaction expired during verification.');
      }
      if (status === 'wallet_verified_pending_consent') {
        const existingPayload = this.decryptPayload(
          input.transactionId,
          row.encrypted_payload as Uint8Array | null,
        );
        if (!existingPayload.verifiedCallback) {
          throw new WalletConnectError('integrity-failed', 500, 'Missing verified callback record.');
        }
        if (existingPayload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
          markExpired(input.transactionId);
          throw new WalletConnectError('proof-expired', 410, 'Owner authentication proof expired.');
        }
        return {
          ownerDid: existingPayload.verifiedCallback.ownerDid,
          session: existingPayload.verifiedCallback.verifiedSession,
          ...(existingPayload.oauthBinding ? { oauthBinding: existingPayload.oauthBinding } : {}),
          ...(existingPayload.connectorMeta ? { connectorMeta: existingPayload.connectorMeta } : {}),
          ...(existingPayload.ownerConsent ? { ownerConsent: existingPayload.ownerConsent } : {}),
          alreadyVerified: true,
          hasConfirmationChallenge: Boolean(existingPayload.verifiedCallback.confirmTokenHash),
        };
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

      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'wallet_verified_pending_consent', encrypted_payload = ?, updated_at = ?
           WHERE transaction_id = ? AND status = 'callback_received'`,
        )
        .run(
          this.encryptPayload(input.transactionId, verifiedPayload),
          decisionTime,
          input.transactionId,
        );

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
   * Issues a single-use confirmation token bound to the pending transaction, verified
   * owner DID, and initiating browser nonce (`HttpOnly; SameSite=Lax` cookie).
   * Persists only the SHA-256 hash while keeping status at `wallet_verified_pending_consent`.
   */
  private loadPendingVerifiedTx(
    transactionId: string,
    decisionTime: number,
    markExpired: (id: string) => void,
    options: { expectedOAuthBinding?: CanonicalOAuthBinding; checkProofExpiry?: boolean; statusMessage?: string } = {},
  ): {
    row: Record<string, unknown>;
    payload: EncryptedTransactionPayload;
    verifiedCallback: NonNullable<EncryptedTransactionPayload['verifiedCallback']>;
  } {
    const row = this.db
      .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
      .get(transactionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
    }
    const status = String(row.status) as WalletTransactionStatus;
    const expiresAt = Number(row.expires_at);
    if (expiresAt <= decisionTime || status === 'expired') {
      markExpired(transactionId);
      throw new WalletConnectError('request-expired', 410, 'Wallet transaction has expired.');
    }
    if (status !== 'wallet_verified_pending_consent') {
      throw new WalletConnectError(
        'transaction-not-pending-consent',
        409,
        options.statusMessage ?? `Transaction is already ${status}.`,
      );
    }
    if (options.expectedOAuthBinding) {
      const expectedBindingHash = this.blindIndex(
        'oauth-binding',
        canonicalJson(normalizeOAuthBinding(options.expectedOAuthBinding)),
      );
      if (row.oauth_binding_hash !== expectedBindingHash) {
        throw new WalletConnectError('binding-mismatch', 400, 'OAuth binding mismatch.');
      }
    }
    const payload = this.decryptPayload(
      transactionId,
      row.encrypted_payload as Uint8Array | null,
    );
    if (!payload.verifiedCallback) {
      throw new WalletConnectError('integrity-failed', 500, 'Missing verified callback record.');
    }
    if (options.checkProofExpiry !== false && payload.verifiedCallback.proofExpiresAt * 1000 <= decisionTime) {
      markExpired(transactionId);
      throw new WalletConnectError('proof-expired', 410, 'Owner proof expired before completion.');
    }
    return { row, payload, verifiedCallback: payload.verifiedCallback };
  }

  private assertUpgradeConfirmBinding(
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
    const suppliedHash = hashUpgradeConfirmToken(
      transactionId,
      verifiedCallback.ownerDid,
      browserNonce,
      confirmToken,
    );
    if (
      expectedHash.byteLength !== suppliedHash.byteLength ||
      !timingSafeEqual(expectedHash, suppliedHash)
    ) {
      throw new WalletConnectError(
        'confirm-mismatch',
        403,
        'Confirmation token does not match this browser session.',
      );
    }
  }

  issueUpgradeConfirmationChallenge(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    ownerConsentDraft?: WalletOwnerConsentSelection;
  }): {
    confirmToken: string;
    browserNonce: string;
    ownerDid: string;
    session: VerifiedWalletSession;
    oauthBinding?: CanonicalOAuthBinding;
    ownerConsent?: WalletOwnerConsentSelection;
  } {
    return this.runTransaction((decisionTime, markExpired) => {
      const { payload, verifiedCallback } = this.loadPendingVerifiedTx(
        input.transactionId,
        decisionTime,
        markExpired,
        {
          expectedOAuthBinding: input.expectedOAuthBinding,
          statusMessage: 'Transaction cannot issue a confirmation challenge in its current state.',
        },
      );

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

      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET encrypted_payload = ?, updated_at = ?
           WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
        )
        .run(
          this.encryptPayload(input.transactionId, nextPayload),
          decisionTime,
          input.transactionId,
        );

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
   * Atomically validates confirmation binding (when required or when a challenge hash exists),
   * transitions `wallet_verified_pending_consent -> completed`, purges `encrypted_payload`,
   * and returns the verified session. Concurrent submissions can succeed at most once.
   */
  consumeVerifiedTransaction(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    confirmToken?: string;
    browserNonce?: string;
    requireConfirmation: boolean;
  }): {
    session: VerifiedWalletSession;
    oauthBinding?: CanonicalOAuthBinding;
    connectorMeta?: ConnectorEnrollmentMeta;
    ownerConsent?: WalletOwnerConsentSelection;
  } {
    return this.runTransaction((decisionTime, markExpired) => {
      const { payload, verifiedCallback } = this.loadPendingVerifiedTx(
        input.transactionId,
        decisionTime,
        markExpired,
        { expectedOAuthBinding: input.expectedOAuthBinding },
      );

      if (input.requireConfirmation || Boolean(verifiedCallback.confirmTokenHash)) {
        this.assertUpgradeConfirmBinding(
          input.transactionId,
          verifiedCallback,
          input.confirmToken,
          input.browserNonce,
        );
      }

      const updateResult = this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'completed', completed_at = ?, encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
        )
        .run(decisionTime, decisionTime, input.transactionId);
      if (Number(updateResult.changes) !== 1) {
        throw new WalletConnectError(
          'transaction-not-pending-consent',
          409,
          'Confirmation has already been processed.',
        );
      }

      return {
        session: verifiedCallback.verifiedSession,
        ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
        ...(payload.connectorMeta ? { connectorMeta: payload.connectorMeta } : {}),
        ...(payload.ownerConsent ? { ownerConsent: payload.ownerConsent } : {}),
      };
    });
  }

  /**
   * Declines a pending verified confirmation after validating its single-use token
   * and browser nonce cookie, purging confirmation material and leaving prior grants intact.
   */
  declinePendingConfirmation(input: {
    transactionId: string;
    confirmToken: string;
    browserNonce: string;
  }): void {
    this.runTransaction((decisionTime, markExpired) => {
      const { verifiedCallback } = this.loadPendingVerifiedTx(
        input.transactionId,
        decisionTime,
        markExpired,
        { checkProofExpiry: false },
      );
      this.assertUpgradeConfirmBinding(
        input.transactionId,
        verifiedCallback,
        input.confirmToken,
        input.browserNonce,
      );
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'cancelled', encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ? AND status = 'wallet_verified_pending_consent'`,
        )
        .run(decisionTime, input.transactionId);
    });
  }

  /**
   * Reserves an attempt, opens the handshake-bound wallet response, verifies the owner
   * cryptographic proof (and read-only DWN grants in `delegate-read` mode), and issues
   * a keyed `claimToken`.
   */
  async verifyAndClaim(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  }): Promise<{
    claimToken: string;
    session: VerifiedWalletSession;
    oauthBinding?: CanonicalOAuthBinding;
    connectorMeta?: ConnectorEnrollmentMeta;
  }> {
    const reserved = this.reserveConnectVerification(input);
    const { payload, responseJwe, responsePrivateKey, activeRequest, activeRequestDigest, walletEpk, attemptNumber } = reserved;
    const { verifiedProof, verifiedSession } = await this.verifyCallbackPayload(
      input.transactionId,
      attemptNumber,
      payload,
      responseJwe,
      responsePrivateKey,
      activeRequest,
      walletEpk,
    );

    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Wallet transaction expired during verification.');
      }
      if (status !== 'callback_received') {
        throw new WalletConnectError('transaction-not-active', 409, 'Transaction already claimed or cancelled.');
      }
      const nowSec = Math.floor(decisionTime / 1000);
      if (
        verifiedProof.audience !== payload.audience ||
        verifiedProof.challenge !== payload.challenge ||
        verifiedProof.requestDigest !== activeRequestDigest ||
        verifiedProof.expiresAt <= nowSec
      ) {
        throw new WalletConnectError('proof-expired', 410, 'Owner authentication proof expired or mismatched.');
      }

      const claimToken = randomBytes(32).toString('base64url');
      const claimedPayload: EncryptedTransactionPayload = {
        ...payload,
        secrets: undefined,
        claim: {
          tokenSha256Hex: hashClaimToken(claimToken).toString('hex'),
          proofExpiresAt: verifiedProof.expiresAt,
          verifiedSession,
        },
      };

      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'claimed', encrypted_payload = ?, updated_at = ?
           WHERE transaction_id = ?`,
        )
        .run(
          this.encryptPayload(input.transactionId, claimedPayload),
          decisionTime,
          input.transactionId,
        );

      return {
        claimToken,
        session: verifiedSession,
        ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
        ...(payload.connectorMeta ? { connectorMeta: payload.connectorMeta } : {}),
      };
    });
  }

  /** Binds the owner's consent selection (OAuth scopes + memory kinds) onto a pending wallet transaction. */
  setOwnerConsent(transactionId: string, selection: WalletOwnerConsentSelection): void {
    this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(transactionId);
        throw new WalletConnectError('request-expired', 410, 'Wallet transaction has expired.');
      }
      if (
        status !== 'awaiting_wallet' &&
        status !== 'callback_received' &&
        status !== 'wallet_verified_pending_consent'
      ) {
        throw new WalletConnectError('transaction-not-active', 409, 'Wallet transaction can no longer be updated.');
      }
      const payload = this.decryptPayload(transactionId, row.encrypted_payload as Uint8Array);
      const nextPayload: EncryptedTransactionPayload = {
        ...payload,
        ownerConsent: {
          ...(selection.approvedScopes ? { approvedScopes: [...selection.approvedScopes] } : {}),
          ...(selection.allowedMemoryScopes ? { allowedMemoryScopes: [...selection.allowedMemoryScopes] } : {}),
        },
      };
      this.db
        .prepare(`UPDATE wallet_transactions SET encrypted_payload = ?, updated_at = ? WHERE transaction_id = ?`)
        .run(this.encryptPayload(transactionId, nextPayload), decisionTime, transactionId);
    });
  }

  /**
   * Atomically verifies `claimToken` (`timingSafeEqual` on SHA-256 hashes) + canonical OAuth binding,
   * marks `status = 'completed'`, purges `encrypted_payload = NULL`, and returns the verified session.
   */
  completeClaimedTransaction(input: {
    transactionId: string;
    claimToken: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  }): {
    session: VerifiedWalletSession;
    oauthBinding?: CanonicalOAuthBinding;
    connectorMeta?: ConnectorEnrollmentMeta;
    ownerConsent?: WalletOwnerConsentSelection;
  } {
    if (typeof input.claimToken !== 'string' || input.claimToken.length < 16 || input.claimToken.length > 256) {
      throw new WalletConnectError('claim-mismatch', 401, 'Invalid claimToken.');
    }
    const suppliedHash = hashClaimToken(input.claimToken);

    return this.runTransaction((decisionTime, markExpired) => {
      const row = this.db
        .prepare(`SELECT * FROM wallet_transactions WHERE transaction_id = ?`)
        .get(input.transactionId) as Record<string, unknown> | undefined;
      if (!row) {
        throw new WalletConnectError('transaction-not-found', 404, 'Wallet transaction not found.');
      }
      const status = String(row.status) as WalletTransactionStatus;
      const expiresAt = Number(row.expires_at);
      if (expiresAt <= decisionTime || status === 'expired') {
        markExpired(input.transactionId);
        throw new WalletConnectError('request-expired', 410, 'Wallet transaction has expired.');
      }
      if (status !== 'claimed') {
        throw new WalletConnectError('transaction-not-claimed', 409, 'Wallet transaction is not in claimed state.');
      }

      if (input.expectedOAuthBinding) {
        const expectedBindingHash = this.blindIndex(
          'oauth-binding',
          canonicalJson(normalizeOAuthBinding(input.expectedOAuthBinding)),
        );
        if (row.oauth_binding_hash !== expectedBindingHash) {
          throw new WalletConnectError('binding-mismatch', 400, 'OAuth binding mismatch.');
        }
      }

      const payload = this.decryptPayload(
        input.transactionId,
        row.encrypted_payload as Uint8Array | null,
      );
      if (!payload.claim) {
        throw new WalletConnectError('integrity-failed', 500, 'Missing claim record.');
      }

      const expectedHash = Buffer.from(payload.claim.tokenSha256Hex, 'hex');
      if (
        expectedHash.byteLength !== suppliedHash.byteLength ||
        !timingSafeEqual(expectedHash, suppliedHash)
      ) {
        throw new WalletConnectError('claim-mismatch', 401, 'Invalid claimToken for transaction.');
      }

      if (payload.claim.proofExpiresAt * 1000 <= decisionTime) {
        markExpired(input.transactionId);
        throw new WalletConnectError('proof-expired', 410, 'Owner proof expired before completion.');
      }

      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'completed', completed_at = ?, encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ?`,
        )
        .run(decisionTime, decisionTime, input.transactionId);

      return {
        session: payload.claim.verifiedSession,
        ...(payload.oauthBinding ? { oauthBinding: payload.oauthBinding } : {}),
        ...(payload.connectorMeta ? { connectorMeta: payload.connectorMeta } : {}),
        ...(payload.ownerConsent ? { ownerConsent: payload.ownerConsent } : {}),
      };
    });
  }

  cancelTransaction(transactionId: string): void {
    this.runTransaction(decisionTime => {
      this.db
        .prepare(
          `UPDATE wallet_transactions
           SET status = 'cancelled', encrypted_payload = NULL, updated_at = ?
           WHERE transaction_id = ? AND status IN ('awaiting_wallet', 'callback_received', 'wallet_verified_pending_consent')`,
        )
        .run(decisionTime, transactionId);
    });
  }

  close(): void {
    this.payloadKey.fill(0);
    this.indexKey.fill(0);
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
