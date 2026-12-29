import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  fromBase64Url,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { openSecureSqliteDatabase } from '../sqlite.js';
import {
  OAUTH_SUPPORTED_SCOPES,
  OAuthEnrollmentError,
  resolveOwnerApprovedOAuthScopes,
  validateOwnerMemoryScopes,
  WalletConnectController,
  type RegisteredOAuthClient,
} from './connect-controller.js';
import { OAuthKeyManager } from './issuer/keys.js';
import { OAuthIssuerStorage } from './issuer/storage.js';
import * as tokenGrants from './issuer/token-grants.js';
import {
  buildOpenIdConfiguration,
  buildProtectedResourceMetadata,
  computeS256CodeChallenge,
  hashToken,
  normalizeResource,
  resolveIssuerPublicBaseUrl,
  type OAuthAccessTokenClaims,
  type OAuthIssuerOptions,
} from './issuer/types.js';
import {
  WalletTransactionStore,
  type CanonicalOAuthBinding,
  type VerifiedWalletSession,
} from './wallet-transactions.js';
import {
  HkdfSqliteWorkloadSealer,
  type SealedDelegatedSessionPayload,
  type WorkloadKeySealer,
} from './workload-sealer.js';

export { computeS256CodeChallenge, OAUTH_SUPPORTED_SCOPES, resolveOwnerApprovedOAuthScopes, type OAuthIssuerOptions };

export class OAuthIssuer {
  readonly db: DatabaseSync;
  readonly sealer: WorkloadKeySealer;
  readonly connectController: WalletConnectController;
  readonly walletTransactions: WalletTransactionStore;
  readonly production: boolean;
  readonly hasPinnedIssuerUrl: boolean;
  readonly issuerUrl: string;
  readonly now: () => number;
  readonly accessTokenTtlSeconds?: number;
  readonly storage: OAuthIssuerStorage;
  readonly keys: OAuthKeyManager;
  private readonly masterKeyBytes: Buffer;
  private readonly revocationListeners = new Set<(ownerDid: string, entryId: string) => void>();

  constructor(options: OAuthIssuerOptions = {}) {
    this.production = Boolean(options.production);
    this.now = options.now ?? Date.now;
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds;
    this.hasPinnedIssuerUrl = Boolean(options.issuerUrl && options.issuerUrl.trim());
    this.issuerUrl = (options.issuerUrl || 'https://enbox.id').replace(/\/+$/, '');

    let dbPath: string | undefined;
    let ownsDb: boolean;
    if (options.db) {
      this.db = options.db;
      ownsDb = false;
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    } else {
      dbPath = options.dbPath ?? ':memory:';
      this.db = openSecureSqliteDatabase(dbPath);
      ownsDb = true;
    }

    const defaultSealer =
      options.sealer ??
      new HkdfSqliteWorkloadSealer({
        db: this.db,
        masterKey: options.masterKey,
        production: this.production,
      });
    this.sealer = defaultSealer;

    this.masterKeyBytes =
      defaultSealer.getMasterKeyBytes?.() ??
      Buffer.from(
        options.masterKey ?? process.env.ENBOX_OAUTH_MASTER_KEY ?? 'enbox-dev-only-oauth-master-key-32-bytes-minimum!!',
        'utf8',
      );

    this.connectController = new WalletConnectController({
      db: this.db,
      sealer: this.sealer,
      now: this.now,
      fetchImpl: options.fetchImpl,
      lookupImpl: options.lookupImpl,
    });

    this.walletTransactions = new WalletTransactionStore({
      db: this.db,
      masterKey: this.masterKeyBytes,
      issuerUrl: this.issuerUrl,
      walletConnectUrl: options.walletConnectUrl,
      production: this.production,
      defaultDwnEndpoints: options.defaultDwnEndpoints,
      didResolver: options.didResolver,
      didDhtNetwork: options.didDhtNetwork,
      now: this.now,
    });

    this.db.exec('CREATE TABLE IF NOT EXISTS paused_oauth_clients(client_id TEXT PRIMARY KEY)');
    this.storage = new OAuthIssuerStorage({ db: this.db, dbPath, ownsDb });
    this.keys = new OAuthKeyManager({
      storage: this.storage,
      sealer: this.sealer,
      now: this.now,
      issuerKeyPair: options.issuerKeyPair,
    });
  }

