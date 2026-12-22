import { randomBytes } from 'node:crypto';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import type { NextFunction, Request, Response } from 'express';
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
import { renderOAuthAuthorizeHtml, renderOAuthUpgradeConfirmHtml } from '../oauth-consent-pages.js';
import {
  buildAuthorizeFormActionCsp,
  clearUpgradeConfirmCookie,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  type McpHttpContext,
  parseScopeListInput,
  resolveSafeBaseUrl,
  sendOAuthHtmlError,
} from './shared.js';

export interface OAuthBrowserAuthorizeDeps {
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  http: McpHttpContext;
}

const ALL_CONCRETE_MEMORY_KINDS: ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint', 'session'];
const TERMINAL_TX_STATUSES = ['expired', 'exhausted', 'failed', 'completed', 'cancelled'];

export function setAuthorizeHtmlHeaders(res: Response, redirectUri?: string, cspNonce?: string): void {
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

export function computeUpgradeSelections(
  body: Record<string, unknown>,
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

export function sendAuthorizedCodeResponse(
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

export async function parseAuthorizeQuery(req: Request, oauthIssuer: OAuthIssuer): Promise<ParsedAuthorizeParams> {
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

export async function handlePreSignedAuthorize(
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

export function handleVerifyError(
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

export function tryRenderConfirmInvalidScope(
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

export function handleDeclineConfirmation(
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

export function checkAuthorizePopupOrigin(oauthIssuer: OAuthIssuer, req: Request, res: Response): boolean {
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
