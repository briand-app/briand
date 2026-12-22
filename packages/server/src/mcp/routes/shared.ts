import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  ALLOWED_NATIVE_REDIRECT_SCHEMES,
  isLoopbackHttpUrl,
  OAuthEnrollmentError,
  type RegisteredOAuthClient,
} from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import type { LegacyMcpTrafficClass, LegacyMcpUrlRouteKind } from '../delegated-dwn-store.js';
import { MemoryMcpError } from '../mcp-server.js';
import { formatRedirectHost, renderOAuthErrorHtml } from '../oauth-consent-pages.js';
import type { RemoteMcpBridgeRegistry, RemoteMcpRouterOptions } from './registry.js';

/** Handshake versions we answer on initialize; 2026-07-28 clients instead send their version on every request. */
export const HANDSHAKE_MCP_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const STATELESS_MCP_VERSION = '2026-07-28';
export const SUPPORTED_MCP_VERSIONS = [...HANDSHAKE_MCP_VERSIONS, STATELESS_MCP_VERSION];
export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';

export const HANDSHAKE_ALLOWED_RPC_METHODS = new Set([
  'initialize',
  'server/discover',
  'notifications/initialized',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'skills/list',
  'skills/get',
  'tasks/get',
  'tasks/update',
  'tasks/cancel',
]);

export const STATELESS_ALLOWED_RPC_METHODS = new Set([
  'server/discover',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'skills/list',
  'skills/get',
  'tasks/get',
  'tasks/update',
  'tasks/cancel',
]);

const MCP_TRUSTED_BROWSER_ORIGINS = new Set([
  'https://briand.app',
  'https://www.briand.app',
  'https://briand.pages.dev',
  'https://api.briand.app',
  'https://claude.ai',
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://gemini.google.com',
  'https://grok.com',
  'https://x.ai',
  'https://inspector.modelcontextprotocol.io',
  'https://wallet.enbox.id',
  'https://orange-enbox-wallet.pages.dev',
]);

export const OAUTH_UPGRADE_CONFIRM_COOKIE = 'briand_oauth_confirm';
const OAUTH_STATIC_HTML_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'";

export function decodeMcpNameHeader(headerValue: string, allowPercentDecode = false): string | undefined {
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const b64 = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/i.exec(trimmed);
  if (b64) {
    try {
      const raw = b64[1]!;
      const decoded = Buffer.from(raw, 'base64');
      if (decoded.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) {
        return undefined;
      }
      return decoded.toString('utf8');
    } catch {
      return undefined;
    }
  }
  if (allowPercentDecode) {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function matchesMcpNameHeader(headerValue: string, expected: string, stateless = false): boolean {
  const trimmed = headerValue.trim();
  if (!trimmed || !expected) return false;
  if (trimmed === expected) return true;
  const decoded = decodeMcpNameHeader(trimmed, false);
  if (decoded === expected) return true;
  if (!stateless) {
    return decodeMcpNameHeader(trimmed, true) === expected;
  }
  return false;
}

export function parseScopeListInput(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw
      .flatMap(v => String(v || '').split(/\s+/))
      .map(s => s.trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    const parts = raw
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    return parts.length ? parts : [];
  }
  return undefined;
}

export function extractConsentScopeInputs(body: Record<string, unknown>): {
  consentSubmitted: boolean;
  rawApprovedScopes: string[] | undefined;
  rawMemoryScopes: string[] | undefined;
} {
  const consentSubmitted = body.consent_submitted === '1' || body.consent_submitted === true;
  const rawApprovedScopes =
    body.approved_scopes !== undefined
      ? parseScopeListInput(body.approved_scopes)
      : body.approvedScopes !== undefined
        ? parseScopeListInput(body.approvedScopes)
        : consentSubmitted
          ? []
          : undefined;
  const rawMemoryScopes =
    body.allowed_memory_scopes !== undefined
      ? parseScopeListInput(body.allowed_memory_scopes)
      : body.allowedMemoryScopes !== undefined
        ? parseScopeListInput(body.allowedMemoryScopes)
        : consentSubmitted
          ? []
          : undefined;
  return { consentSubmitted, rawApprovedScopes, rawMemoryScopes };
}

export function buildMcpServerInfo(baseUrl: string) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    name: 'briand',
    title: 'Briand',
    version: '2.0.0',
    icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }],
  };
}

/**
 * SEP-2127 MCP Server Card metadata document for pre-connection discovery.
 * Intentionally omits dynamic tool/resource/prompt lists (discovered at runtime).
 */
