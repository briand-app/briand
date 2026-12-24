import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import type { Request, Response, Router } from 'express';
import { EntitlementError } from '../../entitlement-ledger.js';
import { OAuthEnrollmentError } from '../../wallet-oauth/connect-controller.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import { renderOAuthUpgradeConfirmHtml } from '../consent/pages.js';
import { buildUpgradePrefillScopes } from '../consent/scopes.js';
import {
  checkAuthorizePopupOrigin,
  handleVerifyError,
  type OAuthBrowserAuthorizeDeps,
  parseAuthorizeQuery,
  sendAuthorizeHtmlPage,
  sendAuthorizedCodeRedirect,
  setAuthorizeHtmlHeaders,
  tryRenderUpgradeInvalidScope,
} from './oauth-browser-helpers.js';
import {
  clearConsentSessionCookie,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  isSecureCookieRequest,
  OAUTH_CONSENT_SESSION_COOKIE,
  parseCookieHeader,
  sendOAuthHtmlError,
  setConsentSessionCookie,
  walletConnectAppName,
} from './shared.js';

function consentCredentials(req: Request, body: Record<string, unknown>) {
  return {
    consentNonce: parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '',
    consentCsrf: String(req.get('x-briand-consent-csrf') ?? body.consent_csrf ?? body.consentCsrf ?? '').trim(),
  };
}

function registerAuthorizeGetRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  oauthRouter.get('/authorize', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`authz-get:${req.ip || 'unknown'}`, 60);
      const parsed = await parseAuthorizeQuery(req, oauthIssuer);
      const created = await oauthIssuer.walletTransactions.beginConnectTransaction({
        mode: 'delegate-read',
        appName: walletConnectAppName(parsed.client, parsed.redirectUri),
        transportBaseUrl: parsed.baseUrl,
        bindBrowserConsent: true,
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

      const browserOwner = auth.account(req);
      const existingConn = browserOwner
        ? oauthIssuer.connectController.getConnectorByClient(browserOwner, parsed.client.clientId)
        : undefined;
      const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;

      if (created.browserConsent) {
        setConsentSessionCookie(
          res,
          created.transactionId,
          created.browserConsent.browserNonce,
          isSecureCookieRequest(req, oauthIssuer.production),
        );
      }

      return sendAuthorizeHtmlPage(res, oauthIssuer, {
        transactionId: created.transactionId,
        client: parsed.client,
        redirectUri: parsed.redirectUri,
        walletUri: created.connectUri,
        requestedScopes: parsed.requestedScopes,
        activeExisting,
        consentCsrf: created.browserConsent?.csrfToken,
      });
    } catch (err) {
      if (err instanceof OAuthEnrollmentError || err instanceof WalletConnectError || err instanceof EntitlementError) {
        return sendOAuthHtmlError(res, err.status, { title: 'Could not start connection', message: err.message });
      }
      next(err);
    }
  });
}

function registerAuthorizeStatusRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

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

  const handlePopup =
    (
      bucket: string,
      limit: number,
      run: (txId: string, body: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>,
    ) =>
    async (req: Request, res: Response, next: (err?: unknown) => void) => {
      try {
        http.checkMcpRateLimit(`${bucket}:${req.ip || 'unknown'}`, limit);
        if (!checkAuthorizePopupOrigin(oauthIssuer, req, res)) return;
        const txId = String(req.params.transactionId || '');
        const body = (req.body || {}) as Record<string, unknown>;
        const { consentNonce, consentCsrf } = consentCredentials(req, body);
        oauthIssuer.walletTransactions.assertBrowserConsentSession({
          transactionId: txId,
          browserNonce: consentNonce,
          csrfToken: consentCsrf,
          required: true,
        });
        const payload = await run(txId, body);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json(payload);
      } catch (err) {
        if (err instanceof WalletConnectError) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(err.status).json({ error: err.code, error_description: err.message });
          return;
        }
        next(err);
      }
    };

  oauthRouter.post(
    '/authorize/:transactionId/popup-request',
    handlePopup('authz-popup-req', 60, async (txId, body) => {
      const result = await oauthIssuer.walletTransactions.issuePopupRequest({
        transactionId: txId,
        walletEpk: body.walletEpk as never,
        walletOrigin: typeof body.walletOrigin === 'string' ? body.walletOrigin.trim() : '',
      });
      return { jwe: result.jwe, wallet_origin: result.walletOrigin };
    }),
  );

  oauthRouter.post(
    '/authorize/:transactionId/popup-response',
    handlePopup('authz-popup-res', 30, (txId, body) => {
      const result = oauthIssuer.walletTransactions.acceptPopupResponse({
        transactionId: txId,
        payload: typeof body.payload === 'string' ? body.payload : '',
      });
      return { received: true, denied: result.denied };
    }),
  );
}

function registerAuthorizeVerifyRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  oauthRouter.post('/authorize/:transactionId/verify', async (req, res, next) => {
    const txId = String(req.params.transactionId || '');
    const body = (req.body || {}) as Record<string, unknown>;
    const { consentNonce, consentCsrf } = consentCredentials(req, body);
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    const decision = String(body.decision ?? '')
      .trim()
      .toLowerCase();
    const { rawApprovedScopes, rawMemoryScopes } = extractConsentScopeInputs(body);
    let wasUpgradeConfirm = false;
    try {
      http.checkMcpRateLimit(`authz-verify:${req.ip || 'unknown'}`, 30);
      http.assertBrowserOrigin(req);
      oauthIssuer.walletTransactions.assertBrowserConsentSession({
        transactionId: txId,
        browserNonce: consentNonce,
        csrfToken: consentCsrf,
        required: true,
      });

      if (decision === 'decline' || decision === 'cancel') {
        oauthIssuer.walletTransactions.declinePendingConfirmation({
          transactionId: txId,
          browserConsentNonce: consentNonce,
          browserConsentCsrf: consentCsrf,
          requireBrowserConsent: true,
        });
        clearConsentSessionCookie(res, txId, secureCookie);
        return sendOAuthHtmlError(res, 200, {
          title: 'Permission update declined',
          message: 'Your existing permissions were kept unchanged. You can close this tab.',
        });
      }

      const consentMode = typeof body.consent_mode === 'string' ? body.consent_mode.trim() : '';
      const callbackVerified = await oauthIssuer.verifyWalletConnectCallback({ walletTransactionId: txId });
      wasUpgradeConfirm = callbackVerified.pendingUpgradeConfirm;
      const browserOwner = auth.account(req);
      const confirmedUpgrade =
        (consentMode === 'upgrade_prefilled' && Boolean(browserOwner) && browserOwner === callbackVerified.ownerDid) ||
        (decision === 'continue' && callbackVerified.pendingUpgradeConfirm);

      if (callbackVerified.isUpgrade && !confirmedUpgrade) {
        const existingScopes = callbackVerified.existingConnector?.grantedScopes ?? [];
        const existingMemoryScopes = callbackVerified.existingConnector?.allowedMemoryScopes ?? [];
        const prefillScopes = buildUpgradePrefillScopes(existingScopes, callbackVerified.binding.requestedScopes);
        const scopesEdited = body.scopes_edited === '1' || body.scopes_edited === true;
        const memoryScopesEdited = body.memory_scopes_edited === '1' || body.memory_scopes_edited === true;
        const selectedScopes = scopesEdited && rawApprovedScopes !== undefined ? rawApprovedScopes : prefillScopes;
        const selectedMemoryScopes =
          memoryScopesEdited && rawMemoryScopes !== undefined
            ? (rawMemoryScopes as ConnectorMemoryScope[])
            : existingMemoryScopes;
        oauthIssuer.walletTransactions.markUpgradeConfirmationPending({
          transactionId: txId,
          expectedOAuthBinding: callbackVerified.binding,
        });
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
              ...(consentCsrf ? { consentCsrf } : {}),
              existingScopes,
              requestedScopes: callbackVerified.binding.requestedScopes,
              selectedScopes,
              existingMemoryScopes,
              selectedMemoryScopes,
            }),
          );
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        expectedOAuthBinding: callbackVerified.binding,
        requireConfirmation: callbackVerified.pendingUpgradeConfirm,
        browserConsentNonce: consentNonce,
        browserConsentCsrf: consentCsrf,
        requireBrowserConsent: true,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });
      clearConsentSessionCookie(res, txId, secureCookie);
      return sendAuthorizedCodeRedirect(req, res, oauthIssuer, verified);
    } catch (err) {
      if (
        wasUpgradeConfirm &&
        err instanceof OAuthEnrollmentError &&
        err.status === 400 &&
        err.code === 'invalid_scope' &&
        tryRenderUpgradeInvalidScope(
          res,
          oauthIssuer,
          txId,
          rawApprovedScopes,
          rawMemoryScopes,
          err,
          consentCsrf || undefined,
        )
      ) {
        return;
      }
      if (
        (decision === 'decline' || decision === 'cancel' || wasUpgradeConfirm) &&
        (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError || err instanceof EntitlementError) &&
        err.status !== 403
      ) {
        clearConsentSessionCookie(res, txId, secureCookie);
      }
      return handleVerifyError(req, res, next, { auth, oauthIssuer }, txId, err, consentCsrf || undefined);
    }
  });
}

export function mountOAuthBrowserAuthorizeRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  registerAuthorizeGetRoute(oauthRouter, deps);
  registerAuthorizeStatusRoute(oauthRouter, deps);
  registerAuthorizePopupRoutes(oauthRouter, deps);
  registerAuthorizeVerifyRoute(oauthRouter, deps);
}