  deriveSecret(purpose: string): string {
    return createHmac('sha256', this.masterKeyBytes).update(purpose).digest('hex');
  }

  onConnectorRevoked(listener: (ownerDid: string, entryId: string) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  notifyConnectorRevoked(ownerDid: string, entryId: string): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(ownerDid, entryId);
      } catch {
        // Listener errors must never abort token revocation state transitions.
      }
    }
  }

  resolvePublicBaseUrl(requestCandidate?: { protocol?: string; host?: string }): string {
    return resolveIssuerPublicBaseUrl(this.issuerUrl, this.hasPinnedIssuerUrl, requestCandidate);
  }

  getIssuerKeys() {
    return this.keys.getIssuerKeys();
  }

  getJwks() {
    return this.keys.getJwks();
  }

  getProtectedResourceMetadata(baseUrl?: string) {
    return buildProtectedResourceMetadata(this.issuerUrl, this.hasPinnedIssuerUrl, baseUrl);
  }

  getOpenIdConfiguration(baseUrl?: string) {
    return buildOpenIdConfiguration(this.issuerUrl, this.hasPinnedIssuerUrl, baseUrl);
  }

  /**
   * Step 1 of split wallet verification: verifies the wallet callback once, transitions to
   * `wallet_verified_pending_consent`, and reports whether this upgrades an existing connector.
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
    alreadyVerified: boolean;
    pendingUpgradeConfirm: boolean;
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
    if (!client) throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
    const existingConnector = this.connectController.getConnectorByClient(verified.ownerDid, client.clientId);
    const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
    return {
      ownerDid: verified.ownerDid,
      session: verified.session,
      binding,
      client,
      isUpgrade,
      ...(isUpgrade ? { existingConnector } : {}),
      alreadyVerified: verified.alreadyVerified,
      pendingUpgradeConfirm: verified.pendingUpgradeConfirm,
    };
  }

  /**
   * Step 2 of split wallet verification: validates scopes once inside the atomic consume
   * transaction, completes the transaction, updates the connector grant, and issues an OAuth code.
   */
  async finalizeVerifiedWalletConnectAndIssueCode(input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    requireConfirmation: boolean;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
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
    const explicitMemoryScopes = input.explicitMemoryScopes ?? input.allowedMemoryScopes !== undefined;
    let resolvedBinding!: CanonicalOAuthBinding;
    let resolvedClient!: RegisteredOAuthClient;
    let effectiveScopes!: string[];

    const completed = this.walletTransactions.consumeVerifiedTransaction({
      transactionId: input.walletTransactionId,
      expectedOAuthBinding: input.expectedOAuthBinding,
      requireConfirmation: input.requireConfirmation,
      browserConsentNonce: input.browserConsentNonce,
      browserConsentCsrf: input.browserConsentCsrf,
      requireBrowserConsent: input.requireBrowserConsent,
      beforeConsume: ({ ownerDid, oauthBinding, interactiveConsentVerified }) => {
        if (!oauthBinding) {
          throw new OAuthEnrollmentError(
            'Wallet transaction does not carry an OAuth authorization binding.',
            400,
            'invalid_request',
          );
        }
        const client = this.connectController.getClient(oauthBinding.clientId);
        if (!client) throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
        const existingConnector = this.connectController.getConnectorByClient(ownerDid, client.clientId);
        const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
        const mergedRequestedScopes =
          isUpgrade && existingConnector?.grantedScopes?.length
            ? Array.from(new Set([...existingConnector.grantedScopes, ...oauthBinding.requestedScopes]))
            : oauthBinding.requestedScopes;
        const approved = resolveOwnerApprovedOAuthScopes({
          requestedScopes: mergedRequestedScopes,
          ownerSelectedScopes: input.approvedScopes,
          interactiveConsent: interactiveConsentVerified,
        });
        if (input.explicitMemoryScopes === true) {
          validateOwnerMemoryScopes(approved, input.allowedMemoryScopes ?? [], true);
        }
        resolvedBinding = oauthBinding;
        resolvedClient = client;
        effectiveScopes = approved;
      },
    });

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

    const connectorEntry = await this.connectController.upsertConnectorEntry({
      ownerDid: session.ownerDid,
      clientId: resolvedClient.clientId,
      displayName: resolvedClient.displayName,
      mode: 'upgrade',
      explicitMemoryScopes,
      allowedProtocols: session.scopeProtocols.length > 0 ? session.scopeProtocols : [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes:
        input.explicitMemoryScopes === true
          ? (input.allowedMemoryScopes ?? [])
          : (input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES]),
      grantedScopes: effectiveScopes,
      session: delegatedSession,
    });

    const code = `ebc_${randomBytes(24).toString('base64url')}`;
    const grantFamilyId = `gf-${randomUUID()}`;
    const codeNowMs = this.now();
    this.storage.runImmediate(() => {
      this.storage.pruneExpiredAuthCodesStmt.run(new Date(codeNowMs - 60_000).toISOString());
      this.storage.insertAuthCodeStmt.run(
        hashToken(code),
        grantFamilyId,
        input.walletTransactionId,
        session.ownerDid,
        connectorEntry.entryId,
        connectorEntry.clientId,
        resolvedBinding.redirectUri,
        resolvedBinding.codeChallenge,
        resolvedBinding.resource,
        effectiveScopes.join(' '),
        connectorEntry.grantGeneration,
        new Date(codeNowMs + 5 * 60_000).toISOString(),
        new Date(codeNowMs).toISOString(),
      );
    });

    return {
      code,
      redirectUri: resolvedBinding.redirectUri,
      ...(resolvedBinding.state ? { state: resolvedBinding.state } : {}),
      ownerDid: session.ownerDid,
      connectorEntry,
      session,
    };
  }

  exchangeAuthorizationCode(input: Parameters<typeof tokenGrants.exchangeAuthorizationCode>[1]) {
    return tokenGrants.exchangeAuthorizationCode(this, input);
  }

  rotateRefreshToken(input: Parameters<typeof tokenGrants.rotateRefreshToken>[1]) {
    return tokenGrants.rotateRefreshToken(this, input);
  }

  /** RFC 7009 idempotent token revocation (`POST /oauth/revoke`). */
  async revokeToken(rawToken: string, _tokenTypeHint?: string): Promise<void> {
    const token = String(rawToken || '').trim();
    if (!token) return;
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const nowIso = new Date(nowMs).toISOString();

    const refreshHash = hashToken(token);
    this.storage.runImmediate(() => {
      this.storage.pruneRevokedJtiStmt.run(nowSec);
      this.storage.pruneStaleRevokedFamilies(nowMs);
      const refreshRow = this.storage.selectRefreshTokenStmt.get(refreshHash) as Record<string, unknown> | undefined;
      if (refreshRow) {
        this.storage.revokeGrantFamilyInTx(String(refreshRow.grant_family_id), String(refreshRow.entry_id), nowIso);
      }
    });

    const parts = token.split('.');
    if (parts.length === 3) {
      try {
        const [headerB64, payloadB64, sigB64] = parts;
        if ((await this.keys.verifyJwtSignature(headerB64, payloadB64, sigB64)) === 'ok') {
          const claims = JSON.parse(
            Buffer.from(fromBase64Url(payloadB64)).toString('utf8'),
          ) as Partial<OAuthAccessTokenClaims>;
          if (typeof claims.jti === 'string' && claims.jti) {
            const exp = typeof claims.exp === 'number' ? claims.exp : nowSec + 3600;
            this.storage.runImmediate(() => {
              this.storage.upsertRevokedJtiStmt.run(claims.jti!, exp, nowIso);
            });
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
    if (parts.length !== 3) throw new OAuthEnrollmentError('Malformed Bearer access token.', 401, 'invalid_token');
    const [headerB64, payloadB64, sigB64] = parts;
    const sigCheck = await this.keys.verifyJwtSignature(headerB64, payloadB64, sigB64);
    if (sigCheck !== 'ok') {
      throw new OAuthEnrollmentError(
        sigCheck === 'invalid_encoding'
          ? 'Invalid access token signature.'
          : 'Access token signature verification failed.',
        401,
        'invalid_token',
      );
    }

    let claims: OAuthAccessTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(fromBase64Url(payloadB64)).toString('utf8')) as OAuthAccessTokenClaims;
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
    if (expectedResource && normalizeResource(String(claims.aud || '')) !== normalizeResource(expectedResource)) {
      throw new OAuthEnrollmentError(
        'Access token resource audience does not match this endpoint.',
        401,
        'invalid_token',
      );
    }
    if (claims.jti && this.storage.selectRevokedJtiStmt.get(claims.jti)) {
      throw new OAuthEnrollmentError('Access token has been revoked.', 401, 'invalid_token');
    }
    if (claims.grant_family_id && this.storage.isGrantFamilyRevoked(claims.grant_family_id)) {
      throw new OAuthEnrollmentError('Token grant family has been revoked.', 401, 'invalid_token');
    }

    const entry = this.connectController.getConnectorById(claims.entry_id);
    if (
      !entry ||
      entry.revokedAt ||
      entry.grantGeneration !== claims.grant_generation ||
      !this.sealer.hasDelegate(entry.ownerDid, entry.entryId, entry.grantGeneration)
    ) {
      throw new OAuthEnrollmentError('Connector access has been revoked or rotated.', 401, 'invalid_token');
    }

    if (this.db.prepare('SELECT 1 FROM paused_oauth_clients WHERE client_id=?').get(entry.clientId)) {
      throw new OAuthEnrollmentError('This integration is paused.', 403, 'access_denied');
    }
    return { claims, connectorEntry: entry };
  }

  connectorOwners(): string[] {
    return this.db
      .prepare('SELECT DISTINCT owner_did FROM connector_entries')
      .all()
      .map(r => String(r.owner_did));
  }

  // Only blocks subsequent MCP requests. Owner grants and wallet transactions are untouched.
  setClientPaused(id: string, paused: boolean) {
    if (!this.db.prepare('SELECT 1 FROM connector_entries WHERE client_id=?').get(id)) return false;
    if (paused) this.db.prepare('INSERT OR IGNORE INTO paused_oauth_clients(client_id) VALUES(?)').run(id);
    else this.db.prepare('DELETE FROM paused_oauth_clients WHERE client_id=?').run(id);
    return true;
  }

  /** Metadata-only view of standard gateway registrations. Never return wallet transaction payloads. */
  connectorSummary(owner?: string) {
    const clients = this.db
      .prepare(`SELECT e.client_id AS id, COALESCE(c.display_name, json_extract(e.entry_json,'$.displayName'), 'MCP client') AS name,
      p.client_id IS NOT NULL AS paused, COUNT(*) AS total,
      SUM(json_extract(e.entry_json,'$.revokedAt') IS NULL) AS active, MAX(e.updated_at) AS updatedAt
      FROM connector_entries e LEFT JOIN oauth_clients c ON c.client_id=e.client_id
      LEFT JOIN paused_oauth_clients p ON p.client_id=e.client_id GROUP BY e.client_id ORDER BY active DESC`)
      .all() as Array<{ id: string; paused: number; name: string; total: number; active: number; updatedAt: string }>;
    const transactions = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM wallet_transactions GROUP BY status')
      .all() as Array<{ status: string; count: number }>;
    const paused = new Set(clients.filter(client => client.paused).map(client => client.id));
    const entries = owner
      ? this.connectController.listConnectorsForOwner(owner).map(e => ({
          id: e.entryId,
          paused: paused.has(e.clientId),
          name: e.displayName,
          origin: e.verifiedOrigin ?? null,
          generation: e.grantGeneration,
          updatedAt: e.updatedAt,
          revokedAt: e.revokedAt ?? null,
        }))
      : [];
    return { clients, transactions, entries };
  }

  revokeConnector(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    const updated = this.storage.runImmediate(() => {
      const revoked = this.connectController.revokeConnectorEntry(ownerDid, entryId);
      if (revoked) this.storage.revokeEntryRefreshStmt.run(new Date(this.now()).toISOString(), entryId);
      return revoked;
    });
    if (updated) this.notifyConnectorRevoked(ownerDid, entryId);
    return updated;
  }

  close(): void {
    this.walletTransactions.close();
    this.sealer.close();
    this.storage.close();
  }
}