export function buildMcpServerCard(baseUrl: string) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'app.briand/mcp',
    version: '2.0.0',
    title: 'Briand',
    description:
      'Personal AI memory, encrypted Enbox collections, and wallet-connected personal apps with owner approval on every write.',
    websiteUrl: 'https://briand.app',
    repository: {
      url: 'https://github.com/briand-app/briand',
      source: 'github',
    },
    icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }],
    remotes: [
      {
        type: 'streamable-http',
        url: `${cleanBase}/mcp`,
        supportedProtocolVersions: [...SUPPORTED_MCP_VERSIONS],
      },
    ],
  };
}

export function formatRegisteredClient(registered: RegisteredOAuthClient) {
  return {
    client_id: registered.clientId,
    client_name: registered.displayName,
    verified_origin: registered.verifiedOrigin ?? null,
    redirect_uris: registered.redirectUris,
    registration_kind: registered.registrationKind,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
  };
}

export function resolveSafeBaseUrl(oauthIssuer: OAuthIssuer, req: Request): string {
  return oauthIssuer.resolvePublicBaseUrl({
    protocol: req.protocol,
    host: req.get('host') || undefined,
  });
}

export function extractBearerOnly(req: Request): string {
  // Explicitly ignore any Cookie header on /mcp and /oauth endpoints.
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new OAuthEnrollmentError('OAuth 2.1 Bearer token is required in Authorization header.', 401, 'missing_token');
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new OAuthEnrollmentError('Empty Bearer token.', 401, 'invalid_token');
  }
  return token;
}

export function buildAuthorizeFormActionCsp(redirectUri?: string): string {
  let extra = '';
  if (redirectUri) {
    try {
      const proto = new URL(redirectUri).protocol;
      if (ALLOWED_NATIVE_REDIRECT_SCHEMES.has(proto)) {
        extra = ` ${proto}`;
      }
    } catch {
      /* ignore */
    }
  }
  return `form-action 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*${extra}`;
}

export function isAllLoopbackRedirects(redirectUris?: readonly string[]): boolean {
  if (!redirectUris || redirectUris.length === 0) return false;
  return redirectUris.every(uri => {
    try {
      return isLoopbackHttpUrl(new URL(uri));
    } catch {
      return false;
    }
  });
}

export function walletConnectAppName(client: RegisteredOAuthClient, redirectUri: string): string {
  const verifiedHost = formatRedirectHost(client.verifiedOrigin);
  if (verifiedHost) return `${client.displayName} (${verifiedHost})`;
  const redirectHost = formatRedirectHost(redirectUri);
  return redirectHost ? `${client.displayName} (unverified · ${redirectHost})` : `${client.displayName} (unverified)`;
}

