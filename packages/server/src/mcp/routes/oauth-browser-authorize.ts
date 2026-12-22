import { randomBytes } from 'node:crypto';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import type { NextFunction, Request, Response, Router } from 'express';
import { EntitlementError } from '../../entitlement-ledger.js';
import type { InferenceAuth } from '../../inference-auth.js';
import {
  matchesRegisteredRedirectUri,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAuthEnrollmentError,
  type RegisteredOAuthClient,
} from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import {
  buildUpgradePrefillScopes,
  formatRedirectHost,
  renderOAuthAuthorizeHtml,
  renderOAuthUpgradeConfirmHtml,
} from '../oauth-consent-pages.js';
import {
  buildAuthorizeFormActionCsp,
  clearUpgradeConfirmCookie,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  isSecureCookieRequest,
  type McpHttpContext,
  OAUTH_UPGRADE_CONFIRM_COOKIE,
  parseCookieHeader,
  parseScopeListInput,
  resolveSafeBaseUrl,
  sendOAuthHtmlError,
  setUpgradeConfirmCookie,
  walletConnectAppName,
} from './shared.js';

interface OAuthBrowserAuthorizeDeps {
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  http: McpHttpContext;
}

const ALL_CONCRETE_MEMORY_KINDS: ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint', 'session'];
const TERMINAL_TX_STATUSES = ['expired', 'exhausted', 'failed', 'completed', 'cancelled'];

function setAuthorizeHtmlHeaders(res: Response, redirectUri?: string, cspNonce?: string): void {
  res.setHeader('Cache-Control', 'no-store');
  const scriptPart = cspNonce ? ` script-src 'nonce-${cspNonce}'; connect-src 'self';` : '';
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline';${scriptPart} ${buildAuthorizeFormActionCsp(redirectUri)}; frame-ancestors 'none'`,
  );
}

function getTxStatusSafe(oauthIssuer: OAuthIssuer, txId: string) {
  try {
    return oauthIssuer.walletTransactions.getTransactionStatus(txId);
  } catch {
    return undefined;
  }
}

function computeUpgradeSelections(
  body: Record<string, unknown>,
  existingScopes: string[],
  existingMemoryScopes: ConnectorMemoryScope[],
  prefillScopes: string[],
  rawApprovedScopes: string[] | undefined,
  rawMemoryScopes: string[] | undefined,
): { selectedScopes: string[]; selectedMemoryScopes: ConnectorMemoryScope[] } {
  const consentEdited = body.consent_edited === '1' || body.consent_edited === true;
  const hasSplitFlags = body.scopes_edited !== undefined || body.memory_scopes_edited !== undefined;
  const scopesEdited = hasSplitFlags
    ? body.scopes_edited === '1' || body.scopes_edited === true
    : consentEdited && rawApprovedScopes !== undefined;
  const memoryEdited = hasSplitFlags
    ? body.memory_scopes_edited === '1' || body.memory_scopes_edited === true
    : consentEdited && (body.allowed_memory_scopes !== undefined || body.allowedMemoryScopes !== undefined);
  const rawInitialScopes =
    body.initial_approved_scopes !== undefined ? parseScopeListInput(body.initial_approved_scopes) : undefined;
  const rawInitialMemory =
    body.initial_memory_scopes !== undefined ? parseScopeListInput(body.initial_memory_scopes) : undefined;

  let selectedScopes: string[] = prefillScopes;
  if (scopesEdited && rawApprovedScopes !== undefined) {
    if (rawInitialScopes !== undefined) {
      const initialSet = new Set(rawInitialScopes);
      const postedSet = new Set(rawApprovedScopes);
      const added = rawApprovedScopes.filter(s => !initialSet.has(s));
      const removed = new Set(rawInitialScopes.filter(s => !postedSet.has(s)));
      selectedScopes = Array.from(new Set([...prefillScopes.filter(s => !removed.has(s)), ...added]));
    } else {
      selectedScopes = rawApprovedScopes;
    }
  }

  let selectedMemoryScopes: ConnectorMemoryScope[] = existingMemoryScopes;
  if (memoryEdited && rawMemoryScopes !== undefined) {
    if (rawInitialMemory !== undefined) {
      const baseMemory: ConnectorMemoryScope[] = existingMemoryScopes.includes('*')
        ? ALL_CONCRETE_MEMORY_KINDS
        : [...existingMemoryScopes];
      const initialMemSet = new Set(rawInitialMemory);
      const postedMemSet = new Set(rawMemoryScopes);
      const addedMem = rawMemoryScopes.filter(s => !initialMemSet.has(s)) as ConnectorMemoryScope[];
      const removedMem = new Set(rawInitialMemory.filter(s => !postedMemSet.has(s)));
      selectedMemoryScopes = Array.from(new Set([...baseMemory.filter(s => !removedMem.has(s)), ...addedMem]));
    } else {
      selectedMemoryScopes = rawMemoryScopes as ConnectorMemoryScope[];
    }
  }

  return { selectedScopes, selectedMemoryScopes };
}

