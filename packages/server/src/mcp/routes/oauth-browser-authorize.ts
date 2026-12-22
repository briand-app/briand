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
  handlePreSignedAuthorize,
  handleVerifyError,
  type OAuthBrowserAuthorizeDeps,
  parseAuthorizeQuery,
  sendAuthorizedCodeResponse,
  setAuthorizeHtmlHeaders,
  tryRenderConfirmInvalidScope,
} from './oauth-browser-helpers.js';
import {
  clearUpgradeConfirmCookie,
  extractConsentScopeInputs,
  isAllLoopbackRedirects,
  isSecureCookieRequest,
  OAUTH_UPGRADE_CONFIRM_COOKIE,
  parseCookieHeader,
  sendOAuthHtmlError,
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

function registerAuthorizeVerifyRoute(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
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
}

function registerAuthorizeConfirmAndCancelRoutes(oauthRouter: Router, deps: OAuthBrowserAuthorizeDeps): void {
  const { oauthIssuer, http } = deps;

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
  registerAuthorizeGetRoute(oauthRouter, deps);
  registerAuthorizeStatusRoute(oauthRouter, deps);
  registerAuthorizePopupRoutes(oauthRouter, deps);
  registerAuthorizeVerifyRoute(oauthRouter, deps);
  registerAuthorizeConfirmAndCancelRoutes(oauthRouter, deps);
}
