import { randomBytes } from 'node:crypto';
import type { ConnectorMemoryScope, ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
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
import { PKCE_S256_CHALLENGE_RE } from '../../wallet-oauth/issuer/types.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import { renderOAuthAuthorizeHtml, renderOAuthUpgradeConfirmHtml } from '../consent/pages.js';
import {
  buildAuthorizeFormActionCsp,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  type McpHttpContext,
  resolveSafeBaseUrl,
  sendOAuthHtmlError,
} from './shared.js';

export interface OAuthBrowserAuthorizeDeps {
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  http: McpHttpContext;
}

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

export function sendAuthorizedCodeRedirect(
  req: Request,
  res: Response,
  oauthIssuer: OAuthIssuer,
  verified: { code: string; redirectUri: string; state?: string },
) {
  const redirectTarget = new URL(verified.redirectUri);
  redirectTarget.searchParams.set('code', verified.code);
  if (verified.state) redirectTarget.searchParams.set('state', verified.state);
  redirectTarget.searchParams.set(
    'iss',
    oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)).issuer,
  );
  res.setHeader('Cache-Control', 'no-store');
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
  if (codeChallengeMethod !== 'S256' || !PKCE_S256_CHALLENGE_RE.test(codeChallenge)) {
    throw new OAuthEnrollmentError('S256 PKCE code_challenge is required.', 400, 'invalid_request');
  }
  let parsedResource: URL | undefined;
  try {
    parsedResource = new URL(resource);
  } catch {
    parsedResource = undefined;
  }
  const baseOrigin = new URL(baseUrl).origin;
  if (!parsedResource || parsedResource.origin !== baseOrigin || parsedResource.pathname !== '/mcp') {
    throw new OAuthEnrollmentError('resource indicator must target /mcp.', 400, 'invalid_target');
  }

  let client = oauthIssuer.connectController.getClient(rawClientId);
  if (!client && rawClientId.startsWith('https://')) {
    client = await oauthIssuer.connectController.registerCimdClient(rawClientId);
  }
  if (!client) throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
  if (!matchesRegisteredRedirectUri(client.redirectUris, redirectUri)) {
    throw new OAuthEnrollmentError(
      'redirect_uri does not match registered client redirect_uris.',
      400,
      'invalid_redirect_uri',
    );
  }

  return { baseUrl, client, redirectUri, codeChallenge, resource, state, requestedScopes };
}

export function sendAuthorizeHtmlPage(
  res: Response,
  oauthIssuer: OAuthIssuer,
  input: {
    status?: number;
    transactionId: string;
    client?: RegisteredOAuthClient;
    redirectUri: string;
    walletUri?: string;
    walletApproved?: boolean;
    verificationSymbols?: ReadonlyArray<{ id: number; emoji: string; label: string }>;
    requestedScopes: string[];
    activeExisting?: ConnectorRegistrationEntry;
    selectedScopes?: string[];
    selectedMemoryScopes?: ConnectorMemoryScope[];
    scopesEdited?: boolean;
    memoryScopesEdited?: boolean;
    consentCsrf?: string;
    errorMessage?: string;
  },
): Response {
  const cspNonce = randomBytes(16).toString('base64');
  setAuthorizeHtmlHeaders(res, input.redirectUri, cspNonce);
  return res
    .status(input.status ?? 200)
    .type('html')
    .send(
      renderOAuthAuthorizeHtml({
        transactionId: input.transactionId,
        displayName: input.client?.displayName ?? 'Your AI tool',
        verifiedOrigin: input.client?.verifiedOrigin,
        redirectUri: input.redirectUri,
        allLoopbackRedirects: isAllLoopbackRedirects(input.client?.redirectUris),
        walletUri: input.walletUri,
        walletOrigin: oauthIssuer.walletTransactions.walletOrigin,
        ...(input.walletApproved !== undefined ? { walletApproved: input.walletApproved } : {}),
        ...(input.verificationSymbols ? { verificationSymbols: input.verificationSymbols } : {}),
        requestedScopes: input.requestedScopes,
        ...(input.activeExisting
          ? {
              isUpgrade: true,
              existingScopes: input.activeExisting.grantedScopes ?? [],
              existingMemoryScopes: input.activeExisting.allowedMemoryScopes,
            }
          : {}),
        ...(input.selectedScopes !== undefined ? { selectedScopes: input.selectedScopes } : {}),
        ...(input.selectedMemoryScopes !== undefined ? { selectedMemoryScopes: input.selectedMemoryScopes } : {}),
        ...(input.scopesEdited ? { scopesEdited: true } : {}),
        ...(input.memoryScopesEdited ? { memoryScopesEdited: true } : {}),
        cspNonce,
        ...(input.consentCsrf ? { consentCsrf: input.consentCsrf } : {}),
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
      }),
    );
}

