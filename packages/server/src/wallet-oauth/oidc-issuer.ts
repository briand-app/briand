import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import {
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  toBase64Url,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isReservedModule } from '@briand/shared/reserved-modules';
import {
  DEFAULT_OAUTH_SCOPES,
  matchesRegisteredRedirectUri,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAUTH_ADVERTISED_SCOPES,
  OAuthEnrollmentError,
  OAUTH_SUPPORTED_SCOPES,
  resolveOwnerApprovedOAuthScopes,
  validateOwnerMemoryScopes,
  WalletConnectController,
  type DnsLookupFn,
  type RegisteredOAuthClient,
} from './connect-controller.js';

export {
  DEFAULT_OAUTH_SCOPES,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAUTH_ADVERTISED_SCOPES,
  OAUTH_SUPPORTED_SCOPES,
  resolveOwnerApprovedOAuthScopes,
};
import {
  openSecureSqliteDatabase,
  secureSqliteFiles,
  WalletTransactionStore,
  type CanonicalOAuthBinding,
  type VerifiedWalletSession,
  type WalletOwnerConsentSelection,
} from './wallet-transactions.js';
import {
  HkdfSqliteWorkloadSealer,
  type SealedDelegatedSessionPayload,
  type WorkloadKeySealer,
} from './workload-sealer.js';

export interface OAuthAccessTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  client_id: string;
  entry_id: string;
  spiffe_id: string;
  grant_generation: number;
  grant_family_id: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token?: string;
  scope: string;
  resource: string;
}

export interface OAuthPublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  alg: 'EdDSA';
  use: 'sig';
  kid: string;
  x: string;
}

function fromBase64Url(value: string): Buffer {
  return Buffer.from(value, 'base64url');
}

function hashToken(raw: string): string {
  return createHash('sha256').update(`enbox:oauth-token:v1\0${raw}`).digest('hex');
}

function computeEd25519JwkThumbprint(x: string): string {
  // RFC 7638 canonical lexicographic member order for OKP JWK: crv, kty, x
  const canonical = JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x });
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

export function computeS256CodeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

const SAFE_HOST_HEADER_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/iu;

export interface OAuthIssuerOptions {
  db?: DatabaseSync;
  dbPath?: string;
  path?: string;
  sealer?: WorkloadKeySealer;
  masterKey?: string;
  production?: boolean;
  issuerUrl?: string;
  walletConnectUrl?: string;
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  now?: () => number;
  /** Access-token lifetime in seconds, tuned independently of the underlying wallet grant (no 30-day floor). */
  accessTokenTtlSeconds?: number;
  fetchImpl?: typeof fetch;
  fetchFn?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  issuerKeyPair?: {
    privateKey: CryptoKey;
    publicKey?: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  };
}

export class OAuthIssuer {
  readonly db: DatabaseSync;
  private readonly dbPath?: string;
  private readonly ownsDb: boolean;
  readonly sealer: WorkloadKeySealer;
  readonly connectController: WalletConnectController;
  readonly walletTransactions: WalletTransactionStore;
  readonly production: boolean;
  readonly hasPinnedIssuerUrl: boolean;
  private readonly now: () => number;
  private readonly accessTokenTtlSeconds?: number;
  readonly issuerUrl: string;
  private readonly masterKeyBytes: Buffer;
  private inSyncTx = false;
  private readonly revocationListeners = new Set<(ownerDid: string, entryId: string) => void>();
  private keyPairPromise?: Promise<{
    kid: string;
    privateKey: CryptoKey;
    publicKey: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }>;

  private readonly selectIssuerKeyStmt: StatementSync;
  private readonly upsertIssuerKeyStmt: StatementSync;
  private readonly insertAuthCodeStmt: StatementSync;
  private readonly selectAuthCodeStmt: StatementSync;
  private readonly consumeAuthCodeAtomicStmt: StatementSync;
  private readonly pruneExpiredAuthCodesStmt: StatementSync;
  private readonly insertRefreshTokenStmt: StatementSync;
  private readonly selectRefreshTokenStmt: StatementSync;
  private readonly consumeRefreshTokenAtomicStmt: StatementSync;
  private readonly revokeFamilyRefreshStmt: StatementSync;
  private readonly revokeEntryRefreshStmt: StatementSync;
  private readonly pruneExpiredRefreshStmt: StatementSync;
  private readonly upsertRevokedFamilyStmt: StatementSync;
  private readonly selectRevokedFamilyStmt: StatementSync;
  private readonly upsertRevokedJtiStmt: StatementSync;
  private readonly selectRevokedJtiStmt: StatementSync;
  private readonly pruneRevokedJtiStmt: StatementSync;

  constructor(options: OAuthIssuerOptions = {}) {
    this.production = Boolean(options.production);
    this.now = options.now ?? Date.now;
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds;
    this.hasPinnedIssuerUrl = Boolean(options.issuerUrl && options.issuerUrl.trim());
    this.issuerUrl = (options.issuerUrl || 'https://enbox.id').replace(/\/+$/, '');

    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    } else {
      const targetPath = options.dbPath ?? options.path ?? ':memory:';
      this.dbPath = targetPath;
      this.db = openSecureSqliteDatabase(targetPath);
      this.ownsDb = true;
    }

    const defaultSealer =
      options.sealer ??
      new HkdfSqliteWorkloadSealer({
        db: this.db,
        masterKey: options.masterKey,
        production: this.production,
      });
    this.sealer = defaultSealer;

    const derivedMasterKeyBytes =
      defaultSealer.getMasterKeyBytes?.() ??
      Buffer.from(
        options.masterKey ??
          process.env.ENBOX_OAUTH_MASTER_KEY ??
          'enbox-dev-only-oauth-master-key-32-bytes-minimum!!',
        'utf8',
      );
    this.masterKeyBytes = derivedMasterKeyBytes;

    this.connectController = new WalletConnectController({
      db: this.db,
      sealer: this.sealer,
      pinWrappingKey: derivedMasterKeyBytes,
      now: this.now,
      fetchImpl: options.fetchImpl,
      fetchFn: options.fetchFn,
      lookupImpl: options.lookupImpl,
    });

    this.walletTransactions = new WalletTransactionStore({
      db: this.db,
      masterKey: derivedMasterKeyBytes,
      issuerUrl: this.issuerUrl,
      walletConnectUrl: options.walletConnectUrl,
      production: this.production,
      defaultDwnEndpoints: options.defaultDwnEndpoints,
      didResolver: options.didResolver,
      didDhtNetwork: options.didDhtNetwork,
      now: this.now,
    });