function sendAuthorizedCodeResponse(
  req: Request,
  res: Response,
  oauthIssuer: OAuthIssuer,
  verified: {
    code: string;
    redirectUri: string;
    state?: string;
    ownerDid: string;
    connectorEntry: { entryId: string; spiffeId: string; grantGeneration: number };
  },
  wantsJson: boolean,
  noStore = false,
) {
  const redirectTarget = new URL(verified.redirectUri);
  redirectTarget.searchParams.set('code', verified.code);
  if (verified.state) {
    redirectTarget.searchParams.set('state', verified.state);
  }
  redirectTarget.searchParams.set(
    'iss',
    oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)).issuer,
  );
  if (noStore) {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (wantsJson) {
    return res.status(200).json({
      code: verified.code,
      redirect_uri: verified.redirectUri,
      redirect_to: redirectTarget.href,
      state: verified.state ?? null,
      owner_did: verified.ownerDid,
      entry_id: verified.connectorEntry.entryId,
      spiffe_id: verified.connectorEntry.spiffeId,
      grant_generation: verified.connectorEntry.grantGeneration,
    });
  }
  return res.redirect(303, redirectTarget.href);
}

interface ParsedAuthorizeParams {
  baseUrl: string;
  client: RegisteredOAuthClient;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  state: string | undefined;
  requestedScopes: string[];
  preSignedToken: string | undefined;
}