export function parseCookieHeader(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

export function isSecureCookieRequest(req: Request, production: boolean): boolean {
  return production || req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
}

function writeUpgradeConfirmCookie(
  res: Response,
  transactionId: string,
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): void {
  const parts = [
    `${OAUTH_UPGRADE_CONFIRM_COOKIE}=${value}`,
    `Path=/oauth/authorize/${encodeURIComponent(transactionId)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function setUpgradeConfirmCookie(
  res: Response,
  transactionId: string,
  browserNonce: string,
  secure: boolean,
): void {
  writeUpgradeConfirmCookie(res, transactionId, encodeURIComponent(browserNonce), 600, secure);
}

export function clearUpgradeConfirmCookie(res: Response, transactionId: string, secure: boolean): void {
  writeUpgradeConfirmCookie(res, transactionId, '', 0, secure);
}

export function sendOAuthHtmlError(res: Response, status: number, params: { title: string; message: string }) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', OAUTH_STATIC_HTML_CSP);
  return res.status(status).type('html').send(renderOAuthErrorHtml(params));
}

export function formatInsufficientScopeWwwAuthenticate(
  metaUrl: string,
  requiredScope: string | undefined,
  description: string,
  order: 'standard' | 'openai' = 'standard',
): string {
  const safeScope = requiredScope ? requiredScope.replace(/["\\\r\n]/g, '') : '';
  const safeDesc = description
    .replace(/["\\\r\n]/g, ' ')
    .trim()
    .slice(0, 240);
  const scopeAttr = safeScope ? `, scope="${safeScope}"` : '';
  const descAttr = safeDesc ? `, error_description="${safeDesc}"` : '';
  if (order === 'openai') {
    return `Bearer resource_metadata="${metaUrl}", error="insufficient_scope"${scopeAttr}${descAttr}`;
  }
  return `Bearer error="insufficient_scope"${scopeAttr}, resource_metadata="${metaUrl}"${descAttr}`;
}

export function buildChatGptInsufficientScopeReply(
  error: unknown,
  connectorEntry: Pick<ConnectorRegistrationEntry, 'verifiedOrigin'>,
  registeredClient: Pick<RegisteredOAuthClient, 'registrationKind' | 'verifiedOrigin'> | undefined,
  baseUrl: string,
): Record<string, unknown> | undefined {
  if (
    !(error instanceof MemoryMcpError) ||
    error.code !== 'INSUFFICIENT_SCOPE' ||
    (connectorEntry.verifiedOrigin !== 'https://chatgpt.com' &&
      !(registeredClient?.registrationKind === 'cimd' && registeredClient.verifiedOrigin === 'https://chatgpt.com'))
  ) {
    return undefined;
  }
  const metaUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
  return {
    isError: true,
    content: [{ type: 'text', text: error.message }],
    _meta: {
      'mcp/www_authenticate': [
        formatInsufficientScopeWwwAuthenticate(metaUrl, error.requiredScope, error.message, 'openai'),
      ],
    },
  };
}

function setOAuthCorsHeaders(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  res.setHeader('Access-Control-Max-Age', '600');
}

function browserWantsJson(req: Request): boolean {
  return (
    req.query.format === 'json' ||
    (typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('application/json') &&
      !req.headers.accept.includes('text/html'))
  );
}

function createMcpRateLimiter(): (key: string, limit?: number) => void {
  const buckets = new Map<string, { count: number; until: number }>();
  return (key: string, limit = 120) => {
    const now = Date.now();
    if (buckets.size >= 10_000) {
      for (const [k, v] of buckets) {
        if (v.until <= now) buckets.delete(k);
      }
      while (buckets.size >= 10_000) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + 60_000 };
      buckets.set(key, bucket);
    }
    if (++bucket.count > limit) {
      throw new OAuthEnrollmentError('MCP rate limit exceeded.', 429, 'rate_limited');
    }
  };
}

function isAllowedMcpOrigin(
  reqOrigin: string,
  production: boolean,
  customCheck?: (origin: string) => boolean,
): boolean {
  const trimmed = reqOrigin.trim();
  if (!trimmed || trimmed === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.origin !== trimmed) return false;
  if (customCheck?.(trimmed)) return true;
  if (MCP_TRUSTED_BROWSER_ORIGINS.has(trimmed)) return true;
  return (
    !production && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)
  );
}

function createMcpCorsAndOriginChecker(
  production: boolean,
  customCheck?: (origin: string) => boolean,
): (req: Request, res: Response) => boolean {
  return (req, res) => {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Mcp-Session-Id, WWW-Authenticate, Retry-After, MCP-Protocol-Version',
    );
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Cache-Control', 'private, no-store');
    const reqOrigin = req.headers.origin;
    if (typeof reqOrigin === 'string') {
      res.setHeader('Vary', 'Origin');
      if (!isAllowedMcpOrigin(reqOrigin, production, customCheck)) {
        return false;
      }
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    }
    return true;
  };
}

function createMcpErrorResponder(
  applyMcpCorsAndCheckOrigin: (req: Request, res: Response) => boolean,
): (req: Request, res: Response, err: unknown, baseUrl: string, fallbackMessage?: string) => Response {
  return (req, res, err, baseUrl, fallbackMessage = 'MCP execution failed.') => {
    applyMcpCorsAndCheckOrigin(req, res);
    const metaUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
    if (err instanceof MemoryMcpError && err.code === 'INSUFFICIENT_SCOPE') {
      res.setHeader(
        'WWW-Authenticate',
        formatInsufficientScopeWwwAuthenticate(metaUrl, err.requiredScope, err.message, 'standard'),
      );
      return res.status(403).json({
        error: 'insufficient_scope',
        error_description: err.message,
        ...(err.requiredScope ? { scope: err.requiredScope } : {}),
      });
    }
    if (err instanceof OAuthEnrollmentError || err instanceof MemoryMcpError) {
      if (err.status === 401) {
        res.setHeader(
          'WWW-Authenticate',
          err.code === 'missing_token'
            ? `Bearer resource_metadata="${metaUrl}", scope="memory:read"`
            : `Bearer error="invalid_token", resource_metadata="${metaUrl}", scope="memory:read"`,
        );
      }
      return res.status(err.status).json({
        error: err.code === 'missing_token' ? 'invalid_token' : err.code,
        error_description: err.message,
      });
    }
    return res.status(500).json({
      error: 'mcp_error',
      error_description: err instanceof Error ? err.message : fallbackMessage,
    });
  };
}

function createMcpJsonMiddleware(
  applyMcpCorsAndCheckOrigin: (req: Request, res: Response) => boolean,
): express.RequestHandler {
  const parseMcpJson = express.json({ limit: '2mb' });
  return (req: Request, res: Response, next: NextFunction) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    parseMcpJson(req, res, err => {
      if (!err) return next();
      applyMcpCorsAndCheckOrigin(req, res);
      const errObj = err as { status?: number; statusCode?: number; type?: string };
      const tooLarge = errObj.status === 413 || errObj.statusCode === 413 || errObj.type === 'entity.too.large';
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'payload_too_large' : 'invalid_json',
        error_description: tooLarge ? 'Request payload exceeds 2 MiB limit.' : 'Malformed JSON request body.',
      });
    });
  };
}

export interface McpHttpContext {
  checkMcpRateLimit: (key: string, limit?: number) => void;
  setOAuthCorsHeaders: (res: Response) => void;
  browserWantsJson: (req: Request) => boolean;
  assertBrowserOrigin: (req: Request) => void;
  applyMcpCorsAndCheckOrigin: (req: Request, res: Response) => boolean;
  sendMcpErrorResponse: (
    req: Request,
    res: Response,
    err: unknown,
    baseUrl: string,
    fallbackMessage?: string,
  ) => Response;
  mcpJsonMiddleware: express.RequestHandler;
  recordLegacyHit: (
    entry: Pick<ConnectorRegistrationEntry, 'entryId' | 'ownerDid' | 'clientId'> | undefined,
    routeKind: LegacyMcpUrlRouteKind,
  ) => void;
}

export function createMcpHttpContext(
  options: RemoteMcpRouterOptions,
  registry: RemoteMcpBridgeRegistry,
): McpHttpContext {
  const syntheticActorSet = new Set(
    (options.syntheticSmokeActors ?? (process.env.BRIAND_SYNTHETIC_SMOKE_ACTORS || '').split(/[\s,]+/))
      .map(s => s.trim())
      .filter(Boolean),
  );
  // Classify traffic as synthetic ONLY for positively authenticated, explicitly allowlisted actors.
  // Never trust HTTP headers, User-Agent, query params, or connector displayName.
  const classifyLegacyTraffic = (
    entry?: Pick<ConnectorRegistrationEntry, 'ownerDid' | 'clientId'>,
  ): LegacyMcpTrafficClass => {
    if (!entry) return 'real';
    return syntheticActorSet.has(entry.ownerDid) || syntheticActorSet.has(entry.clientId) ? 'synthetic' : 'real';
  };
  const recordLegacyHit = (
    entry: Pick<ConnectorRegistrationEntry, 'entryId' | 'ownerDid' | 'clientId'> | undefined,
    routeKind: LegacyMcpUrlRouteKind,
  ) => {
    registry.staging.recordLegacyUrlUsage(entry?.entryId || 'unauthenticated', routeKind, classifyLegacyTraffic(entry));
  };

  const assertBrowserOrigin = (req: Request): void => {
    const reqOrigin = req.headers.origin;
    if (reqOrigin !== undefined) {
      if (options.isAllowedOrigin && !options.isAllowedOrigin(reqOrigin)) {
        throw new OAuthEnrollmentError('Request origin is not allowed.', 403, 'access_denied');
      }
    } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('sec-fetch-site') === 'cross-site') {
      throw new OAuthEnrollmentError('Request origin is not allowed.', 403, 'access_denied');
    }
  };

  const applyMcpCorsAndCheckOrigin = createMcpCorsAndOriginChecker(
    options.oauthIssuer.production,
    options.isAllowedOrigin,
  );

  return {
    checkMcpRateLimit: createMcpRateLimiter(),
    setOAuthCorsHeaders,
    browserWantsJson,
    assertBrowserOrigin,
    applyMcpCorsAndCheckOrigin,
    sendMcpErrorResponse: createMcpErrorResponder(applyMcpCorsAndCheckOrigin),
    mcpJsonMiddleware: createMcpJsonMiddleware(applyMcpCorsAndCheckOrigin),
    recordLegacyHit,
  };
}
