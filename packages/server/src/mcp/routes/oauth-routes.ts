import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { InferenceAuthenticationError, type InferenceAuth } from '../../inference-auth.js';
import { TurnError } from '../../inference-turns.js';
import { OAuthEnrollmentError } from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { createWalletConnectRoutes } from '../../wallet-oauth/wallet-connect-routes.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import { mountOAuthBrowserAuthorizeRoutes } from './oauth-browser-authorize.js';
import type { RemoteMcpRouterOptions } from './registry.js';
import { formatRegisteredClient, type McpHttpContext, parseScopeListInput, resolveSafeBaseUrl } from './shared.js';

const OAUTH_CORS_PATHS = ['/jwks', '/revoke', '/register', '/token'];

function extractApprovedScopes(body: Record<string, unknown>): string[] | undefined {
  if (body.approved_scopes !== undefined) return parseScopeListInput(body.approved_scopes);
  if (body.approvedScopes !== undefined) return parseScopeListInput(body.approvedScopes);
  return undefined;
}

function extractClientIdForToken(req: Request, body: Record<string, unknown>): string {
  const fromBody = String(body.client_id || '').trim();
  if (fromBody) return fromBody;
  if (typeof req.headers.authorization !== 'string') return '';
  const basicMatch = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization.trim());
  if (!basicMatch) return '';
  const decoded = Buffer.from(basicMatch[1]!, 'base64').toString('utf8');
  const colonIdx = decoded.indexOf(':');
  const rawBasicId = colonIdx >= 0 ? decoded.slice(0, colonIdx) : decoded;
  try {
    return decodeURIComponent(rawBasicId).trim();
  } catch {
    return rawBasicId.trim();
  }
}

function mountWalletAndDiscoveryRoutes(
  app: express.Express,
  options: RemoteMcpRouterOptions,
  http: McpHttpContext,
): void {
  const { oauthIssuer } = options;

  // Public @enbox/connect v0.1.29 relay transport endpoints
  app.use(
    '/wallet/connect',
    createWalletConnectRoutes({
      store: oauthIssuer.walletTransactions,
      walletOrigins: options.walletOrigins,
      production: oauthIssuer.production,
    }),
  );

  // RFC 9728 Protected Resource Metadata + RFC 8414 / OIDC Discovery (never embeds personal tokens)
  const sendProtectedResourceMeta = (req: Request, res: Response) => {
    http.setOAuthCorsHeaders(res);
    res.json(oauthIssuer.getProtectedResourceMetadata(resolveSafeBaseUrl(oauthIssuer, req)));
  };
  const sendOAuthCorsPreflight = (_req: Request, res: Response) => {
    http.setOAuthCorsHeaders(res);
    res.status(204).end();
  };
  app.options('/.well-known/oauth-protected-resource', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-protected-resource/mcp', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-protected-resource/mcp/c/:connectorToken', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-authorization-server', sendOAuthCorsPreflight);
  app.options('/.well-known/openid-configuration', sendOAuthCorsPreflight);
  app.get('/.well-known/oauth-protected-resource', sendProtectedResourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp', sendProtectedResourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp/c/:connectorToken', sendProtectedResourceMeta);

  const sendAuthServerMeta = (req: Request, res: Response) => {
    http.setOAuthCorsHeaders(res);
    res.json(oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)));
  };
  app.get('/.well-known/oauth-authorization-server', sendAuthServerMeta);
  app.get('/.well-known/openid-configuration', sendAuthServerMeta);
}

function registerOAuthClientAndJwksRoutes(oauthRouter: Router, oauthIssuer: OAuthIssuer, http: McpHttpContext): void {
  oauthRouter.get('/jwks', async (_req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(await oauthIssuer.getJwks());
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/revoke', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`revoke:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      await oauthIssuer.revokeToken(
        String(body.token || ''),
        typeof body.token_type_hint === 'string' ? body.token_type_hint : undefined,
      );
      res.status(200).json({});
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/register', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`reg:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      const registered =
        typeof body.metadata_url === 'string' && body.metadata_url.trim()
          ? await oauthIssuer.connectController.registerCimdClient(body.metadata_url.trim())
          : oauthIssuer.connectController.registerDcrClient({
              client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
              redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [],
            });
      return res.status(201).json(formatRegisteredClient(registered));
    } catch (err) {
      next(err);
    }
  });
}

