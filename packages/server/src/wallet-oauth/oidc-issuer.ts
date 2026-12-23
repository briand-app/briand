import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ConnectorMemoryScope, ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { openSecureSqliteDatabase } from '../sqlite.js';
import {
  DEFAULT_OAUTH_SCOPES,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAUTH_ADVERTISED_SCOPES,
  OAUTH_SUPPORTED_SCOPES,
  resolveOwnerApprovedOAuthScopes,
  WalletConnectController,
} from './connect-controller.js';
import {
  finalizeVerifiedWalletConnectAndIssueCode,
  verifyWalletConnectCallback,
  type ConnectFinalizeDeps,
} from './issuer/connect-finalize.js';
import { OAuthKeyManager } from './issuer/keys.js';
import { OAuthIssuerStorage } from './issuer/storage.js';
import * as tokenGrants from './issuer/token-grants.js';
import * as tokenVerify from './issuer/token-verify.js';
import {
  buildOpenIdConfiguration,
  buildProtectedResourceMetadata,
  computeS256CodeChallenge,
  resolveIssuerPublicBaseUrl,
  type OAuthAccessTokenClaims,
  type OAuthIssuerOptions,
  type OAuthPublicJwk,
  type TokenResponse,
} from './issuer/types.js';
import { WalletTransactionStore, type CanonicalOAuthBinding } from './wallet-transactions.js';
import { HkdfSqliteWorkloadSealer, type WorkloadKeySealer } from './workload-sealer.js';

export {
  computeS256CodeChallenge,
  DEFAULT_OAUTH_SCOPES,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAUTH_ADVERTISED_SCOPES,
  OAUTH_SUPPORTED_SCOPES,
  resolveOwnerApprovedOAuthScopes,
  type OAuthAccessTokenClaims,
  type OAuthIssuerOptions,
  type OAuthPublicJwk,
  type TokenResponse,
};

export class OAuthIssuer {
  readonly db: DatabaseSync;
  readonly sealer: WorkloadKeySealer;
  readonly connectController: WalletConnectController;
  readonly walletTransactions: WalletTransactionStore;
  readonly production: boolean;
  readonly hasPinnedIssuerUrl: boolean;
  readonly issuerUrl: string;
  private readonly now: () => number;
  private readonly accessTokenTtlSeconds?: number;
  private readonly masterKeyBytes: Buffer;
  private readonly storage: OAuthIssuerStorage;
  private readonly keys: OAuthKeyManager;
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

  private notifyConnectorRevoked(ownerDid: string, entryId: string): void {
    for (const listener of this.revocationListeners) {
      try {
        listener(ownerDid, entryId);
      } catch {
        // Listener errors must never abort token revocation state transitions.
      }
    }
  }

  private connectFinalizeDeps(): ConnectFinalizeDeps {
    return {
      storage: this.storage,
      connectController: this.connectController,
      walletTransactions: this.walletTransactions,
      now: this.now,
    };
  }

  private tokenServiceDeps(): tokenGrants.TokenGrantDeps {
    return {
      storage: this.storage,
      keys: this.keys,
      connectController: this.connectController,
      sealer: this.sealer,
      issuerUrl: this.issuerUrl,
      now: this.now,
      accessTokenTtlSeconds: this.accessTokenTtlSeconds,
      notifyConnectorRevoked: (ownerDid, entryId) => this.notifyConnectorRevoked(ownerDid, entryId),
    };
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

  verifyWalletConnectCallback(input: { walletTransactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding }) {
    return verifyWalletConnectCallback(this.connectFinalizeDeps(), input);
  }

  finalizeVerifiedWalletConnectAndIssueCode(input: {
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
  }) {
    return finalizeVerifiedWalletConnectAndIssueCode(this.connectFinalizeDeps(), input);
  }

  issueAccessToken(input: { entry: ConnectorRegistrationEntry; resource: string; scope?: string }) {
    return tokenGrants.issueAccessToken(this.tokenServiceDeps(), input);
  }

  exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
  }) {
    return tokenGrants.exchangeAuthorizationCode(this.tokenServiceDeps(), input);
  }

  rotateRefreshToken(input: { refreshToken: string; clientId: string; resource: string }) {
    return tokenGrants.rotateRefreshToken(this.tokenServiceDeps(), input);
  }

  revokeToken(rawToken: string, tokenTypeHint?: string) {
    return tokenVerify.revokeToken(this.tokenServiceDeps(), rawToken, tokenTypeHint);
  }

  verifyAccessToken(accessToken: string, expectedResource?: string) {
    return tokenVerify.verifyAccessToken(this.tokenServiceDeps(), accessToken, expectedResource);
  }

  revokeConnector(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    return tokenVerify.revokeConnector(this.tokenServiceDeps(), ownerDid, entryId);
  }

  close(): void {
    this.connectController.close();
    this.walletTransactions.close();
    this.sealer.close();
    this.storage.close();
  }
}