async function parseAuthorizeQuery(req: Request, oauthIssuer: OAuthIssuer): Promise<ParsedAuthorizeParams> {
  const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
  const rawClientId = String(req.query.client_id || '').trim();
  const redirectUri = String(req.query.redirect_uri || '').trim();
  const responseType = String(req.query.response_type || 'code').trim();
  const codeChallenge = String(req.query.code_challenge || '').trim();
  const codeChallengeMethod = String(req.query.code_challenge_method || '').trim();
  const resource = String(req.query.resource || `${baseUrl}/mcp`)
    .trim()
    .replace(/\/+$/, '');
  const state = typeof req.query.state === 'string' && req.query.state ? req.query.state : undefined;
  const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope : '';
  const requestedScopes = normalizeAndValidateOAuthScopes(
    scopeRaw ? scopeRaw.split(/\s+/).filter(Boolean) : undefined,
    { fallback: MINIMAL_INITIAL_OAUTH_SCOPES },
  );

  if (responseType !== 'code') {
    throw new OAuthEnrollmentError('response_type must be "code".', 400, 'unsupported_response_type');
  }
  if (codeChallengeMethod !== 'S256' || codeChallenge.length < 32) {
    throw new OAuthEnrollmentError('S256 PKCE code_challenge is required.', 400, 'invalid_request');
  }
  let parsedResource: URL | undefined;
  try {
    parsedResource = new URL(resource);
  } catch {
    parsedResource = undefined;
  }
  const baseOrigin = new URL(baseUrl).origin;
  const preSignedMatch = parsedResource ? /^\/mcp\/c\/([^/?#]+)$/.exec(parsedResource.pathname) : null;
  if (
    !parsedResource ||
    parsedResource.origin !== baseOrigin ||
    (parsedResource.pathname !== '/mcp' && !preSignedMatch)
  ) {
    throw new OAuthEnrollmentError('resource indicator must target /mcp.', 400, 'invalid_target');
  }

  let client = oauthIssuer.connectController.getClient(rawClientId);
  if (!client && rawClientId.startsWith('https://')) {
    client = await oauthIssuer.connectController.registerCimdClient(rawClientId);
  }
  if (!client) {
    throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
  }
  if (!matchesRegisteredRedirectUri(client.redirectUris, redirectUri)) {
    throw new OAuthEnrollmentError(
      'redirect_uri does not match registered client redirect_uris.',
      400,
      'invalid_redirect_uri',
    );
  }

  return {
    baseUrl,
    client,
    redirectUri,
    codeChallenge,
    resource,
    state,
    requestedScopes,
    preSignedToken: preSignedMatch?.[1],
  };
}

async function handlePreSignedAuthorize(
  res: Response,
  deps: Pick<OAuthBrowserAuthorizeDeps, 'oauthIssuer' | 'http'>,
  parsed: ParsedAuthorizeParams,
  preSignedToken: string,
) {
  let recorded = false;
  try {
    const issued = await deps.oauthIssuer.issuePreSignedConnectorAuthCode({
      connectorToken: decodeURIComponent(preSignedToken),
      expectedBaseResource: `${parsed.baseUrl.replace(/\/+$/, '')}/mcp`,
      clientId: parsed.client.clientId,
      redirectUri: parsed.redirectUri,
      codeChallenge: parsed.codeChallenge,
      resource: parsed.resource,
      requestedScopes: parsed.requestedScopes,
    });
    deps.http.recordLegacyHit(issued.connectorEntry, 'presigned_authorize');
    recorded = true;
    const redirectTarget = new URL(issued.redirectUri);
    redirectTarget.searchParams.set('code', issued.code);
    if (parsed.state) {
      redirectTarget.searchParams.set('state', parsed.state);
    }
    redirectTarget.searchParams.set('iss', deps.oauthIssuer.getOpenIdConfiguration(parsed.baseUrl).issuer);
    return res.redirect(303, redirectTarget.href);
  } catch (err) {
    if (!recorded) {
      deps.http.recordLegacyHit(undefined, 'presigned_authorize');
    }
    throw err;
  }
}

function tryRenderVerifyInvalidScope(
  req: Request,
  res: Response,
  deps: Pick<OAuthBrowserAuthorizeDeps, 'auth' | 'oauthIssuer'>,
  txId: string,
  txStatus: NonNullable<ReturnType<typeof getTxStatusSafe>>,
  err: OAuthEnrollmentError,
): boolean {
  if (!txStatus.oauthBinding) return false;
  const { auth, oauthIssuer } = deps;
  const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
  const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
  const browserOwner = auth.account(req);
  const existingConn =
    browserOwner && verifiedOwner && browserOwner === verifiedOwner && client
      ? oauthIssuer.connectController.getConnectorByClient(verifiedOwner, client.clientId)
      : undefined;
  const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;
  const { rawApprovedScopes: retryApprovedScopes, rawMemoryScopes: retryMemoryScopes } = extractConsentScopeInputs(
    (req.body || {}) as Record<string, unknown>,
  );
  const cspNonce = randomBytes(16).toString('base64');
  setAuthorizeHtmlHeaders(res, txStatus.oauthBinding.redirectUri, cspNonce);
  res
    .status(err.status)
    .type('html')
    .send(
      renderOAuthAuthorizeHtml({
        transactionId: txStatus.transactionId,
        displayName: client?.displayName ?? 'Your AI tool',
        verifiedOrigin: client?.verifiedOrigin,
        redirectUri: txStatus.oauthBinding.redirectUri,
        allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
        walletUri: txStatus.hasWalletResponse ? undefined : oauthIssuer.walletTransactions.getPendingWalletUri(txId),
        walletOrigin: oauthIssuer.walletTransactions.walletOrigin,
        walletApproved: txStatus.hasWalletResponse,
        verificationSymbols: txStatus.verificationSymbols,
        requestedScopes: Array.isArray(txStatus.oauthBinding.requestedScopes)
          ? txStatus.oauthBinding.requestedScopes
          : [],
        isUpgrade: Boolean(activeExisting),
        existingScopes: activeExisting?.grantedScopes,
        existingMemoryScopes: activeExisting?.allowedMemoryScopes,
        selectedScopes: retryApprovedScopes ?? [],
        selectedMemoryScopes:
          retryMemoryScopes !== undefined
            ? (retryMemoryScopes as ConnectorMemoryScope[])
            : activeExisting?.allowedMemoryScopes,
        cspNonce,
        errorMessage: err.message,
      }),
    );
  return true;
}

function tryRenderVerifyWalletRetry(
  res: Response,
  oauthIssuer: OAuthIssuer,
  txId: string,
  txStatus: NonNullable<ReturnType<typeof getTxStatusSafe>>,
  err: WalletConnectError,
): boolean {
  if (!txStatus.oauthBinding || txStatus.attemptsRemaining <= 0) return false;
  const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
  const cspNonce = randomBytes(16).toString('base64');
  const friendlyMessage =
    err.code === 'connect-response-pending' || !txStatus.hasWalletResponse
      ? txStatus.verificationSymbols?.length === 3
        ? 'Finish matching the 3 symbols and approving in your Enbox Wallet first.'
        : 'Finish approving in your Enbox Wallet first.'
      : err.code === 'wallet-verification-failed'
        ? 'Wallet verification did not match. Please try again.'
        : err.message;
  const scopes = Array.isArray(txStatus.oauthBinding.requestedScopes) ? txStatus.oauthBinding.requestedScopes : [];
  const walletUri = txStatus.hasWalletResponse ? undefined : oauthIssuer.walletTransactions.getPendingWalletUri(txId);
  setAuthorizeHtmlHeaders(res, txStatus.oauthBinding.redirectUri, cspNonce);
  res
    .status(err.status)
    .type('html')
    .send(
      renderOAuthAuthorizeHtml({
        transactionId: txStatus.transactionId,
        displayName: client?.displayName ?? 'Your AI tool',
        verifiedOrigin: client?.verifiedOrigin,
        redirectUri: txStatus.oauthBinding.redirectUri,
        allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
        walletUri,
        walletOrigin: oauthIssuer.walletTransactions.walletOrigin,
        walletApproved: txStatus.hasWalletResponse,
        verificationSymbols: txStatus.verificationSymbols,
        requestedScopes: scopes,
        cspNonce,
        errorMessage: friendlyMessage,
      }),
    );
  return true;
}

function handleVerifyError(
  req: Request,
  res: Response,
  next: NextFunction,
  deps: Pick<OAuthBrowserAuthorizeDeps, 'auth' | 'oauthIssuer'>,
  txId: string,
  wantsJson: boolean,
  err: unknown,
) {
  if (err instanceof EntitlementError) {
    if (wantsJson) {
      return res.status(err.status).json({ error: err.code, error_description: err.message });
    }
    return sendOAuthHtmlError(res, err.status, {
      title: 'Connection could not be finished',
      message: err.message,
    });
  }
  if (!wantsJson && (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError)) {
    const txStatus = getTxStatusSafe(deps.oauthIssuer, txId);
    const retryable = Boolean(txStatus?.oauthBinding && !TERMINAL_TX_STATUSES.includes(txStatus.status));
    if (retryable && txStatus) {
      if (err instanceof OAuthEnrollmentError && err.code === 'invalid_scope') {
        if (tryRenderVerifyInvalidScope(req, res, deps, txId, txStatus, err)) return;
      }
      if (err instanceof WalletConnectError) {
        if (tryRenderVerifyWalletRetry(res, deps.oauthIssuer, txId, txStatus, err)) return;
      }
    }
    return sendOAuthHtmlError(res, err.status, {
      title:
        err.code === 'verification-attempts-exhausted'
          ? 'Verification attempts exceeded'
          : 'Connection could not be finished',
      message:
        err.code === 'verification-attempts-exhausted'
          ? 'This sign-in request was closed after repeated verification failures.'
          : err.code === 'request-expired' || err.code === 'transaction-not-found'
            ? 'This sign-in link expired or is no longer active.'
            : err.message,
    });
  }
  return next(err);
}

function tryRenderConfirmInvalidScope(
  res: Response,
  oauthIssuer: OAuthIssuer,
  txId: string,
  confirmToken: string,
  rawApprovedScopes: string[] | undefined,
  rawMemoryScopes: string[] | undefined,
  err: OAuthEnrollmentError,
): boolean {
  const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
  const txStatus = getTxStatusSafe(oauthIssuer, txId);
  if (!verifiedOwner || !txStatus?.oauthBinding || txStatus.status !== 'wallet_verified_pending_consent') {
    return false;
  }
  const existing = oauthIssuer.connectController.getConnectorByClient(verifiedOwner, txStatus.oauthBinding.clientId);
  const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
  setAuthorizeHtmlHeaders(res, txStatus.oauthBinding.redirectUri);
  res
    .status(err.status)
    .type('html')
    .send(
      renderOAuthUpgradeConfirmHtml({
        transactionId: txId,
        displayName: client?.displayName ?? 'Your AI tool',
        verifiedOrigin: client?.verifiedOrigin,
        redirectUri: txStatus.oauthBinding.redirectUri,
        allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
        confirmToken,
        existingScopes: existing?.grantedScopes ?? [],
        requestedScopes: txStatus.oauthBinding.requestedScopes,
        selectedScopes: rawApprovedScopes ?? [],
        existingMemoryScopes: existing?.allowedMemoryScopes ?? [],
        selectedMemoryScopes:
          rawMemoryScopes !== undefined
            ? (rawMemoryScopes as ConnectorMemoryScope[])
            : (existing?.allowedMemoryScopes ?? []),
        errorMessage: err.message,
      }),
    );
  return true;
}

function handleDeclineConfirmation(
  oauthIssuer: OAuthIssuer,
  res: Response,
  next: NextFunction,
  txId: string,
  confirmToken: string,
  browserNonce: string,
  wantsJson: boolean,
  secureCookie: boolean,
) {
  try {
    oauthIssuer.walletTransactions.declinePendingConfirmation({
      transactionId: txId,
      confirmToken,
      browserNonce,
    });
    clearUpgradeConfirmCookie(res, txId, secureCookie);
    if (wantsJson) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ status: 'cancelled', declined: true });
    }
    return sendOAuthHtmlError(res, 200, {
      title: 'Permission update declined',
      message: 'Your existing permissions were kept unchanged. You can close this tab.',
    });
  } catch (err) {
    if (!wantsJson && (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError)) {
      clearUpgradeConfirmCookie(res, txId, secureCookie);
      return sendOAuthHtmlError(res, err.status, {
        title: 'Permission update could not be declined',
        message: err.message,
      });
    }
    return next(err);
  }
}

