import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  OAuthEnrollmentError,
  resolveOwnerApprovedOAuthScopes,
  validateOwnerMemoryScopes,
  type RegisteredOAuthClient,
  type WalletConnectController,
} from '../connect-controller.js';
import type {
  CanonicalOAuthBinding,
  VerifiedWalletSession,
  WalletOwnerConsentSelection,
  WalletTransactionStore,
} from '../wallet-transactions.js';
import type { SealedDelegatedSessionPayload } from '../workload-sealer.js';
import type { OAuthIssuerStorage } from './storage.js';
import { hashToken } from './types.js';

export interface ConnectFinalizeDeps {
  storage: OAuthIssuerStorage;
  connectController: WalletConnectController;
  walletTransactions: WalletTransactionStore;
  now: () => number;
}

function issueAuthCodeRecord(
  storage: OAuthIssuerStorage,
  now: () => number,
  input: {
    transactionId: string;
    ownerDid: string;
    connectorEntry: ConnectorRegistrationEntry;
    clientId?: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    requestedScopes: string[];
  },
): string {
  const code = `ebc_${randomBytes(24).toString('base64url')}`;
  const grantFamilyId = `gf-${randomUUID()}`;
  const nowMs = now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 5 * 60_000).toISOString();

  storage.runImmediate(() => {
    storage.pruneExpiredAuthCodesStmt.run(new Date(nowMs - 60_000).toISOString());
    storage.insertAuthCodeStmt.run(
      hashToken(code),
      grantFamilyId,
      input.transactionId,
      input.ownerDid,
      input.connectorEntry.entryId,
      input.clientId ?? input.connectorEntry.clientId,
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
 * Step 1 of split wallet verification: cryptographically verifies the wallet callback once,
 * transitions the transaction to `wallet_verified_pending_consent`, and checks whether this
 * connection is an upgrade of an existing active connector — without mutating grants or
 * issuing an authorization code.
 */
export async function verifyWalletConnectCallback(
  deps: ConnectFinalizeDeps,
  input: {
    walletTransactionId: string;
    expectedOAuthBinding?: CanonicalOAuthBinding;
  },
): Promise<{
  ownerDid: string;
  session: VerifiedWalletSession;
  binding: CanonicalOAuthBinding;
  client: RegisteredOAuthClient;
  isUpgrade: boolean;
  existingConnector?: ConnectorRegistrationEntry;
  ownerConsent?: WalletOwnerConsentSelection;
  alreadyVerified: boolean;
}> {
  const verified = await deps.walletTransactions.verifyWalletCallbackOnce({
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
  const client = deps.connectController.getClient(binding.clientId);
  if (!client) {
    throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
  }
  const existingConnector = deps.connectController.getConnectorByClient(verified.ownerDid, client.clientId);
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
export async function finalizeVerifiedWalletConnectAndIssueCode(
  deps: ConnectFinalizeDeps,
  input: {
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
  },
): Promise<{
  code: string;
  redirectUri: string;
  state?: string;
  ownerDid: string;
  connectorEntry: ConnectorRegistrationEntry;
  session: VerifiedWalletSession;
}> {
  // Pre-validate browser consent session, scope selections, and memory-kind selections BEFORE
  // consuming the single-use transaction so an invalid submission leaves the transaction retryable
  // and prior grants intact.
  const preConsent = deps.walletTransactions.assertBrowserConsentSession({
    transactionId: input.walletTransactionId,
    browserNonce: input.browserConsentNonce,
    csrfToken: input.browserConsentCsrf,
    required: Boolean(input.requireBrowserConsent),
  });
  if (input.approvedScopes !== undefined) {
    const preBinding = preConsent.oauthBinding ?? input.expectedOAuthBinding;
    const preClient = preBinding ? deps.connectController.getClient(preBinding.clientId) : undefined;
    const preExisting =
      preConsent.ownerDid && preClient
        ? deps.connectController.getConnectorByClient(preConsent.ownerDid, preClient.clientId)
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

  const completed = deps.walletTransactions.consumeVerifiedTransaction({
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
  const client = deps.connectController.getClient(binding.clientId);
  if (!client) {
    throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
  }

  const session = completed.session;
  const nowIso = new Date(deps.now()).toISOString();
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

  const allowedProtocols = session.scopeProtocols.length > 0 ? session.scopeProtocols : [BRIAND_PROTOCOL_URI];

  const ownerSelectedScopes =
    input.approvedScopes ?? completed.ownerConsent?.approvedScopes ?? completed.connectorMeta?.approvedScopes;
  const existingConnector = deps.connectController.getConnectorByClient(session.ownerDid, client.clientId);
  const isUpgrade = Boolean(existingConnector && !existingConnector.revokedAt);
  const mergedRequestedScopes =
    isUpgrade && existingConnector?.grantedScopes?.length
      ? Array.from(new Set([...existingConnector.grantedScopes, ...binding.requestedScopes]))
      : binding.requestedScopes;
  const effectiveScopes = resolveOwnerApprovedOAuthScopes({
    requestedScopes: mergedRequestedScopes,
    ownerSelectedScopes,
    interactiveConsent: completed.interactiveConsentVerified,
  });
  const explicitMemoryScopes =
    input.explicitMemoryScopes !== undefined
      ? input.explicitMemoryScopes
      : completed.ownerConsent?.allowedMemoryScopes !== undefined ||
        completed.connectorMeta?.allowedMemoryScopes !== undefined ||
        input.allowedMemoryScopes !== undefined;
  if (input.explicitMemoryScopes === true && input.approvedScopes === undefined) {
    validateOwnerMemoryScopes(effectiveScopes, input.allowedMemoryScopes ?? [], true);
  }

  const connectorEntry = await deps.connectController.upsertConnectorEntry({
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
          completed.connectorMeta?.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES]),
    grantedScopes: effectiveScopes,
    delegatedGrant: {
      protocol: BRIAND_PROTOCOL_URI,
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

  const code = issueAuthCodeRecord(deps.storage, deps.now, {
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
