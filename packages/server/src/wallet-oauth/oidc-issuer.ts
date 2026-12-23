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
      dbPath = options.dbPath ?? options.path ?? ':memory:';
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
      fetchFn: options.fetchFn,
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

    this.storage = new OAuthIssuerStorage({ db: this.db, dbPath, ownsDb });
    this.keys = new OAuthKeyManager({
      storage: this.storage,
      sealer: this.sealer,
      now: this.now,
      issuerKeyPair: options.issuerKeyPair,
    });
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

  notifyConnectorRevoked(ownerDid: string, entryId: string): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(ownerDid, entryId);
      } catch {
        // Listener errors must never abort token revocation state transitions.
      }
    }
  }

  /**
   * Resolves the effective OAuth issuer URL. When `issuerUrl` was explicitly configured in
   * `OAuthIssuerOptions`, it is strictly pinned and never overridden by request headers.
   */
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
      alreadyVerified: verified.alreadyVerified,
    };
  }

  /**
   * Step 2 of split wallet verification: validates scopes BEFORE consuming the pending
   * transaction, atomically completes it, updates the connector grant, and issues an OAuth 2.1 code.
   */
  async finalizeVerifiedWalletConnectAndIssueCode(input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    confirmToken?: string;
    browserNonce?: string;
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
    const preConsent = this.walletTransactions.assertBrowserConsentSession({
      transactionId: input.walletTransactionId,
      browserNonce: input.browserConsentNonce,
      csrfToken: input.browserConsentCsrf,
      required: Boolean(input.requireBrowserConsent),
    });
    if (input.approvedScopes !== undefined) {
      const preBinding = preConsent.oauthBinding ?? input.expectedOAuthBinding;
      const preClient = preBinding ? this.connectController.getClient(preBinding.clientId) : undefined;
      const preExisting =
        preConsent.ownerDid && preClient
          ? this.connectController.getConnectorByClient(preConsent.ownerDid, preClient.clientId)
          : undefined;
      const preIsUpgrade = Boolean(preExisting && !preExisting.revokedAt);
      const preRequested = preBinding
        ? preIsUpgrade && preExisting?.grantedScopes?.length
          ? Array.from(new Set([...preExisting.grantedScopes, ...preBinding.requestedScopes]))
          : preBinding.requestedScopes
        : input.approvedScopes;
      const preValidatedScopes = resolveOwnerApprovedOAuthScopes({
        requestedScopes: preRequested,
        ownerSelectedScopes: input.approvedScopes,
        interactiveConsent: preConsent.verified,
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
      browserConsentNonce: input.browserConsentNonce,
      browserConsentCsrf: input.browserConsentCsrf,
      requireBrowserConsent: input.requireBrowserConsent,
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
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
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

    const existingConnector = this.connectController.getConnectorByClient(session.ownerDid, client.clientId);
    const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
    const mergedRequestedScopes =
      isUpgrade && existingConnector?.grantedScopes?.length
        ? Array.from(new Set([...existingConnector.grantedScopes, ...binding.requestedScopes]))
        : binding.requestedScopes;
    const effectiveScopes = resolveOwnerApprovedOAuthScopes({
      requestedScopes: mergedRequestedScopes,
      ownerSelectedScopes: input.approvedScopes,
      interactiveConsent: completed.interactiveConsentVerified,
    });
    const explicitMemoryScopes = input.explicitMemoryScopes ?? input.allowedMemoryScopes !== undefined;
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
      allowedProtocols: session.scopeProtocols.length > 0 ? session.scopeProtocols : [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes:
        input.explicitMemoryScopes === true
          ? (input.allowedMemoryScopes ?? [])
          : (input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES]),
      grantedScopes: effectiveScopes,
      delegatedGrant: { protocol: BRIAND_PROTOCOL_URI, scope: 'wallet-connect-delegated' },
      providerDid: session.providerDid,
      delegatePortableDid: session.delegatePortableDid,
      delegateGrants: session.delegateGrants,
      sessionRevocations: session.sessionRevocations,
      dwnEndpoints: session.dwnEndpoints,
      scopeProtocols: session.scopeProtocols,
      delegatedSession,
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
        binding.redirectUri,
        binding.codeChallenge,
        binding.resource,
        effectiveScopes.join(' '),
        connectorEntry.grantGeneration,
        new Date(codeNowMs + 5 * 60_000).toISOString(),
        new Date(codeNowMs).toISOString(),
      );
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

  issueAccessToken(input: Parameters<typeof tokenGrants.issueAccessToken>[1]) {
    return tokenGrants.issueAccessToken(this, input);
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
    if (parts.length !== 3) {
      throw new OAuthEnrollmentError('Malformed Bearer access token.', 401, 'invalid_token');
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const sigCheck = await this.keys.verifyJwtSignature(headerB64, payloadB64, sigB64);
    if (sigCheck === 'invalid_encoding') {
      throw new OAuthEnrollmentError('Invalid access token signature.', 401, 'invalid_token');
    }
    if (sigCheck === 'invalid_signature') {
      throw new OAuthEnrollmentError('Access token signature verification failed.', 401, 'invalid_token');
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
    if (expectedResource) {
      const normExpected = normalizeResource(expectedResource);
      const normAud = normalizeResource(String(claims.aud || ''));
      if (normAud !== normExpected) {
        throw new OAuthEnrollmentError(
          'Access token resource audience does not match this endpoint.',
          401,
          'invalid_token',
        );
      }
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

    return { claims, connectorEntry: entry };
  }

  revokeConnector(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    const updated = this.storage.runImmediate(() => {
      const revoked = this.connectController.revokeConnectorEntry(ownerDid, entryId);
      if (revoked) {
        this.storage.revokeEntryRefreshStmt.run(new Date(this.now()).toISOString(), entryId);
      }
      return revoked;
    });
    if (updated) this.notifyConnectorRevoked(ownerDid, entryId);
    return updated;
  }

  close(): void {
    this.connectController.close();
    this.walletTransactions.close();
    this.sealer.close();
    this.storage.close();
  }
}