function tryRenderVerifyRetryPage(
  req: Request,
  res: Response,
  deps: Pick<OAuthBrowserAuthorizeDeps, 'auth' | 'oauthIssuer'>,
  txId: string,
  txStatus: NonNullable<ReturnType<typeof getTxStatusSafe>>,
  options: { status: number; errorMessage: string; defaultEmptyScopesOnMissing?: boolean; consentCsrf?: string },
): boolean {
  if (!txStatus.oauthBinding) return false;
  const { auth, oauthIssuer } = deps;
  const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
  const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
  const browserOwner = auth.account(req);
  const matchedOwner = browserOwner && (!verifiedOwner || browserOwner === verifiedOwner) ? browserOwner : undefined;
  const existingConn =
    matchedOwner && client
      ? oauthIssuer.connectController.getConnectorByClient(matchedOwner, client.clientId)
      : undefined;
  const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;
  const body = (req.body || {}) as Record<string, unknown>;
  const { rawApprovedScopes, rawMemoryScopes } = extractConsentScopeInputs(body);
  const scopesEdited = body.scopes_edited === '1' || body.scopes_edited === true;
  const memoryScopesEdited = body.memory_scopes_edited === '1' || body.memory_scopes_edited === true;
  sendAuthorizeHtmlPage(res, oauthIssuer, {
    status: options.status,
    transactionId: txStatus.transactionId,
    client,
    redirectUri: txStatus.oauthBinding.redirectUri,
    walletUri: txStatus.hasWalletResponse ? undefined : oauthIssuer.walletTransactions.getPendingWalletUri(txId),
    walletApproved: txStatus.hasWalletResponse,
    verificationSymbols: txStatus.verificationSymbols,
    requestedScopes: Array.isArray(txStatus.oauthBinding.requestedScopes) ? txStatus.oauthBinding.requestedScopes : [],
    activeExisting,
    selectedScopes:
      rawApprovedScopes !== undefined ? rawApprovedScopes : options.defaultEmptyScopesOnMissing ? [] : undefined,
    selectedMemoryScopes: rawMemoryScopes !== undefined ? (rawMemoryScopes as ConnectorMemoryScope[]) : undefined,
    scopesEdited,
    memoryScopesEdited,
    consentCsrf: options.consentCsrf,
    errorMessage: options.errorMessage,
  });
  return true;
}

export function handleVerifyError(
  req: Request,
  res: Response,
  next: NextFunction,
  deps: Pick<OAuthBrowserAuthorizeDeps, 'auth' | 'oauthIssuer'>,
  txId: string,
  err: unknown,
  consentCsrf?: string,
) {
  if (err instanceof EntitlementError) {
    return sendOAuthHtmlError(res, err.status, { title: 'Connection could not be finished', message: err.message });
  }
  if (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError) {
    const isSecurityRejection =
      err.status === 403 || err.code === 'consent-session-mismatch' || err.code === 'confirm-mismatch';
    const txStatus = isSecurityRejection ? undefined : getTxStatusSafe(deps.oauthIssuer, txId);
    if (txStatus?.oauthBinding && !TERMINAL_TX_STATUSES.includes(txStatus.status)) {
      const retryOpts =
        err instanceof OAuthEnrollmentError && err.code === 'invalid_scope'
          ? { status: err.status, errorMessage: err.message, defaultEmptyScopesOnMissing: true, consentCsrf }
          : err instanceof WalletConnectError && txStatus.attemptsRemaining > 0
            ? {
                status: err.status,
                errorMessage:
                  err.code === 'connect-response-pending' || !txStatus.hasWalletResponse
                    ? txStatus.verificationSymbols?.length === 3
                      ? 'Finish matching the 3 symbols and approving in your Enbox Wallet first.'
                      : 'Finish approving in your Enbox Wallet first.'
                    : err.code === 'wallet-verification-failed'
                      ? 'Wallet verification did not match. Please try again.'
                      : err.message,
                consentCsrf,
              }
            : undefined;
      if (retryOpts && tryRenderVerifyRetryPage(req, res, deps, txId, txStatus, retryOpts)) return;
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

export function tryRenderUpgradeInvalidScope(
  res: Response,
  oauthIssuer: OAuthIssuer,
  txId: string,
  rawApprovedScopes: string[] | undefined,
  rawMemoryScopes: string[] | undefined,
  err: OAuthEnrollmentError,
  consentCsrf?: string,
): boolean {
  const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
  const txStatus = getTxStatusSafe(oauthIssuer, txId);
  if (!verifiedOwner || !txStatus?.oauthBinding || txStatus.status !== 'wallet_verified_pending_consent') return false;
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
        ...(consentCsrf ? { consentCsrf } : {}),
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

export function checkAuthorizePopupOrigin(oauthIssuer: OAuthIssuer, req: Request, res: Response): boolean {
  const secFetchSite = req.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin') {
    res.status(403).json({ error: 'invalid_origin', error_description: 'Request Origin is not allowed.' });
    return false;
  }
  const originHeader = req.headers.origin;
  if (originHeader && originHeader !== new URL(resolveSafeBaseUrl(oauthIssuer, req)).origin) {
    res.status(403).json({ error: 'invalid_origin', error_description: 'Request Origin is not allowed.' });
    return false;
  }
  return true;
}