function checkAuthorizePopupOrigin(oauthIssuer: OAuthIssuer, req: Request, res: Response): boolean {
  const originHeader = req.headers.origin;
  if (!originHeader) return true;
  const expectedOrigin = new URL(resolveSafeBaseUrl(oauthIssuer, req)).origin;
  if (originHeader !== expectedOrigin) {
    res.status(403).json({
      error: 'invalid_origin',
      error_description: 'Request Origin is not allowed.',
    });
    return false;
  }
  return true;
}

function registerAuthorizeGetAndStatusRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  // Standard OAuth 2.1 browser GET /oauth/authorize initiating @enbox/connect delegate-read ceremony
  oauthRouter.get('/authorize', async (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    try {
      http.checkMcpRateLimit(`authz-get:${req.ip || 'unknown'}`, 60);
      const parsed = await parseAuthorizeQuery(req, oauthIssuer);
      if (parsed.preSignedToken) {
        return await handlePreSignedAuthorize(res, { oauthIssuer, http }, parsed, parsed.preSignedToken);
      }

      const requestedProtocols =
        typeof req.query.protocols === 'string' && req.query.protocols.trim()
          ? req.query.protocols
              .split(',')
              .map(s => s.trim())
              .filter(Boolean)
          : [];

      const created = await oauthIssuer.walletTransactions.beginConnectTransaction({
        mode: 'delegate-read',
        appName: walletConnectAppName(parsed.client, parsed.redirectUri),
        scopeProtocols: requestedProtocols,
        transportBaseUrl: parsed.baseUrl,
        oauthBinding: {
          clientId: parsed.client.clientId,
          redirectUri: parsed.redirectUri,
          codeChallenge: parsed.codeChallenge,
          codeChallengeMethod: 'S256',
          resource: parsed.resource,
          ...(parsed.state ? { state: parsed.state } : {}),
          requestedScopes: parsed.requestedScopes,
        },
      });

      if (wantsJson) {
        return res.status(200).json({
          transaction_id: created.transactionId,
          client_id: parsed.client.clientId,
          display_name: parsed.client.displayName,
          verified_origin: parsed.client.verifiedOrigin ?? null,
          redirect_host: formatRedirectHost(parsed.redirectUri) ?? null,
          wallet_uri: created.connectUri,
          request_uri: created.authorizeUrl,
          expires_at: new Date(created.expiresAt).toISOString(),
        });
      }

      const browserOwner = auth.account(req);
      const existingConn = browserOwner
        ? oauthIssuer.connectController.getConnectorByClient(browserOwner, parsed.client.clientId)
        : undefined;
      const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;

      const cspNonce = randomBytes(16).toString('base64');
      setAuthorizeHtmlHeaders(res, parsed.redirectUri, cspNonce);
      return res
        .status(200)
        .type('html')
        .send(
          renderOAuthAuthorizeHtml({
            transactionId: created.transactionId,
            displayName: parsed.client.displayName,
            verifiedOrigin: parsed.client.verifiedOrigin,
            redirectUri: parsed.redirectUri,
            allLoopbackRedirects: isAllLoopbackRedirects(parsed.client.redirectUris),
            walletUri: created.connectUri,
            walletOrigin: oauthIssuer.walletTransactions.walletOrigin,
            requestedScopes: parsed.requestedScopes,
            ...(activeExisting
              ? {
                  isUpgrade: true,
                  existingScopes: activeExisting.grantedScopes ?? [],
                  existingMemoryScopes: activeExisting.allowedMemoryScopes,
                }
              : {}),
            cspNonce,
          }),
        );
    } catch (err) {
      if (
        !wantsJson &&
        (err instanceof OAuthEnrollmentError || err instanceof WalletConnectError || err instanceof EntitlementError)
      ) {
        return sendOAuthHtmlError(res, err.status, {
          title: 'Could not start connection',
          message: err.message,
        });
      }
      next(err);
    }
  });

  oauthRouter.get('/authorize/:transactionId/status', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`authz-status:${req.ip || 'unknown'}`, 120);
      const txId = String(req.params.transactionId || '');
      const status = oauthIssuer.walletTransactions.getTransactionStatus(txId);
      const browserOwner = auth.account(req);
      let upgradeInfo:
        | {
            is_upgrade: boolean;
            existing_scopes: string[];
            prefill_scopes: string[];
            existing_memory_scopes: ConnectorMemoryScope[];
          }
        | undefined;
      // Never disclose existing permissions or prefill unless a verified Briand browser
      // session matches the verified callback owner. Verify the callback at most once.
      if (browserOwner && status.hasWalletResponse && status.oauthBinding) {
        let verifiedOwner: string | undefined;
        if (status.status === 'wallet_verified_pending_consent') {
          verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
        } else if (status.status === 'callback_received') {
          try {
            const verified = await oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
              transactionId: txId,
              expectedOAuthBinding: status.oauthBinding,
            });
            verifiedOwner = verified.ownerDid;
          } catch {
            verifiedOwner = undefined;
          }
        }
        if (verifiedOwner && browserOwner === verifiedOwner) {
          const existing = oauthIssuer.connectController.getConnectorByClient(
            browserOwner,
            status.oauthBinding.clientId,
          );
          if (existing && !existing.revokedAt) {
            const existingScopes = existing.grantedScopes ?? [];
            upgradeInfo = {
              is_upgrade: true,
              existing_scopes: existingScopes,
              prefill_scopes: buildUpgradePrefillScopes(existingScopes, status.oauthBinding.requestedScopes),
              existing_memory_scopes: existing.allowedMemoryScopes,
            };
          }
        }
      }
      const latestStatus =
        browserOwner && status.status === 'callback_received'
          ? oauthIssuer.walletTransactions.getTransactionStatus(txId)
          : status;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transaction_id: latestStatus.transactionId,
        mode: latestStatus.mode,
        status: latestStatus.status,
        has_wallet_response: latestStatus.hasWalletResponse,
        verification_symbols: latestStatus.verificationSymbols ?? null,
        attempts_used: latestStatus.attemptsUsed,
        attempts_remaining: latestStatus.attemptsRemaining,
        expires_at: new Date(latestStatus.expiresAt).toISOString(),
        ...(upgradeInfo ?? {}),
      });
    } catch (err) {
      next(err);
    }
  });
}

function registerAuthorizePopupRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { oauthIssuer, http } = deps;

  oauthRouter.post('/authorize/:transactionId/popup-request', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`authz-popup-req:${req.ip || 'unknown'}`, 60);
      if (!checkAuthorizePopupOrigin(oauthIssuer, req, res)) return;
      const txId = String(req.params.transactionId || '');
      const body = (req.body || {}) as Record<string, unknown>;
      const result = await oauthIssuer.walletTransactions.issuePopupRequest({
        transactionId: txId,
        walletEpk: body.walletEpk as never,
        walletOrigin: typeof body.walletOrigin === 'string' ? body.walletOrigin.trim() : '',
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ jwe: result.jwe, wallet_origin: result.walletOrigin });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(err.status).json({ error: err.code, error_description: err.message });
      }
      next(err);
    }
  });

  oauthRouter.post('/authorize/:transactionId/popup-response', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`authz-popup-res:${req.ip || 'unknown'}`, 30);
      if (!checkAuthorizePopupOrigin(oauthIssuer, req, res)) return;
      const txId = String(req.params.transactionId || '');
      const body = (req.body || {}) as Record<string, unknown>;
      const result = oauthIssuer.walletTransactions.acceptPopupResponse({
        transactionId: txId,
        payload: typeof body.payload === 'string' ? body.payload : '',
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ received: true, denied: result.denied });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(err.status).json({ error: err.code, error_description: err.message });
      }
      next(err);
    }
  });
}

function registerAuthorizeDecisionRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  oauthRouter.post('/authorize/:transactionId/verify', async (req, res, next) => {
    const wantsJson =
      typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('application/json') &&
      !req.headers.accept.includes('text/html');
    const txId = String(req.params.transactionId || '');
    try {
      http.checkMcpRateLimit(`authz-verify:${req.ip || 'unknown'}`, 30);
      const body = (req.body || {}) as Record<string, unknown>;
      const consentMode = typeof body.consent_mode === 'string' ? body.consent_mode.trim() : '';
      const { rawApprovedScopes, rawMemoryScopes } = extractConsentScopeInputs(body);

      // Step 1: verify wallet callback once without mutating grants or issuing a code.
      const callbackVerified = await oauthIssuer.verifyWalletConnectCallback({ walletTransactionId: txId });
      const browserOwner = auth.account(req);
      const isConfirmedUpgradeFromMatchingBrowser =
        consentMode === 'upgrade_prefilled' && Boolean(browserOwner) && browserOwner === callbackVerified.ownerDid;

      if (callbackVerified.isUpgrade && !isConfirmedUpgradeFromMatchingBrowser) {
        const existingScopes = callbackVerified.existingConnector?.grantedScopes ?? [];
        const existingMemoryScopes = callbackVerified.existingConnector?.allowedMemoryScopes ?? [];
        const prefillScopes = buildUpgradePrefillScopes(existingScopes, callbackVerified.binding.requestedScopes);
        const { selectedScopes, selectedMemoryScopes } = computeUpgradeSelections(
          body,
          existingScopes,
          existingMemoryScopes,
          prefillScopes,
          rawApprovedScopes,
          rawMemoryScopes,
        );
        const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
        const challenge = oauthIssuer.walletTransactions.issueUpgradeConfirmationChallenge({
          transactionId: txId,
          expectedOAuthBinding: callbackVerified.binding,
        });
        setUpgradeConfirmCookie(res, txId, challenge.browserNonce, secureCookie);
        if (wantsJson) {
          res.setHeader('Cache-Control', 'no-store');
          return res.status(200).json({
            status: 'wallet_verified_pending_consent',
            requires_consent_confirmation: true,
            transaction_id: txId,
            confirm_token: challenge.confirmToken,
            is_upgrade: true,
            existing_scopes: existingScopes,
            requested_scopes: callbackVerified.binding.requestedScopes,
            prefill_scopes: selectedScopes,
            existing_memory_scopes: selectedMemoryScopes,
          });
        }
        setAuthorizeHtmlHeaders(res, callbackVerified.binding.redirectUri);
        return res
          .status(200)
          .type('html')
          .send(
            renderOAuthUpgradeConfirmHtml({
              transactionId: txId,
              displayName: callbackVerified.client.displayName,
              verifiedOrigin: callbackVerified.client.verifiedOrigin,
              redirectUri: callbackVerified.binding.redirectUri,
              allLoopbackRedirects: isAllLoopbackRedirects(callbackVerified.client.redirectUris),
              confirmToken: challenge.confirmToken,
              existingScopes,
              requestedScopes: callbackVerified.binding.requestedScopes,
              selectedScopes,
              existingMemoryScopes,
              selectedMemoryScopes,
            }),
          );
      }

      if (rawApprovedScopes !== undefined || rawMemoryScopes !== undefined) {
        oauthIssuer.walletTransactions.setOwnerConsent(txId, {
          ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
          ...(rawMemoryScopes !== undefined ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[] } : {}),
        });
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        expectedOAuthBinding: callbackVerified.binding,
        requireConfirmation: false,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });
      return sendAuthorizedCodeResponse(req, res, oauthIssuer, verified, wantsJson);
    } catch (err) {
      return handleVerifyError(req, res, next, { auth, oauthIssuer }, txId, wantsJson, err);
    }
  });

  oauthRouter.post('/authorize/:transactionId/confirm', async (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    const decision = String(body.decision ?? 'continue')
      .trim()
      .toLowerCase();
    const { rawApprovedScopes, rawMemoryScopes } = extractConsentScopeInputs(body);
    try {
      http.checkMcpRateLimit(`authz-confirm:${req.ip || 'unknown'}`, 30);
      if (decision === 'decline' || decision === 'cancel') {
        return handleDeclineConfirmation(
          oauthIssuer,
          res,
          next,
          txId,
          confirmToken,
          browserNonce,
          wantsJson,
          secureCookie,
        );
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        confirmToken,
        browserNonce,
        requireConfirmation: true,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });

      clearUpgradeConfirmCookie(res, txId, secureCookie);
      return sendAuthorizedCodeResponse(req, res, oauthIssuer, verified, wantsJson, true);
    } catch (err) {
      if (
        !wantsJson &&
        err instanceof OAuthEnrollmentError &&
        err.code === 'invalid_scope' &&
        tryRenderConfirmInvalidScope(res, oauthIssuer, txId, confirmToken, rawApprovedScopes, rawMemoryScopes, err)
      ) {
        return;
      }
      if (
        !wantsJson &&
        (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError || err instanceof EntitlementError)
      ) {
        clearUpgradeConfirmCookie(res, txId, secureCookie);
        return sendOAuthHtmlError(res, err.status, {
          title: 'Permission update could not be completed',
          message: err.message,
        });
      }
      next(err);
    }
  });

  oauthRouter.post('/authorize/:transactionId/cancel', (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    try {
      http.checkMcpRateLimit(`authz-cancel:${req.ip || 'unknown'}`, 30);
    } catch (err) {
      return next(err);
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    return handleDeclineConfirmation(oauthIssuer, res, next, txId, confirmToken, browserNonce, wantsJson, secureCookie);
  });
}

export function mountOAuthBrowserAuthorizeRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  registerAuthorizeGetAndStatusRoutes(oauthRouter, deps);
  registerAuthorizePopupRoutes(oauthRouter, deps);
  registerAuthorizeDecisionRoutes(oauthRouter, deps);
}
