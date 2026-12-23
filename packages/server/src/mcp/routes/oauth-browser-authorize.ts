import { randomBytes } from 'node:crypto';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import type { Router } from 'express';
import { EntitlementError } from '../../entitlement-ledger.js';
import { OAuthEnrollmentError } from '../../wallet-oauth/connect-controller.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import {
  buildUpgradePrefillScopes,
  formatRedirectHost,
  renderOAuthAuthorizeHtml,
  renderOAuthUpgradeConfirmHtml,
} from '../oauth-consent-pages.js';
import {
  checkAuthorizePopupOrigin,
  computeUpgradeSelections,
  handleDeclineConfirmation,
  handleVerifyError,
  type OAuthBrowserAuthorizeDeps,
  parseAuthorizeQuery,
  sendAuthorizedCodeResponse,
  setAuthorizeHtmlHeaders,
  tryRenderConfirmInvalidScope,
} from './oauth-browser-helpers.js';
import {
  clearConsentSessionCookie,
  clearUpgradeConfirmCookie,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  isSecureCookieRequest,
  OAUTH_CONSENT_SESSION_COOKIE,
  OAUTH_UPGRADE_CONFIRM_COOKIE,
  parseCookieHeader,
  sendOAuthHtmlError,
  setConsentSessionCookie,
  setUpgradeConfirmCookie,
  walletConnectAppName,
} from './shared.js';

function registerAuthorizeGetRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  // Standard OAuth 2.1 browser GET /oauth/authorize initiating @enbox/connect delegate-read ceremony
  oauthRouter.get('/authorize', async (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    try {
      http.checkMcpRateLimit(`authz-get:${req.ip || 'unknown'}`, 60);
      if (oauthIssuer.production && wantsJson) {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'JSON authorize mode is disabled in production.',
        });
      }
      const parsed = await parseAuthorizeQuery(req, oauthIssuer);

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
        bindBrowserConsent: !wantsJson,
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

      const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
      if (created.browserConsent) {
        setConsentSessionCookie(res, created.transactionId, created.browserConsent.browserNonce, secureCookie);
      }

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
            ...(created.browserConsent ? { consentCsrf: created.browserConsent.csrfToken } : {}),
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
      const consentNonce = parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '';
      const consentCsrf = String(
        req.get('x-briand-consent-csrf') ?? body.consent_csrf ?? body.consentCsrf ?? '',
      ).trim();
      oauthIssuer.walletTransactions.assertBrowserConsentSession({
        transactionId: txId,
        browserNonce: consentNonce,
        csrfToken: consentCsrf,
        required: oauthIssuer.production,
      });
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
      const consentNonce = parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '';
      const consentCsrf = String(
        req.get('x-briand-consent-csrf') ?? body.consent_csrf ?? body.consentCsrf ?? '',
      ).trim();
      oauthIssuer.walletTransactions.assertBrowserConsentSession({
        transactionId: txId,
        browserNonce: consentNonce,
        csrfToken: consentCsrf,
        required: oauthIssuer.production,
      });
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

function registerAuthorizeVerifyRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { auth, oauthIssuer, http } = deps;

  oauthRouter.post('/authorize/:transactionId/verify', async (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    const allowJson = !oauthIssuer.production && wantsJson;
    const txId = String(req.params.transactionId || '');
    const body = (req.body || {}) as Record<string, unknown>;
    const consentNonce = parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '';
    const consentCsrf = String(body.consent_csrf ?? body.consentCsrf ?? '').trim();
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    try {
      http.checkMcpRateLimit(`authz-verify:${req.ip || 'unknown'}`, 30);
      if (oauthIssuer.production && req.query.format === 'json') {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'JSON consent mode is disabled in production.',
        });
      }
      http.assertBrowserOrigin(req);
      oauthIssuer.walletTransactions.assertBrowserConsentSession({
        transactionId: txId,
        browserNonce: consentNonce,
        csrfToken: consentCsrf,
        required: oauthIssuer.production,
      });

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
          existingMemoryScopes,
          prefillScopes,
          rawApprovedScopes,
          rawMemoryScopes,
        );
        const challenge = oauthIssuer.walletTransactions.issueUpgradeConfirmationChallenge({
          transactionId: txId,
          expectedOAuthBinding: callbackVerified.binding,
        });
        setUpgradeConfirmCookie(res, txId, challenge.browserNonce, secureCookie);
        if (allowJson) {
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
        requireConfirmation: false,
        browserConsentNonce: consentNonce,
        browserConsentCsrf: consentCsrf,
        requireBrowserConsent: oauthIssuer.production,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });
      if (consentNonce) {
        clearConsentSessionCookie(res, txId, secureCookie);
      }
      return sendAuthorizedCodeResponse(req, res, oauthIssuer, verified, allowJson);
    } catch (err) {
      return handleVerifyError(req, res, next, { auth, oauthIssuer }, txId, allowJson, err, consentCsrf || undefined);
    }
  });
}

function registerAuthorizeConfirmAndCancelRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { oauthIssuer, http } = deps;

  oauthRouter.post('/authorize/:transactionId/confirm', async (req, res, next) => {
    const wantsJson = http.browserWantsJson(req);
    const allowJson = !oauthIssuer.production && wantsJson;
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    const consentNonce = parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '';
    const consentCsrf = String(body.consent_csrf ?? body.consentCsrf ?? '').trim();
    const decision = String(body.decision ?? 'continue')
      .trim()
      .toLowerCase();
    const { rawApprovedScopes, rawMemoryScopes } = extractConsentScopeInputs(body);
    try {
      http.checkMcpRateLimit(`authz-confirm:${req.ip || 'unknown'}`, 30);
      if (oauthIssuer.production && req.query.format === 'json') {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'JSON consent mode is disabled in production.',
        });
      }
      http.assertBrowserOrigin(req);
      if (decision === 'decline' || decision === 'cancel') {
        return handleDeclineConfirmation(
          oauthIssuer,
          res,
          next,
          txId,
          confirmToken,
          browserNonce,
          allowJson,
          secureCookie,
          { browserNonce: consentNonce, csrfToken: consentCsrf, required: oauthIssuer.production },
        );
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        confirmToken,
        browserNonce,
        requireConfirmation: true,
        browserConsentNonce: consentNonce,
        browserConsentCsrf: consentCsrf,
        requireBrowserConsent: oauthIssuer.production,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });

      clearUpgradeConfirmCookie(res, txId, secureCookie);
      if (consentNonce) {
        clearConsentSessionCookie(res, txId, secureCookie);
      }
      return sendAuthorizedCodeResponse(req, res, oauthIssuer, verified, allowJson, true);
    } catch (err) {
      if (
        !allowJson &&
        err instanceof OAuthEnrollmentError &&
        err.status === 400 &&
        err.code === 'invalid_scope' &&
        tryRenderConfirmInvalidScope(
          res,
          oauthIssuer,
          txId,
          confirmToken,
          rawApprovedScopes,
          rawMemoryScopes,
          err,
          consentCsrf || undefined,
        )
      ) {
        return;
      }
      if (
        !allowJson &&
        (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError || err instanceof EntitlementError)
      ) {
        if (err.status !== 403) {
          clearUpgradeConfirmCookie(res, txId, secureCookie);
          if (consentNonce) {
            clearConsentSessionCookie(res, txId, secureCookie);
          }
        }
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
    const allowJson = !oauthIssuer.production && wantsJson;
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    const consentNonce = parseCookieHeader(req, OAUTH_CONSENT_SESSION_COOKIE) ?? '';
    const consentCsrf = String(body.consent_csrf ?? body.consentCsrf ?? '').trim();
    try {
      http.checkMcpRateLimit(`authz-cancel:${req.ip || 'unknown'}`, 30);
      if (oauthIssuer.production && req.query.format === 'json') {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'JSON consent mode is disabled in production.',
        });
      }
      http.assertBrowserOrigin(req);
    } catch (err) {
      if (!allowJson && err instanceof OAuthEnrollmentError) {
        return sendOAuthHtmlError(res, err.status, {
          title: 'Permission update could not be declined',
          message: err.message,
        });
      }
      return next(err);
    }
    return handleDeclineConfirmation(
      oauthIssuer,
      res,
      next,
      txId,
      confirmToken,
      browserNonce,
      allowJson,
      secureCookie,
      { browserNonce: consentNonce, csrfToken: consentCsrf, required: oauthIssuer.production },
    );
  });
}

export function mountOAuthBrowserAuthorizeRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  registerAuthorizeGetRoute(oauthRouter, deps);
  registerAuthorizeStatusRoute(oauthRouter, deps);
  registerAuthorizePopupRoutes(oauthRouter, deps);
  registerAuthorizeVerifyRoute(oauthRouter, deps);
  registerAuthorizeConfirmAndCancelRoutes(oauthRouter, deps);
}
