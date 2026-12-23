import type { DatabaseSync } from 'node:sqlite';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import { createDidDhtMethod, DidDht, DidJwk, UniversalResolver } from '@enbox/dids';
import { DEFAULT_DWN_ENDPOINTS } from '../dwn-endpoints.js';
import { openSecureSqliteDatabase, secureSqliteFiles } from '../sqlite.js';
import * as channels from './transactions/channels.js';
import { WalletTransactionDb } from './transactions/db.js';
import * as init from './transactions/init.js';
import {
  toHttpsAudience,
  type CanonicalOAuthBinding,
  type WalletOwnerConsentSelection,
  type WalletTransactionStoreOptions,
} from './transactions/types.js';
import * as verification from './transactions/verification.js';

export { openSecureSqliteDatabase, secureSqliteFiles };
export {
  canonicalJson,
  WalletConnectError,
  type CanonicalOAuthBinding,
  type ConnectorEnrollmentMeta,
  type VerifiedWalletSession,
  type WalletConnectMode,
  type WalletOwnerConsentSelection,
  type WalletTransactionStatus,
  type WalletTransactionStoreOptions,
} from './transactions/types.js';
export { buildReadOnlyConnectPermissionRequests, buildReadOnlyPermissionRequest } from './transactions/grants.js';

export class WalletTransactionStore {
  readonly db: DatabaseSync;
  readonly issuerUrl: string;
  readonly authAudience: string;
  readonly walletConnectUrl: string;
  readonly walletOrigin: string;
  private readonly txDb: WalletTransactionDb;
  private readonly appName: string;
  private readonly production: boolean;
  private readonly defaultDwnEndpoints: string[];
  private readonly didResolver: ConnectAuthenticationResolver;

  constructor(options: WalletTransactionStoreOptions) {
    this.production = Boolean(options.production);
    this.issuerUrl = options.issuerUrl.replace(/\/+$/, '');
    this.authAudience = toHttpsAudience(this.issuerUrl);
    this.walletConnectUrl = (options.walletConnectUrl || 'https://wallet.enbox.id/connect/app').replace(/\/+$/, '');
    this.walletOrigin = new URL(this.walletConnectUrl).origin;
    this.appName = (options.appName || 'Briand Connected Tools').slice(0, 256);
    this.defaultDwnEndpoints = [...(options.defaultDwnEndpoints ?? DEFAULT_DWN_ENDPOINTS)];
    this.didResolver =
      options.didResolver ??
      new UniversalResolver({
        didResolvers: [options.didDhtNetwork ? createDidDhtMethod(options.didDhtNetwork) : DidDht, DidJwk],
      });

    this.txDb = new WalletTransactionDb({
      db: options.db,
      dbPath: options.dbPath,
      masterKey: options.masterKey,
      authAudience: this.authAudience,
      now: options.now ?? Date.now,
    });
    this.db = this.txDb.db;
  }

  beginConnectTransaction(input: init.BeginConnectInput) {
    return init.beginConnectTransaction(
      this.txDb,
      {
        issuerUrl: this.issuerUrl,
        authAudience: this.authAudience,
        walletConnectUrl: this.walletConnectUrl,
        appName: this.appName,
        production: this.production,
      },
      input,
    );
  }

  readAuthorizeJwt(authorizeHandle: string) {
    return init.readAuthorizeJwt(this.txDb, authorizeHandle);
  }

  acceptWalletHandshake(input: { state: string; walletEpk: Jwk }) {
    return channels.acceptWalletHandshake(this.txDb, input);
  }

  issuePopupRequest(input: { transactionId: string; walletEpk: Jwk; walletOrigin: string }) {
    return channels.issuePopupRequest(this.txDb, this.walletOrigin, input);
  }

  acceptPopupResponse(input: { transactionId: string; payload: string }) {
    return channels.acceptPopupResponse(this.txDb, input);
  }

  acceptWalletCallback(input: { state: string; idToken: string }) {
    return channels.acceptWalletCallback(this.txDb, input);
  }

  isConnectComplete(state: string) {
    return init.isConnectComplete(this.txDb, state);
  }

  getPendingWalletUri(transactionId: string) {
    return init.getPendingWalletUri(this.txDb, transactionId);
  }

  getTransactionStatus(transactionId: string) {
    return init.getTransactionStatus(this.txDb, transactionId);
  }

  reserveConnectVerification(input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding }) {
    return verification.reserveConnectVerification(this.txDb, input);
  }

  getCachedVerifiedOwnerDid(transactionId: string) {
    return verification.getCachedVerifiedOwnerDid(this.txDb, transactionId);
  }

  verifyWalletCallbackOnce(input: { transactionId: string; expectedOAuthBinding?: CanonicalOAuthBinding }) {
    return verification.verifyWalletCallbackOnce(
      this.txDb,
      {
        didResolver: this.didResolver,
        defaultDwnEndpoints: this.defaultDwnEndpoints,
        production: this.production,
      },
      input,
    );
  }

  issueUpgradeConfirmationChallenge(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    ownerConsentDraft?: WalletOwnerConsentSelection;
  }) {
    return verification.issueUpgradeConfirmationChallenge(this.txDb, input);
  }

  assertBrowserConsentSession(input: {
    transactionId: string;
    browserNonce?: string;
    csrfToken?: string;
    required: boolean;
  }) {
    return verification.assertBrowserConsentSession(this.txDb, input);
  }

  consumeVerifiedTransaction(input: {
    transactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
    confirmToken?: string;
    browserNonce?: string;
    requireConfirmation: boolean;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
  }) {
    return verification.consumeVerifiedTransaction(this.txDb, input);
  }

  declinePendingConfirmation(input: {
    transactionId: string;
    confirmToken: string;
    browserNonce: string;
    browserConsentNonce?: string;
    browserConsentCsrf?: string;
    requireBrowserConsent?: boolean;
  }) {
    return verification.declinePendingConfirmation(this.txDb, input);
  }

  setOwnerConsent(transactionId: string, selection: WalletOwnerConsentSelection) {
    return verification.setOwnerConsent(this.txDb, transactionId, selection);
  }

  close(): void {
    this.txDb.close();
  }
}