function registerProgrammaticAuthorizeRoutes(
  oauthRouter: Router,
  auth: InferenceAuth,
  oauthIssuer: OAuthIssuer,
  http: McpHttpContext,
): void {
  // Programmatic enrollment initiation (never accepts caller-chosen PIN)
  oauthRouter.post('/authorize', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`authz:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      let rawClientId = String(body.client_id || '').trim();
      if (rawClientId.startsWith('https://') && !oauthIssuer.connectController.getClient(rawClientId)) {
        const cimd = await oauthIssuer.connectController.registerCimdClient(rawClientId);
        rawClientId = cimd.clientId;
      }
      const tx = oauthIssuer.connectController.startEnrollmentTransaction({
        clientId: rawClientId,
        redirectUri: String(body.redirect_uri || ''),
        codeChallenge: String(body.code_challenge || ''),
        codeChallengeMethod: String(body.code_challenge_method || ''),
        resource: String(body.resource || ''),
        state: typeof body.state === 'string' ? body.state : undefined,
        requestedScopes:
          typeof body.scope === 'string'
            ? body.scope.split(/\s+/).filter(Boolean)
            : Array.isArray(body.scopes)
              ? body.scopes.map(String)
              : undefined,
      });
      res.status(201).json({
        transaction_id: tx.transactionId,
        client_id: tx.clientId,
        display_name: tx.displayName,
        verified_origin: tx.verifiedOrigin ?? null,
        max_pin_attempts: tx.maxPinAttempts,
        expires_at: tx.expiresAt,
      });
    } catch (err) {
      next(err);
    }
  });

  // Browser-authenticated retrieval of the server-generated 4-digit enrollment PIN
  oauthRouter.get('/authorize/:transactionId/challenge', async (req, res, next) => {
    try {
      http.assertBrowserOrigin(req);
      http.checkMcpRateLimit(`challenge:${req.ip || 'unknown'}`, 60);
      const callerOwnerDid = await auth.requireManagement(req, { fresh: true });
      const { transaction, pin } = oauthIssuer.connectController.readChallengeForAuthenticatedOwner(
        String(req.params.transactionId || ''),
        callerOwnerDid,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transaction_id: transaction.transactionId,
        pin,
        client_id: transaction.clientId,
        display_name: transaction.displayName,
        verified_origin: transaction.verifiedOrigin ?? null,
        expires_at: transaction.expiresAt,
      });
    } catch (err) {
      next(err);
    }
  });

  // Cryptographically authenticated enrollment approval (requires verified claim_token OR authenticated management browser session)
  oauthRouter.post('/authorize/:transactionId/approve', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`approve:${req.ip || 'unknown'}`, 30);
      const body = (req.body || {}) as Record<string, unknown>;
      const enrollmentTxId = String(req.params.transactionId || '');
      const approvedScopes = extractApprovedScopes(body);

      // Path 1: Verified @enbox/connect claim_token + wallet_transaction_id
      if (
        typeof body.claim_token === 'string' &&
        body.claim_token.trim() &&
        typeof body.wallet_transaction_id === 'string' &&
        body.wallet_transaction_id.trim()
      ) {
        const claimedApproval = await oauthIssuer.approveEnrollmentWithClaimToken({
          enrollmentTransactionId: enrollmentTxId,
          walletTransactionId: body.wallet_transaction_id.trim(),
          claimToken: body.claim_token.trim(),
          allowedProtocols: Array.isArray(body.allowed_protocols) ? body.allowed_protocols.map(String) : undefined,
          allowedMemoryScopes: Array.isArray(body.allowed_memory_scopes)
            ? (body.allowed_memory_scopes.map(String) as ConnectorMemoryScope[])
            : undefined,
          ...(approvedScopes !== undefined ? { approvedScopes } : {}),
        });
        return res.json({
          code: claimedApproval.code,
          redirect_uri: claimedApproval.redirectUri,
          state: claimedApproval.state ?? null,
          entry_id: claimedApproval.connectorEntry.entryId,
          spiffe_id: claimedApproval.connectorEntry.spiffeId,
          grant_generation: claimedApproval.connectorEntry.grantGeneration,
        });
      }

      // Path 2: Authenticated browser management session proving ownership of ownerDid
      http.assertBrowserOrigin(req);
      const authenticatedDid = await auth.requireManagement(req, { fresh: true });
      const suppliedOwnerDid =
        typeof body.owner_did === 'string' && body.owner_did.trim() ? body.owner_did.trim() : authenticatedDid;
      if (suppliedOwnerDid !== authenticatedDid) {
        throw new OAuthEnrollmentError('owner_did does not match authenticated browser session.', 403, 'access_denied');
      }

      const approved = await oauthIssuer.approveEnrollmentAndIssueCode({
        transactionId: enrollmentTxId,
        pin: String(body.pin || ''),
        ownerDid: authenticatedDid,
        allowedProtocols: Array.isArray(body.allowed_protocols) ? body.allowed_protocols.map(String) : undefined,
        allowedMemoryScopes: Array.isArray(body.allowed_memory_scopes)
          ? (body.allowed_memory_scopes.map(String) as ConnectorMemoryScope[])
          : undefined,
        ...(approvedScopes !== undefined ? { approvedScopes } : {}),
        delegatedGrant:
          body.delegated_grant && typeof body.delegated_grant === 'object'
            ? (body.delegated_grant as Record<string, unknown>)
            : undefined,
      });

      return res.json({
        code: approved.code,
        redirect_uri: approved.redirectUri,
        state: approved.state ?? null,
        entry_id: approved.connectorEntry.entryId,
        spiffe_id: approved.connectorEntry.spiffeId,
        grant_generation: approved.connectorEntry.grantGeneration,
      });
    } catch (err) {
      next(err);
    }
  });
}

function registerTokenAndErrorRoutes(oauthRouter: Router, oauthIssuer: OAuthIssuer, http: McpHttpContext): void {
  oauthRouter.post('/token', async (req, res, next) => {
    try {
      http.checkMcpRateLimit(`token:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      const clientId = extractClientIdForToken(req, body);
      const grantType = String(body.grant_type || '');
      if (grantType === 'authorization_code') {
        const tokens = await oauthIssuer.exchangeAuthorizationCode({
          code: String(body.code || ''),
          clientId,
          redirectUri: String(body.redirect_uri || ''),
          codeVerifier: String(body.code_verifier || ''),
          resource: String(body.resource || ''),
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.json(tokens);
      }
      if (grantType === 'refresh_token') {
        const tokens = await oauthIssuer.rotateRefreshToken({
          refreshToken: String(body.refresh_token || ''),
          clientId,
          resource: String(body.resource || ''),
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.json(tokens);
      }
      throw new OAuthEnrollmentError(
        'Unsupported grant_type; expected authorization_code or refresh_token.',
        400,
        'unsupported_grant_type',
      );
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (OAUTH_CORS_PATHS.includes(req.path)) {
      http.setOAuthCorsHeaders(res);
    }
    if (err instanceof InferenceAuthenticationError) {
      return res.status(err.status).json({
        error: err.code || (err.status === 401 ? 'unauthorized' : 'access_denied'),
        error_description: err.message,
      });
    }
    if (err instanceof TurnError) {
      return res.status(err.status).json({
        error: err.status === 401 ? 'unauthorized' : err.status === 403 ? 'access_denied' : 'invalid_request',
        error_description: err.message,
      });
    }
    if (err instanceof WalletConnectError) {
      return res.status(err.status).json({ error: err.code, error_description: err.message });
    }
    if (err instanceof OAuthEnrollmentError) {
      return res.status(err.status).json({ error: err.code, error_description: err.message });
    }
    return res.status(500).json({
      error: 'server_error',
      error_description: err instanceof Error ? err.message : 'OAuth request failed.',
    });
  });
}

export function mountOAuthRoutes(app: express.Express, options: RemoteMcpRouterOptions, http: McpHttpContext): void {
  const { auth, oauthIssuer } = options;
  mountWalletAndDiscoveryRoutes(app, options, http);

  const oauthRouter = express.Router();
  oauthRouter.use((req, res, next) => {
    if (OAUTH_CORS_PATHS.includes(req.path)) {
      http.setOAuthCorsHeaders(res);
      if (req.method === 'OPTIONS') return res.status(204).end();
    }
    next();
  });
  oauthRouter.use(express.json({ limit: '64kb' }));
  oauthRouter.use(express.urlencoded({ extended: false, limit: '64kb' }));

  registerOAuthClientAndJwksRoutes(oauthRouter, oauthIssuer, http);
  mountOAuthBrowserAuthorizeRoutes(oauthRouter, { auth, oauthIssuer, http });
  registerProgrammaticAuthorizeRoutes(oauthRouter, auth, oauthIssuer, http);
  registerTokenAndErrorRoutes(oauthRouter, oauthIssuer, http);

  app.use('/oauth', oauthRouter);
}