    if (options.issuerKeyPair) {
      const pair = options.issuerKeyPair;
      const kid = computeEd25519JwkThumbprint(pair.publicKeyJwk.x);
      this.keyPairPromise = (async () => ({
        kid,
        privateKey: pair.privateKey,
        publicKey:
          pair.publicKey ??
          (await crypto.subtle.importKey(
            'jwk',
            pair.publicKeyJwk,
            { name: 'Ed25519' },
            true,
            ['verify'],
          )),
        publicKeyJwk: pair.publicKeyJwk,
      }))();
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_issuer_keys (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        kid TEXT NOT NULL,
        public_jwk_json TEXT NOT NULL,
        sealed_key BLOB NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
        code_hash TEXT PRIMARY KEY,
        grant_family_id TEXT NOT NULL,
        transaction_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        consumed_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        grant_family_id TEXT NOT NULL,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        consumed_at TEXT,
        revoked_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(grant_family_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_refresh_entry ON oauth_refresh_tokens(entry_id);

      CREATE TABLE IF NOT EXISTS oauth_revoked_families (
        grant_family_id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        revoked_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_revoked_jti (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        revoked_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_oauth_revoked_jti_exp ON oauth_revoked_jti(expires_at);
    `);

    const authCodeCols = this.db
      .prepare(`PRAGMA table_info(oauth_authorization_codes)`)
      .all() as Array<{ name: string }>;
    if (!authCodeCols.some(c => c.name === 'grant_family_id')) {
      this.db.exec(
        `ALTER TABLE oauth_authorization_codes ADD COLUMN grant_family_id TEXT NOT NULL DEFAULT ''`,
      );
    }

    if (this.dbPath) {
      secureSqliteFiles(this.dbPath);
    }

    this.selectIssuerKeyStmt = this.db.prepare(
      `SELECT kid, public_jwk_json, sealed_key FROM oauth_issuer_keys WHERE singleton = 1`,
    );
    this.upsertIssuerKeyStmt = this.db.prepare(`
      INSERT INTO oauth_issuer_keys (singleton, kid, public_jwk_json, sealed_key, created_at)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        kid = excluded.kid,
        public_jwk_json = excluded.public_jwk_json,
        sealed_key = excluded.sealed_key
    `);

    this.insertAuthCodeStmt = this.db.prepare(`
      INSERT INTO oauth_authorization_codes (
        code_hash, grant_family_id, transaction_id, owner_did, entry_id, client_id, redirect_uri,
        code_challenge, resource, scope, grant_generation, consumed_at, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `);
    this.selectAuthCodeStmt = this.db.prepare(
      `SELECT * FROM oauth_authorization_codes WHERE code_hash = ?`,
    );
    this.consumeAuthCodeAtomicStmt = this.db.prepare(
      `UPDATE oauth_authorization_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL`,
    );
    this.pruneExpiredAuthCodesStmt = this.db.prepare(
      `DELETE FROM oauth_authorization_codes WHERE expires_at <= ?`,
    );

    this.insertRefreshTokenStmt = this.db.prepare(`
      INSERT INTO oauth_refresh_tokens (
        token_hash, grant_family_id, owner_did, entry_id, client_id, resource, scope,
        grant_generation, consumed_at, revoked_at, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `);
    this.selectRefreshTokenStmt = this.db.prepare(
      `SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?`,
    );
    this.consumeRefreshTokenAtomicStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
    );
    this.revokeFamilyRefreshStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE grant_family_id = ?`,
    );
    this.revokeEntryRefreshStmt = this.db.prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE entry_id = ?`,
    );
    this.pruneExpiredRefreshStmt = this.db.prepare(
      `DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?`,
    );

    this.upsertRevokedFamilyStmt = this.db.prepare(`
      INSERT INTO oauth_revoked_families (grant_family_id, entry_id, revoked_at)
      VALUES (?, ?, ?)
      ON CONFLICT(grant_family_id) DO NOTHING
    `);
    this.selectRevokedFamilyStmt = this.db.prepare(
      `SELECT 1 AS revoked FROM oauth_revoked_families WHERE grant_family_id = ?`,
    );

    this.upsertRevokedJtiStmt = this.db.prepare(`
      INSERT INTO oauth_revoked_jti (jti, expires_at, revoked_at)
      VALUES (?, ?, ?)
      ON CONFLICT(jti) DO NOTHING
    `);
    this.selectRevokedJtiStmt = this.db.prepare(
      `SELECT 1 AS revoked FROM oauth_revoked_jti WHERE jti = ?`,
    );
    this.pruneRevokedJtiStmt = this.db.prepare(
      `DELETE FROM oauth_revoked_jti WHERE expires_at <= ?`,
    );
  }

  /** Derives a domain-separated durable HMAC secret keyed by the issuer master key. */
  deriveSecret(purpose: string): string {
    return createHmac('sha256', this.masterKeyBytes).update(purpose).digest('hex');
  }

  onConnectorRevoked(listener: (ownerDid: string, entryId: string) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private notifyConnectorRevoked(ownerDid: string, entryId: string): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(ownerDid, entryId);
      } catch {
        // Listener errors must never abort token revocation state transitions.
      }
    }
  }

  private runImmediate<T>(fn: () => T): T {
    if (this.inSyncTx) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inSyncTx = true;
    try {
      const result = fn();
      if (this.dbPath) secureSqliteFiles(this.dbPath);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore if already rolled back
      }
      throw err;
    } finally {
      this.inSyncTx = false;
    }
  }

  /**
   * Resolves the effective OAuth issuer URL. When `issuerUrl` was explicitly configured in
   * `OAuthIssuerOptions`, it is strictly pinned and never overridden by request headers.
   */
  resolvePublicBaseUrl(requestCandidate?: { protocol?: string; host?: string }): string {
    if (this.hasPinnedIssuerUrl || !requestCandidate?.host) {
      return this.issuerUrl;
    }
    const rawHost = requestCandidate.host.trim();
    if (!SAFE_HOST_HEADER_RE.test(rawHost)) {
      return this.issuerUrl;
    }
    const proto = requestCandidate.protocol === 'https' ? 'https' : 'http';
    try {
      const parsed = new URL(`${proto}://${rawHost}`);
      return parsed.origin;
    } catch {
      return this.issuerUrl;
    }
  }

  async getIssuerKeys(): Promise<{
    kid: string;
    privateKey: CryptoKey;
    publicKey: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }> {
    if (!this.keyPairPromise) {
      this.keyPairPromise = this.loadOrCreatePersistentIssuerKeys();
    }
    return this.keyPairPromise;
  }

  private async loadOrCreatePersistentIssuerKeys(): Promise<{
    kid: string;
    privateKey: CryptoKey;
    publicKey: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }> {
    const existingRow = this.selectIssuerKeyStmt.get() as
      | { kid: string; public_jwk_json: string; sealed_key: Uint8Array }
      | undefined;

    if (existingRow && this.sealer.unsealIssuerKey) {
      const unsealed = this.sealer.unsealIssuerKey(existingRow.sealed_key);
      const privateKey = await crypto.subtle.importKey(
        'jwk',
        unsealed.privateKeyJwk,
        { name: 'Ed25519' },
        false,
        ['sign'],
      );
      const publicKey = await crypto.subtle.importKey(
        'jwk',
        unsealed.publicKeyJwk,
        { name: 'Ed25519' },
        true,
        ['verify'],
      );
      return {
        kid: unsealed.kid,
        privateKey,
        publicKey,
        publicKeyJwk: unsealed.publicKeyJwk,
      };
    }

    const generated = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const exportedPriv = await crypto.subtle.exportKey('jwk', generated.privateKey);
    const exportedPub = await crypto.subtle.exportKey('jwk', generated.publicKey);
    if (!exportedPub.x) {
      throw new Error('Ed25519 JWK export missing public coordinate.');
    }
    const publicKeyJwk = {
      kty: 'OKP' as const,
      crv: 'Ed25519' as const,
      x: exportedPub.x,
    };
    const kid = computeEd25519JwkThumbprint(publicKeyJwk.x);
    const createdAt = new Date(this.now()).toISOString();

    if (this.sealer.sealIssuerKey) {
      const sealed = this.sealer.sealIssuerKey({
        kid,
        privateKeyJwk: exportedPriv,
        publicKeyJwk,
        createdAt,
      });
      this.runImmediate(() => {
        this.upsertIssuerKeyStmt.run(kid, JSON.stringify(publicKeyJwk), sealed, createdAt);
      });
    }

    // Re-import private key as non-extractable in RAM
    const nonExtractablePrivate = await crypto.subtle.importKey(
      'jwk',
      exportedPriv,
      { name: 'Ed25519' },
      false,
      ['sign'],
    );
    return {
      kid,
      privateKey: nonExtractablePrivate,
      publicKey: generated.publicKey,
      publicKeyJwk,
    };
  }

  async getJwks(): Promise<{ keys: OAuthPublicJwk[] }> {
    const { kid, publicKeyJwk } = await this.getIssuerKeys();
    return {
      keys: [
        {
          kty: 'OKP',
          crv: 'Ed25519',
          alg: 'EdDSA',
          use: 'sig',
          kid,
          x: publicKeyJwk.x,
        },
      ],
    };
  }

  getProtectedResourceMetadata(baseUrl?: string) {
    const effective = this.hasPinnedIssuerUrl
      ? this.issuerUrl
      : (baseUrl || this.issuerUrl).replace(/\/+$/, '');
    return {
      resource: `${effective}/mcp`,
      authorization_servers: [effective],
      bearer_methods_supported: ['header'],
      scopes_supported: [...OAUTH_ADVERTISED_SCOPES],
    };
  }

  getOpenIdConfiguration(baseUrl?: string) {
    const clean = this.hasPinnedIssuerUrl
      ? this.issuerUrl
      : (baseUrl || this.issuerUrl).replace(/\/+$/, '');
    return {
      issuer: clean,
      authorization_endpoint: `${clean}/oauth/authorize`,
      token_endpoint: `${clean}/oauth/token`,
      jwks_uri: `${clean}/oauth/jwks`,
      registration_endpoint: `${clean}/oauth/register`,
      revocation_endpoint: `${clean}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...OAUTH_ADVERTISED_SCOPES],
      client_id_metadata_document_supported: true,
      // Every authorization response carries `iss` (RFC 9207), so clients can tell issuers apart.
      authorization_response_iss_parameter_supported: true,
    };
  }

  getAuthorizationServerMetadata(baseUrl?: string) {
    return this.getOpenIdConfiguration(baseUrl);
  }

  private issueAuthCodeRecord(input: {
    transactionId: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    requestedScopes: string[];
  }): string {
    const code = `ebc_${randomBytes(24).toString('base64url')}`;
    const grantFamilyId = `gf-${randomUUID()}`;
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 5 * 60_000).toISOString();

    this.runImmediate(() => {
      this.pruneExpiredAuthCodesStmt.run(new Date(nowMs - 60_000).toISOString());
      this.insertAuthCodeStmt.run(
        hashToken(code),
        grantFamilyId,
        input.transactionId,
        input.ownerDid,
        input.connectorEntry.entryId,
        input.connectorEntry.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.resource,
        input.requestedScopes.join(' '),
        input.connectorEntry.grantGeneration,
        expiresAt,
        createdAt,
      );
    });
    return code;
  }

  /**
   * Issues an OAuth 2.1 authorization code directly from a verified pre-signed
   * `/mcp/c/:connectorToken` URL so that if a user selects "Sign in now" in Claude
   * on a pre-signed connector URL, the OAuth handshake completes in 0 clicks.
   */
  async issuePreSignedConnectorAuthCode(input: {
    connectorToken: string;
    expectedBaseResource: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    requestedScopes: string[];
  }): Promise<{
    code: string;
    redirectUri: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
  }> {
    const { claims, connectorEntry } = await this.verifyAccessToken(
      input.connectorToken,
      input.expectedBaseResource,
    );
    const tokenScopes = new Set(String(claims.scope || '').split(/\s+/).filter(Boolean));
    const entryScopes = connectorEntry.grantedScopes ? new Set(connectorEntry.grantedScopes) : undefined;
    const grantedDataScopes = input.requestedScopes.filter(
      scope => scope !== 'offline_access' && tokenScopes.has(scope) && (!entryScopes || entryScopes.has(scope)),
    );
    if (!grantedDataScopes.length) {
      throw new OAuthEnrollmentError(
        'Requested scopes exceed this connector token’s granted scopes.',
        403,
        'invalid_scope',
      );
    }
    const allowOffline =
      input.requestedScopes.includes('offline_access') &&
      (!entryScopes || entryScopes.has('offline_access'));
    const effectiveScopes = allowOffline
      ? [...grantedDataScopes, 'offline_access']
      : grantedDataScopes;
    const code = `ebc_${randomBytes(24).toString('base64url')}`;
    const grantFamilyId = `gf-${randomUUID()}`;
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 5 * 60_000).toISOString();

    this.runImmediate(() => {
      this.pruneExpiredAuthCodesStmt.run(new Date(nowMs - 60_000).toISOString());
      this.insertAuthCodeStmt.run(
        hashToken(code),
        grantFamilyId,
        `presigned-${connectorEntry.entryId}`,
        connectorEntry.ownerDid,
        connectorEntry.entryId,
        input.clientId,
        input.redirectUri,
        input.codeChallenge,
        input.resource,
        effectiveScopes.join(' '),
        connectorEntry.grantGeneration,
        expiresAt,
        createdAt,
      );
    });

    return {
      code,
      redirectUri: input.redirectUri,
      ownerDid: connectorEntry.ownerDid,
      connectorEntry,
    };
  }

  async approveEnrollmentAndIssueCode(input: {
    transactionId: string;
    pin: string;
    ownerDid: string;
    allowedProtocols?: string[];
    allowedMemoryScopes?: ConnectorMemoryScope[];
    approvedScopes?: string[];
    delegatedGrant?: Record<string, unknown>;
  }): Promise<{
    code: string;
    redirectUri: string;
    state?: string;
    connectorEntry: ConnectorRegistrationEntry;
  }> {
    const existingTx = this.connectController.getTransaction(input.transactionId);
    const effectiveScopes = resolveOwnerApprovedOAuthScopes({
      requestedScopes: existingTx?.requestedScopes ?? MINIMAL_INITIAL_OAUTH_SCOPES,
      ownerSelectedScopes: input.approvedScopes,
    });
    const { transaction, connectorEntry } =
      await this.connectController.approveEnrollmentTransaction({
        ...input,
        grantedScopes: effectiveScopes,
      });
    const code = this.issueAuthCodeRecord({
      transactionId: transaction.transactionId,
      ownerDid: input.ownerDid,
      connectorEntry,
      redirectUri: transaction.redirectUri,
      codeChallenge: transaction.codeChallenge,
      resource: transaction.resource,
      requestedScopes: effectiveScopes,
    });

    return {
      code,
      redirectUri: transaction.redirectUri,
      ...(transaction.state ? { state: transaction.state } : {}),
      connectorEntry,
    };
  }

  /**
   * Completes a verified `@enbox/connect` `delegate-read` transaction (`verifyAndClaim` +
   * `completeClaimedTransaction`), seals the delegated DWN session with `WorkloadSealer`,
   * and issues a single-use OAuth 2.1 authorization code.
   */
  /**
   * Step 1 of split wallet verification: cryptographically verifies the wallet callback once,
   * transitions the transaction to `wallet_verified_pending_consent`, and checks whether this
   * connection is an upgrade of an existing active connector — without mutating grants or
   * issuing an authorization code.
   */
  async verifyWalletConnectCallback(input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  }): Promise<{
    ownerDid: string;
    session: VerifiedWalletSession;
    binding: CanonicalOAuthBinding;
    client: RegisteredOAuthClient;
    isUpgrade: boolean;
    existingConnector?: ConnectorRegistrationEntry;
    ownerConsent?: WalletOwnerConsentSelection;
    alreadyVerified: boolean;
  }> {
    const verified = await this.walletTransactions.verifyWalletCallbackOnce({
      transactionId: input.walletTransactionId,
      expectedOAuthBinding: input.expectedOAuthBinding,
    });
    const binding = verified.oauthBinding;
    if (!binding) {
      throw new OAuthEnrollmentError(
        'Wallet transaction does not carry an OAuth authorization binding.',
        400,
        'invalid_request',
      );
    }
    const client = this.connectController.getClient(binding.clientId);
    if (!client) {
      throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
    }
    const existingConnector = this.connectController.getConnectorByClient(verified.ownerDid, client.clientId);
    const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
    return {
      ownerDid: verified.ownerDid,
      session: verified.session,
      binding,
      client,
      isUpgrade,
      ...(isUpgrade ? { existingConnector } : {}),
      ...(verified.ownerConsent ? { ownerConsent: verified.ownerConsent } : {}),
      alreadyVerified: verified.alreadyVerified,
    };
  }

  /**
   * Step 2 of split wallet verification: validates requested scopes BEFORE consuming the
   * pending transaction, atomically consumes `wallet_verified_pending_consent -> completed`,
   * updates the connector grant, and issues a single OAuth 2.1 authorization code.
   */
  async finalizeVerifiedWalletConnectAndIssueCode(input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    confirmToken?: string;
    browserNonce?: string;
    requireConfirmation: boolean;
    allowedMemoryScopes?: ConnectorMemoryScope[];
    approvedScopes?: string[];
    explicitMemoryScopes?: boolean;
  }): Promise<{
    code: string;
    redirectUri: string;
    state?: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
    session: VerifiedWalletSession;
  }> {
    // Pre-validate explicit scope & memory-kind selections BEFORE consuming the single-use
    // transaction so an invalid form submission leaves the transaction retryable and prior grants intact.
    if (input.approvedScopes !== undefined) {
      const preValidatedScopes = resolveOwnerApprovedOAuthScopes({
        requestedScopes: input.approvedScopes,
        ownerSelectedScopes: input.approvedScopes,
      });
      if (input.explicitMemoryScopes === true) {
        validateOwnerMemoryScopes(preValidatedScopes, input.allowedMemoryScopes ?? [], true);
      }
    }

    const completed = this.walletTransactions.consumeVerifiedTransaction({
      transactionId: input.walletTransactionId,
      expectedOAuthBinding: input.expectedOAuthBinding,
      confirmToken: input.confirmToken,
      browserNonce: input.browserNonce,
      requireConfirmation: input.requireConfirmation,
    });

    const binding = completed.oauthBinding;
    if (!binding) {
      throw new OAuthEnrollmentError(
        'Wallet transaction does not carry an OAuth authorization binding.',
        400,
        'invalid_request',
      );
    }
    const client = this.connectController.getClient(binding.clientId);
    if (!client) {
      throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
    }

    const session = completed.session;
    const nowIso = new Date(this.now()).toISOString();
    const delegatedSession: SealedDelegatedSessionPayload = {
      ownerDid: session.ownerDid,
      providerDid: session.providerDid,
      delegatePortableDid: session.delegatePortableDid,
      delegateGrants: session.delegateGrants,
      sessionRevocations: session.sessionRevocations,
      dwnEndpoints: session.dwnEndpoints,
      scopeProtocols: session.scopeProtocols,
      createdAt: nowIso,
    };

    const allowedProtocols =
      session.scopeProtocols.length > 0 ? session.scopeProtocols : [ASSISTANT_PROTOCOL_URI];

    const ownerSelectedScopes =
      input.approvedScopes ?? completed.ownerConsent?.approvedScopes ?? completed.connectorMeta?.approvedScopes;
    const existingConnector = this.connectController.getConnectorByClient(session.ownerDid, client.clientId);
    const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
    const mergedRequestedScopes = isUpgrade && existingConnector?.grantedScopes?.length
      ? Array.from(new Set([...existingConnector.grantedScopes, ...binding.requestedScopes]))
      : binding.requestedScopes;
    const effectiveScopes = resolveOwnerApprovedOAuthScopes({
      requestedScopes: mergedRequestedScopes,
      ownerSelectedScopes,
    });
    const explicitMemoryScopes =
      input.explicitMemoryScopes !== undefined
        ? input.explicitMemoryScopes
        : Boolean(
            completed.ownerConsent?.allowedMemoryScopes?.length ||
            completed.connectorMeta?.allowedMemoryScopes?.length ||
            input.allowedMemoryScopes?.length,
          );
    if (input.explicitMemoryScopes === true && input.approvedScopes === undefined) {
      validateOwnerMemoryScopes(effectiveScopes, input.allowedMemoryScopes ?? [], true);
    }

    const connectorEntry = await this.connectController.upsertConnectorEntry({
      ownerDid: session.ownerDid,
      clientId: client.clientId,
      displayName: client.displayName,
      verifiedOrigin: client.verifiedOrigin,
      mode: 'upgrade',
      explicitMemoryScopes,
      allowedProtocols,
      allowedMemoryScopes:
        input.explicitMemoryScopes === true
          ? (input.allowedMemoryScopes ?? [])
          : (input.allowedMemoryScopes ??
            completed.ownerConsent?.allowedMemoryScopes ??
            completed.connectorMeta?.allowedMemoryScopes ??
            [...DEFAULT_CONNECTOR_MEMORY_SCOPES]),
      grantedScopes: effectiveScopes,
      delegatedGrant: {
        protocol: ASSISTANT_PROTOCOL_URI,
        scope: 'wallet-connect-delegated',
      },
      providerDid: session.providerDid,
      delegatePortableDid: session.delegatePortableDid,
      delegateGrants: session.delegateGrants,
      sessionRevocations: session.sessionRevocations,
      dwnEndpoints: session.dwnEndpoints,
      scopeProtocols: session.scopeProtocols,
      delegatedSession,
    });

    const code = this.issueAuthCodeRecord({
      transactionId: input.walletTransactionId,
      ownerDid: session.ownerDid,
      connectorEntry,
      redirectUri: binding.redirectUri,
      codeChallenge: binding.codeChallenge,
      resource: binding.resource,
      requestedScopes: effectiveScopes,
    });

    return {
      code,
      redirectUri: binding.redirectUri,
      ...(binding.state ? { state: binding.state } : {}),
      ownerDid: session.ownerDid,
      connectorEntry,
      session,
    };
  }

  /**
   * Completes a verified `@enbox/connect` `delegate-read` transaction in one step for
   * programmatic/non-interactive callers, seals the delegated DWN session with `WorkloadSealer`,
   * and issues a single-use OAuth 2.1 authorization code.
   */
  async verifyWalletConnectAndIssueCode(input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    allowedMemoryScopes?: ConnectorMemoryScope[];
    approvedScopes?: string[];
  }): Promise<{
    code: string;
    redirectUri: string;
    state?: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
    session: VerifiedWalletSession;
  }> {
    await this.verifyWalletConnectCallback({
      walletTransactionId: input.walletTransactionId,
      expectedOAuthBinding: input.expectedOAuthBinding,
    });
    return this.finalizeVerifiedWalletConnectAndIssueCode({
      walletTransactionId: input.walletTransactionId,
      expectedOAuthBinding: input.expectedOAuthBinding,
      requireConfirmation: false,
      allowedMemoryScopes: input.allowedMemoryScopes,
      approvedScopes: input.approvedScopes,
    });
  }

  /**
   * Approves an enrollment transaction via a verified `@enbox/connect` `claimToken`
   * bound to `walletTransactionId`.
   */
  async approveEnrollmentWithClaimToken(input: {
    enrollmentTransactionId: string;
    walletTransactionId: string;
    claimToken: string;
    allowedProtocols?: string[];
    allowedMemoryScopes?: ConnectorMemoryScope[];
    approvedScopes?: string[];
  }): Promise<{
    code: string;
    redirectUri: string;
    state?: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
  }> {
    const enrollmentTx = this.connectController.getTransaction(input.enrollmentTransactionId);
    if (!enrollmentTx) {
      throw new OAuthEnrollmentError('Enrollment transaction not found.', 404, 'invalid_transaction');
    }
    const completed = this.walletTransactions.completeClaimedTransaction({
      transactionId: input.walletTransactionId,
      claimToken: input.claimToken,
    });
    if (completed.oauthBinding && completed.oauthBinding.clientId !== enrollmentTx.clientId) {
      throw new OAuthEnrollmentError(
        'Wallet transaction client_id does not match enrollment transaction.',
        400,
        'binding_mismatch',
      );
    }
    const session = completed.session;
    const nowIso = new Date(this.now()).toISOString();
    const delegatedSession: SealedDelegatedSessionPayload = {
      ownerDid: session.ownerDid,
      providerDid: session.providerDid,
      delegatePortableDid: session.delegatePortableDid,
      delegateGrants: session.delegateGrants,
      sessionRevocations: session.sessionRevocations,
      dwnEndpoints: session.dwnEndpoints,
      scopeProtocols: session.scopeProtocols,
      createdAt: nowIso,
    };

    const allowedCandidate = (
      input.allowedProtocols ??
      (session.scopeProtocols.length > 0 ? session.scopeProtocols : [ASSISTANT_PROTOCOL_URI])
    ).filter(uri => !isReservedModule(uri) || uri === ASSISTANT_PROTOCOL_URI || uri === DATA_PROTOCOL_URI);
    const boundedProtocols =
      input.allowedProtocols && session.scopeProtocols.length > 0
        ? allowedCandidate.filter(uri => session.scopeProtocols.includes(uri))
        : allowedCandidate;

    const ownerSelectedScopes =
      input.approvedScopes ?? completed.ownerConsent?.approvedScopes ?? completed.connectorMeta?.approvedScopes;
    const effectiveScopes = resolveOwnerApprovedOAuthScopes({
      requestedScopes: enrollmentTx.requestedScopes,
      ownerSelectedScopes,
    });

    const { transaction, connectorEntry } =
      await this.connectController.approveEnrollmentWithVerifiedWalletClaim({
        transactionId: input.enrollmentTransactionId,
        ownerDid: session.ownerDid,
        allowedProtocols: boundedProtocols,
        allowedMemoryScopes:
          completed.ownerConsent?.allowedMemoryScopes ?? input.allowedMemoryScopes,
        grantedScopes: effectiveScopes,
        providerDid: session.providerDid,
        delegatePortableDid: session.delegatePortableDid,
        delegateGrants: session.delegateGrants,
        sessionRevocations: session.sessionRevocations,
        dwnEndpoints: session.dwnEndpoints,
        scopeProtocols: session.scopeProtocols,
        delegatedSession,
      });

    const code = this.issueAuthCodeRecord({
      transactionId: transaction.transactionId,
      ownerDid: session.ownerDid,
      connectorEntry,
      redirectUri: transaction.redirectUri,
      codeChallenge: transaction.codeChallenge,
      resource: transaction.resource,
      requestedScopes: effectiveScopes,
    });

    return {
      code,
      redirectUri: transaction.redirectUri,
      ...(transaction.state ? { state: transaction.state } : {}),
      ownerDid: session.ownerDid,
      connectorEntry,
    };
  }

  private async signAccessToken(claims: OAuthAccessTokenClaims): Promise<string> {
    const { kid, privateKey } = await this.getIssuerKeys();
    const header = toBase64Url(
      Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt', kid })),
    );
    const payload = toBase64Url(Buffer.from(JSON.stringify(claims)));
    const signingInput = Buffer.from(`${header}.${payload}`, 'ascii');
    const sig = new Uint8Array(
      await crypto.subtle.sign('Ed25519', privateKey, signingInput as BufferSource),
    );
    return `${header}.${payload}.${toBase64Url(sig)}`;
  }

  private isGrantFamilyRevoked(grantFamilyId: string): boolean {
    if (!grantFamilyId) return false;
    return Boolean(this.selectRevokedFamilyStmt.get(grantFamilyId));
  }

  private revokeGrantFamilyInTx(grantFamilyId: string, entryId: string, nowIso: string): void {
    if (grantFamilyId) {
      this.upsertRevokedFamilyStmt.run(grantFamilyId, entryId, nowIso);
      this.revokeFamilyRefreshStmt.run(nowIso, grantFamilyId);
    }
  }

  async mintConnectorAccessToken(input: {
    entry: ConnectorRegistrationEntry;
    resource: string;
    scope?: string;
    ttlSeconds?: number;
  }): Promise<{
    accessToken: string;
    expiresIn: number;
    expiresAt: string;
    scope: string;
    resource: string;
  }> {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const expiresIn = Math.max(60, Math.min(input.ttlSeconds ?? 90 * 86_400, 365 * 86_400));
    const entryScopes = input.entry.grantedScopes?.length ? input.entry.grantedScopes : undefined;
    const scope = input.scope
      ? input.scope
      : entryScopes
        ? entryScopes.join(' ')
        : DEFAULT_OAUTH_SCOPES.join(' ');
    const claims: OAuthAccessTokenClaims = {
      iss: this.issuerUrl,
      sub: input.entry.ownerDid,
      aud: input.resource,
      client_id: input.entry.clientId,
      entry_id: input.entry.entryId,
      spiffe_id: input.entry.spiffeId,
      grant_generation: input.entry.grantGeneration,
      grant_family_id: `gf-direct-${input.entry.entryId}-g${input.entry.grantGeneration}`,
      scope,
      iat: nowSec,
      exp: nowSec + expiresIn,
      jti: `at-${randomUUID()}`,
    };
    const accessToken = await this.signAccessToken(claims);
    return {
      accessToken,
      expiresIn,
      expiresAt: new Date((nowSec + expiresIn) * 1000).toISOString(),
      scope,
      resource: input.resource,
    };
  }

  private async mintTokenPair(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    oauthClientId?: string;
    resource: string;
    scope: string;
    grantFamilyId: string;
  }): Promise<TokenResponse> {
    const nowSec = Math.floor(this.now() / 1000);
    const configuredTtl = this.accessTokenTtlSeconds ?? (input.entry.defaultTtlSeconds > 0 ? input.entry.defaultTtlSeconds : 3600);
    const expiresIn = Math.max(60, Math.min(configuredTtl, 86_400));
    const effectiveClientId = input.oauthClientId || input.entry.clientId;
    const claims: OAuthAccessTokenClaims = {
      iss: this.issuerUrl,
      sub: input.ownerDid,
      aud: input.resource,
      client_id: effectiveClientId,
      entry_id: input.entry.entryId,
      spiffe_id: input.entry.spiffeId,
      grant_generation: input.entry.grantGeneration,
      grant_family_id: input.grantFamilyId,
      scope: input.scope,
      iat: nowSec,
      exp: nowSec + expiresIn,
      jti: `at-${randomUUID()}`,
    };
    const accessToken = await this.signAccessToken(claims);
    const refreshToken = `ebr_${randomBytes(32).toString('base64url')}`;
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const refreshExpiresAt = new Date(nowMs + 90 * 86_400_000).toISOString();

    this.runImmediate(() => {
      this.pruneExpiredRefreshStmt.run(new Date(nowMs - 86_400_000).toISOString());
      const alreadyRevoked = this.isGrantFamilyRevoked(input.grantFamilyId) ? createdAt : null;
      this.insertRefreshTokenStmt.run(
        hashToken(refreshToken),
        input.grantFamilyId,
        input.ownerDid,
        input.entry.entryId,
        effectiveClientId,
        input.resource,
        input.scope,
        input.entry.grantGeneration,
        alreadyRevoked,
        refreshExpiresAt,
        createdAt,
      );
    });

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope: input.scope,
      resource: input.resource,
    };
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
  }): Promise<TokenResponse> {
    const codeHash = hashToken(String(input.code || ''));
    const computedChallenge = computeS256CodeChallenge(String(input.codeVerifier || ''));

    // Atomic synchronous BEGIN IMMEDIATE single-winner consume!
    const consumedOutcome = this.runImmediate(
      ():
        | {
            ok: true;
            ownerDid: string;
            entry: ConnectorRegistrationEntry;
            oauthClientId: string;
            resource: string;
            scope: string;
            grantFamilyId: string;
          }
        | {
            ok: false;
            revokedConnector?: { ownerDid: string; entryId: string };
            error: OAuthEnrollmentError;
          } => {
        const row = this.selectAuthCodeStmt.get(codeHash) as Record<string, unknown> | undefined;
        if (!row) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Invalid authorization code.', 400, 'invalid_grant'),
          };
        }

        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();
        const ownerDid = String(row.owner_did);
        const entryId = String(row.entry_id);
        const grantFamilyId = String(row.grant_family_id || '') || `gf-${randomUUID()}`;

        if (row.consumed_at) {
          // Authorization code replay detected: durably revoke the entire grant family AND connector before throwing!
          this.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
          this.revokeEntryRefreshStmt.run(nowIso, entryId);
          this.connectController.revokeConnectorEntry(ownerDid, entryId);
          return {
            ok: false,
            revokedConnector: { ownerDid, entryId },
            error: new OAuthEnrollmentError(
              'Authorization code has already been used; grant family revoked.',
              400,
              'invalid_grant',
            ),
          };
        }

        if (Date.parse(String(row.expires_at)) <= nowMs) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Authorization code has expired.', 400, 'invalid_grant'),
          };
        }

        const storedClientId = String(row.client_id);
        const clientMatches =
          Boolean(input.clientId) &&
          this.connectController.matchesClientId(storedClientId, input.clientId);
        const redirectMatches =
          Boolean(input.redirectUri) &&
          matchesRegisteredRedirectUri([String(row.redirect_uri)], input.redirectUri);
        const normalizeRes = (r: string) => r.trim().replace(/\/+$/, '');
        const storedResource = normalizeRes(String(row.resource));
        const suppliedResource = normalizeRes(input.resource);
        const resourceMatches =
          !suppliedResource ||
          suppliedResource === storedResource ||
          storedResource.startsWith(`${suppliedResource}/c/`) ||
          suppliedResource.startsWith(`${storedResource}/c/`);

        if (!clientMatches || !redirectMatches || !resourceMatches) {
          return {
            ok: false,
            error: new OAuthEnrollmentError(
              'Authorization code binding mismatch (client_id, redirect_uri, or resource).',
              400,
              'invalid_grant',
            ),
          };
        }

        if (computedChallenge !== String(row.code_challenge)) {
          return {
            ok: false,
            error: new OAuthEnrollmentError(
              'PKCE S256 code_verifier verification failed.',
              400,
              'invalid_grant',
            ),
          };
        }

        const updateRes = this.consumeAuthCodeAtomicStmt.run(nowIso, codeHash);
        if (updateRes.changes !== 1) {
          this.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
          this.revokeEntryRefreshStmt.run(nowIso, entryId);
          this.connectController.revokeConnectorEntry(ownerDid, entryId);
          return {
            ok: false,
            revokedConnector: { ownerDid, entryId },
            error: new OAuthEnrollmentError(
              'Authorization code replay detected; grant family revoked.',
              400,
              'invalid_grant',
            ),
          };
        }

        const entry = this.connectController.getConnectorById(entryId);
        if (
          !entry ||
          entry.revokedAt ||
          entry.grantGeneration !== Number(row.grant_generation) ||
          !this.sealer.hasDelegate(ownerDid, entryId, entry.grantGeneration)
        ) {
          return {
            ok: false,
            error: new OAuthEnrollmentError(
              'Connector registration is no longer active.',
              400,
              'invalid_grant',
            ),
          };
        }

        const rowScopes = String(row.scope || '').split(/\s+/).filter(Boolean);
        const entryAllowed = entry.grantedScopes ? new Set(entry.grantedScopes) : undefined;
        const effectiveRefreshScopes = entryAllowed
          ? rowScopes.filter(s => entryAllowed.has(s))
          : rowScopes;
        if (effectiveRefreshScopes.filter(s => s !== 'offline_access').length === 0) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Connector scopes are no longer granted.', 401, 'invalid_grant'),
          };
        }

        return {
          ok: true,
          ownerDid,
          entry,
          oauthClientId: storedClientId,
          resource: String(row.resource),
          scope: effectiveRefreshScopes.join(' '),
          grantFamilyId,
        };
      },
    );

    if (!consumedOutcome.ok) {
      if (consumedOutcome.revokedConnector) {
        this.notifyConnectorRevoked(
          consumedOutcome.revokedConnector.ownerDid,
          consumedOutcome.revokedConnector.entryId,
        );
      }
      throw consumedOutcome.error;
    }

    return this.mintTokenPair({
      ownerDid: consumedOutcome.ownerDid,
      entry: consumedOutcome.entry,
      oauthClientId: consumedOutcome.oauthClientId,
      resource: consumedOutcome.resource,
      scope: consumedOutcome.scope,
      grantFamilyId: consumedOutcome.grantFamilyId,
    });
  }

  async rotateRefreshToken(input: {
    refreshToken: string;
    clientId: string;
    resource: string;
  }): Promise<TokenResponse> {
    const tokenHash = hashToken(String(input.refreshToken || ''));

    // Atomic synchronous BEGIN IMMEDIATE single-winner consume!
    const rotatedOutcome = this.runImmediate(
      ():
        | {
            ok: true;
            ownerDid: string;
            entry: ConnectorRegistrationEntry;
            oauthClientId: string;
            resource: string;
            scope: string;
            grantFamilyId: string;
          }
        | {
            ok: false;
            revokedConnector?: { ownerDid: string; entryId: string };
            error: OAuthEnrollmentError;
          } => {
        const row = this.selectRefreshTokenStmt.get(tokenHash) as
          | Record<string, unknown>
          | undefined;
        if (!row) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Invalid refresh token.', 401, 'invalid_grant'),
          };
        }

        const grantFamilyId = String(row.grant_family_id);
        const ownerDid = String(row.owner_did);
        const entryId = String(row.entry_id);
        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();

        if (row.consumed_at || row.revoked_at || this.isGrantFamilyRevoked(grantFamilyId)) {
          // Consumed/revoked refresh replay detected: durably revoke entire grant family AND connector delegate!
          this.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
          this.revokeEntryRefreshStmt.run(nowIso, entryId);
          this.connectController.revokeConnectorEntry(ownerDid, entryId);
          return {
            ok: false,
            revokedConnector: { ownerDid, entryId },
            error: new OAuthEnrollmentError(
              'Refresh token replay detected; entire grant family and connector delegation revoked.',
              401,
              'invalid_grant',
            ),
          };
        }

        if (Date.parse(String(row.expires_at)) <= nowMs) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Refresh token has expired.', 401, 'invalid_grant'),
          };
        }

        const storedClientId = String(row.client_id);
        const clientMatches =
          Boolean(input.clientId) &&
          this.connectController.matchesClientId(storedClientId, input.clientId);
        const normalizeRes = (r: string) => r.trim().replace(/\/+$/, '');
        const storedResource = normalizeRes(String(row.resource));
        const suppliedResource = normalizeRes(input.resource);
        const resourceMatches =
          !suppliedResource ||
          suppliedResource === storedResource ||
          storedResource.startsWith(`${suppliedResource}/c/`) ||
          suppliedResource.startsWith(`${storedResource}/c/`);

        if (!clientMatches || !resourceMatches) {
          return {
            ok: false,
            error: new OAuthEnrollmentError(
              'Refresh token client_id or resource binding mismatch.',
              401,
              'invalid_grant',
            ),
          };
        }

        const entry = this.connectController.getConnectorById(entryId);
        if (
          !entry ||
          entry.revokedAt ||
          entry.grantGeneration !== Number(row.grant_generation) ||
          !this.sealer.hasDelegate(ownerDid, entryId, entry.grantGeneration)
        ) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Connector access has been revoked.', 401, 'invalid_grant'),
          };
        }

        const updateRes = this.consumeRefreshTokenAtomicStmt.run(nowIso, tokenHash);
        if (updateRes.changes !== 1) {
          this.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
          this.revokeEntryRefreshStmt.run(nowIso, entryId);
          this.connectController.revokeConnectorEntry(ownerDid, entryId);
          return {
            ok: false,
            revokedConnector: { ownerDid, entryId },
            error: new OAuthEnrollmentError(
              'Refresh token replay detected; entire grant family and connector delegation revoked.',
              401,
              'invalid_grant',
            ),
          };
        }

        const rowScopes = String(row.scope || '').split(/\s+/).filter(Boolean);
        const entryAllowed = entry.grantedScopes ? new Set(entry.grantedScopes) : undefined;
        const effectiveRefreshScopes = entryAllowed
          ? rowScopes.filter(s => entryAllowed.has(s))
          : rowScopes;
        if (effectiveRefreshScopes.filter(s => s !== 'offline_access').length === 0) {
          return {
            ok: false,
            error: new OAuthEnrollmentError('Connector scopes are no longer granted.', 401, 'invalid_grant'),
          };
        }

        return {
          ok: true,
          ownerDid,
          entry,
          oauthClientId: storedClientId,
          resource: String(row.resource),
          scope: effectiveRefreshScopes.join(' '),
          grantFamilyId,
        };
      },
    );

    if (!rotatedOutcome.ok) {
      if (rotatedOutcome.revokedConnector) {
        this.notifyConnectorRevoked(
          rotatedOutcome.revokedConnector.ownerDid,
          rotatedOutcome.revokedConnector.entryId,
        );
      }
      throw rotatedOutcome.error;
    }

    return this.mintTokenPair({
      ownerDid: rotatedOutcome.ownerDid,
      entry: rotatedOutcome.entry,
      oauthClientId: rotatedOutcome.oauthClientId,
      resource: rotatedOutcome.resource,
      scope: rotatedOutcome.scope,
      grantFamilyId: rotatedOutcome.grantFamilyId,
    });
  }

  /**
   * RFC 7009 idempotent token revocation (`POST /oauth/revoke`).
   * Revokes matching access token (`jti`) or refresh token (and its grant family).
   */
  async revokeToken(rawToken: string, _tokenTypeHint?: string): Promise<void> {
    const token = String(rawToken || '').trim();
    if (!token) return;
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const nowIso = new Date(nowMs).toISOString();

    // 1. Check refresh token table
    const refreshHash = hashToken(token);
    this.runImmediate(() => {
      this.pruneRevokedJtiStmt.run(nowSec);
      const refreshRow = this.selectRefreshTokenStmt.get(refreshHash) as
        | Record<string, unknown>
        | undefined;
      if (refreshRow) {
        const grantFamilyId = String(refreshRow.grant_family_id);
        const entryId = String(refreshRow.entry_id);
        this.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
      }
    });

    // 2. Check signed JWT access token
    const parts = token.split('.');
    if (parts.length === 3) {
      try {
        const [headerB64, payloadB64, sigB64] = parts;
        const { publicKey } = await this.getIssuerKeys();
        const sigBytes = fromBase64Url(sigB64);
        if (sigBytes.length === 64) {
          const valid = await crypto.subtle.verify(
            'Ed25519',
            publicKey,
            sigBytes as BufferSource,
            Buffer.from(`${headerB64}.${payloadB64}`, 'ascii') as BufferSource,
          );
          if (valid) {
            const claims = JSON.parse(
              fromBase64Url(payloadB64).toString('utf8'),
            ) as Partial<OAuthAccessTokenClaims>;
            if (typeof claims.jti === 'string' && claims.jti) {
              const exp = typeof claims.exp === 'number' ? claims.exp : nowSec + 3600;
              this.runImmediate(() => {
                this.upsertRevokedJtiStmt.run(claims.jti!, exp, nowIso);
              });
            }
          }
        }
      } catch {
        // RFC 7009: invalid tokens do not cause an error response
      }
    }
  }

  async verifyAccessToken(
    accessToken: string,
    expectedResource?: string,
  ): Promise<{ claims: OAuthAccessTokenClaims; connectorEntry: ConnectorRegistrationEntry }> {
    const parts = String(accessToken || '').split('.');
    if (parts.length !== 3) {
      throw new OAuthEnrollmentError('Malformed Bearer access token.', 401, 'invalid_token');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const { publicKey: verifyKey } = await this.getIssuerKeys();
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.length !== 64) {
      throw new OAuthEnrollmentError('Invalid access token signature.', 401, 'invalid_token');
    }
    const validSig = await crypto.subtle.verify(
      'Ed25519',
      verifyKey,
      sigBytes as BufferSource,
      Buffer.from(`${headerB64}.${payloadB64}`, 'ascii') as BufferSource,
    );
    if (!validSig) {
      throw new OAuthEnrollmentError(
        'Access token signature verification failed.',
        401,
        'invalid_token',
      );
    }

    let claims: OAuthAccessTokenClaims;
    try {
      claims = JSON.parse(fromBase64Url(payloadB64).toString('utf8')) as OAuthAccessTokenClaims;
    } catch {
      throw new OAuthEnrollmentError('Malformed access token claims.', 401, 'invalid_token');
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (!claims.exp || claims.exp <= nowSec) {
      throw new OAuthEnrollmentError('Access token has expired.', 401, 'invalid_token');
    }
    if (claims.iss !== this.issuerUrl) {
      throw new OAuthEnrollmentError('Access token issuer mismatch.', 401, 'invalid_token');
    }
    if (expectedResource) {
      const normExpected = expectedResource.trim().replace(/\/+$/, '');
      const normAud = String(claims.aud || '').trim().replace(/\/+$/, '');
      if (
        normAud !== normExpected &&
        !normAud.startsWith(`${normExpected}/c/`) &&
        !normExpected.startsWith(`${normAud}/c/`)
      ) {
        throw new OAuthEnrollmentError(
          'Access token resource audience does not match this endpoint.',
          401,
          'invalid_token',
        );
      }
    }
    if (claims.jti && this.selectRevokedJtiStmt.get(claims.jti)) {
      throw new OAuthEnrollmentError('Access token has been revoked.', 401, 'invalid_token');
    }
    if (claims.grant_family_id && this.isGrantFamilyRevoked(claims.grant_family_id)) {
      throw new OAuthEnrollmentError('Token grant family has been revoked.', 401, 'invalid_token');
    }

    const entry = this.connectController.getConnectorById(claims.entry_id);
    if (
      !entry ||
      entry.revokedAt ||
      entry.grantGeneration !== claims.grant_generation ||
      !this.sealer.hasDelegate(entry.ownerDid, entry.entryId, entry.grantGeneration)
    ) {
      throw new OAuthEnrollmentError(
        'Connector access has been revoked or rotated.',
        401,
        'invalid_token',
      );
    }

    return { claims, connectorEntry: entry };
  }

  revokeConnector(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    const updated = this.runImmediate(() => {
      const revoked = this.connectController.revokeConnectorEntry(ownerDid, entryId);
      if (revoked) {
        const nowIso = new Date(this.now()).toISOString();
        this.revokeEntryRefreshStmt.run(nowIso, entryId);
      }
      return revoked;
    });
    if (updated) {
      this.notifyConnectorRevoked(ownerDid, entryId);
    }
    return updated;
  }

  close(): void {
    this.connectController.close();
    this.walletTransactions.close();
    this.sealer.close();
    if (this.ownsDb) this.db.close();
  }
}
