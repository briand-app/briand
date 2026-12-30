import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { BRIAND_AGENT_SKILL_MD } from '../../shared/src/briand-skill.js';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { decodeBase64Url } from '../../shared/src/confidential-channel.js';
import { MAX_MCP_RPC_BODY_BYTES } from '../../shared/src/confidential-mcp.js';
import type { EnclavePeerNotifyRequest } from '../../shared/src/enclave-ha.js';
import {
  createEnclavePeerHttpServer,
  listenEnclaveServer,
  readJsonBody as sharedReadJsonBody,
  readRawBody as sharedReadRawBody,
  sendJson as sharedSendJson,
  setPublicSecurityHeaders,
} from '../../shared/src/enclave-ha-http.js';
import { buildMcpServerCard } from '../../shared/src/oauth-mcp.js';
import { extractOAuthClientIdFromHeaders } from '../../shared/src/oauth-mcp-node.js';
import { FixedWindowRateLimiter } from '../../shared/src/rate-limit.js';
import type { McpIngressOAuthStore } from './oauth-store.js';
import { sealPeerStateForReplica } from './peer-sync.js';
import { McpIngressError, createMcpIngressError, type McpIngressAttestationVerifier } from './types.js';
import type { WorkerTunnelClient } from './worker-tunnel.js';

const MAX_OAUTH_BODY_BYTES = 64 * 1024;
const MAX_ATTESTATION_BODY_BYTES = 1024 * 1024;
const DEFAULT_HTTPS_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_HTTPS_REQUEST_TIMEOUT_MS = 35_000;
const DEFAULT_HTTPS_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_HTTPS_MAX_CONNECTIONS = 256;
// `content-type` is intentionally omitted here so `sendJson` owns canonical JSON `Content-Type` without conflicts.
const SAFE_FORWARD_HEADERS = new Set(['mcp-session-id', 'mcp-protocol-version', 'www-authenticate', 'retry-after']);
const TRUSTED_MCP_ORIGINS = new Set([
  'https://briand.app',
  'https://www.briand.app',
  'https://private.briand.app',
  'https://claude.ai',
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://gemini.google.com',
  'https://grok.com',
  'https://x.ai',
  'https://inspector.modelcontextprotocol.io',
]);

export interface McpIngressPublicServerOptions {
  store: McpIngressOAuthStore;
  workerTunnel: Pick<WorkerTunnelClient, 'sendMcpRpc'>;
  nodeId: string;
  pkIngress: string;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  nowMs?: () => number;
  rateLimits?: {
    perConnectorPerMin?: number;
    perWorkspacePerMin?: number;
    perIpMcpPerMin?: number;
    perIpOAuthPerMin?: number;
    perIpAttestationPerMin?: number;
    globalAttestationPerMin?: number;
    maxConcurrentAttestations?: number;
  };
  serverTimeouts?: {
    headersTimeoutMs?: number;
    requestTimeoutMs?: number;
    keepAliveTimeoutMs?: number;
    maxConnections?: number;
  };
}

export interface McpIngressPeerServerOptions {
  store: McpIngressOAuthStore;
  verifier: McpIngressAttestationVerifier;
  localPrivateKey: CryptoKey;
  localPublicKeyBase64Url: string;
  sessionId: string;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  onPeerNotify?: (opts?: EnclavePeerNotifyRequest) => Promise<boolean | void>;
  nowMs?: () => number;
}

const createPublicBodyError = (msg: string, code: string, status: number) =>
  new McpIngressError(msg, code, status, 'invalid_request');

function sendPublicJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  opts?: { cacheControl?: string; closeConnection?: boolean; isPublic?: boolean },
): void {
  sharedSendJson(res, status, body, {
    cacheControl: opts?.cacheControl ?? 'no-store',
    closeConnection: opts?.closeConnection,
    securityHeaders: opts?.isPublic !== false,
  });
}

const endNoContent = (res: ServerResponse): void => {
  setPublicSecurityHeaders(res);
  res.writeHead(204).end();
};

const readRawBody = (req: IncomingMessage, maxBytes: number): Promise<Buffer> =>
  sharedReadRawBody(req, maxBytes, createPublicBodyError);

const readJsonObject = <T = Record<string, unknown>>(req: IncomingMessage, maxBytes: number): Promise<T> =>
  sharedReadJsonBody<T>(req, maxBytes, createPublicBodyError);

async function readOAuthFormOrJson(req: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readRawBody(req, MAX_OAUTH_BODY_BYTES);
  const text = raw.toString('utf8');
  if (
    String(req.headers['content-type'] ?? '')
      .toLowerCase()
      .includes('application/x-www-form-urlencoded')
  ) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return Object.fromEntries(
      Object.entries(parsed).filter(([, v]) => typeof v === 'string') as Array<[string, string]>,
    );
  } catch {
    throw new McpIngressError('Malformed OAuth request body.', 'INVALID_REQUEST', 400, 'invalid_request');
  }
}

function extractBearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() || undefined;
}

function setPublicCors(res: ServerResponse, methods = 'GET, POST, OPTIONS'): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
  res.setHeader('Access-Control-Max-Age', '600');
}

function applyConsentCors(req: IncomingMessage, res: ServerResponse, privateWebOrigin: string): boolean {
  res.setHeader('Access-Control-Allow-Origin', privateWebOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
  res.setHeader('Access-Control-Max-Age', '600');
  return req.headers.origin === undefined || req.headers.origin === privateWebOrigin;
}

function applyMcpCors(req: IncomingMessage, res: ServerResponse, privateWebOrigin: string): boolean {
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate, Retry-After, MCP-Protocol-Version');
  res.setHeader('Access-Control-Max-Age', '600');
  const origin = req.headers.origin;
  if (typeof origin !== 'string') return true;
  res.setHeader('Vary', 'Origin');
  if (origin !== privateWebOrigin && !TRUSTED_MCP_ORIGINS.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}

function sanitizePublicErrorDescription(err: McpIngressError): string {
  if (err.status < 500) return err.message;
  if (err.code === 'ATTESTATION_BUSY') return 'Attestation service busy';
  if (err.status === 503) return 'Service temporarily unavailable.';
  if (err.status === 502 || err.status === 504) return 'Upstream confidential worker unavailable.';
  return 'Internal MCP Front Door error.';
}

/** Public HTTPS `:443` request handler for OAuth 2.1, MCP proxy, Server Card, SKILL.md, and `/attestation`. */
export function createMcpIngressPublicHandler(
  options: McpIngressPublicServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { store, workerTunnel, nodeId, pkIngress } = options;
  const now = options.nowMs ?? (() => Date.now());
  // Separate limiters isolate authenticated connector/workspace quotas from unauthenticated IP floods.
  const unauthLimiter = new FixedWindowRateLimiter({
    windowMs: 60_000,
    maxEntries: 16_384,
    evictOldestOnFull: true,
    now,
  });
  const authLimiter = new FixedWindowRateLimiter({
    windowMs: 60_000,
    maxEntries: 16_384,
    evictOldestOnFull: true,
    now,
  });
  const lim = {
    conn: options.rateLimits?.perConnectorPerMin ?? 120,
    ws: options.rateLimits?.perWorkspacePerMin ?? 300,
    mcpIp: options.rateLimits?.perIpMcpPerMin ?? 120,
    oauth: options.rateLimits?.perIpOAuthPerMin ?? 60,
    attest: options.rateLimits?.perIpAttestationPerMin ?? 20,
    attestGlobal: options.rateLimits?.globalAttestationPerMin ?? 60,
    maxConcurrentAttestations: Math.max(1, options.rateLimits?.maxConcurrentAttestations ?? 2),
  };
  let inFlightAttestations = 0;
  const resourceMetaUrl = `${store.issuerUrl}/.well-known/oauth-protected-resource`;
  const clientIp = (req: IncomingMessage) => req.socket?.remoteAddress || 'unknown';
  const checkLimit = (limiter: FixedWindowRateLimiter, key: string, limit: number, res: ServerResponse) => {
    const r = limiter.check(key, limit);
    if (!r.allowed) {
      res.setHeader('Retry-After', String(r.retryAfterSeconds ?? 1));
      throw new McpIngressError('Rate limit exceeded.', 'RATE_LIMITED', 429, 'rate_limited');
    }
  };
  const serverCard = buildMcpServerCard(store.issuerUrl, {
    title: 'Briand Private',
    description:
      'Confidential Intel TDX personal AI memory, encrypted Enbox collections, and wallet-connected personal apps with owner approval on every write.',
    websiteUrl: 'https://private.briand.app',
    resourceUrl: store.resourceUrl,
    includeIcons: false,
  });

  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    let path = '/';
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? '/', store.issuerUrl);
      } catch (urlErr) {
        if (urlErr instanceof TypeError || urlErr instanceof URIError) {
          throw new McpIngressError('Invalid request URL', 'INVALID_REQUEST', 400, 'invalid_request');
        }
        throw urlErr;
      }
      path = url.pathname;

      // Public GET/OPTIONS discovery, JWKS, Server Card, Agent Skill, and /attestation
      if (
        path === '/.well-known/oauth-protected-resource' ||
        path === '/.well-known/oauth-protected-resource/mcp' ||
        path === '/.well-known/oauth-authorization-server' ||
        path === '/.well-known/openid-configuration' ||
        path === '/oauth/jwks' ||
        path === '/mcp/server-card' ||
        path === '/.well-known/mcp/server-card.json' ||
        path === '/mcp/skill/SKILL.md' ||
        path === '/attestation'
      ) {
        setPublicCors(res, 'GET, OPTIONS');
        if (method === 'OPTIONS') return endNoContent(res);
        if (method === 'GET') {
          if (path.startsWith('/.well-known/oauth-protected-resource')) {
            return sendPublicJson(res, 200, store.getProtectedResourceMetadata());
          }
          if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration') {
            return sendPublicJson(res, 200, store.getAuthorizationServerMetadata());
          }
          if (path === '/oauth/jwks') {
            return sendPublicJson(res, 200, store.getJwks(), { cacheControl: 'public, max-age=300' });
          }
          if (path === '/mcp/server-card' || path === '/.well-known/mcp/server-card.json') {
            return sendPublicJson(res, 200, serverCard, { cacheControl: 'public, max-age=3600' });
          }
          if (path === '/mcp/skill/SKILL.md') {
            setPublicSecurityHeaders(res, 'public, max-age=3600');
            res.writeHead(200, {
              'Content-Type': 'text/markdown; charset=utf-8',
              'Content-Disposition': 'inline; filename="SKILL.md"',
              'Content-Length': Buffer.byteLength(BRIAND_AGENT_SKILL_MD),
            });
            res.end(BRIAND_AGENT_SKILL_MD);
            return;
          }
          checkLimit(unauthLimiter, `attest:${clientIp(req)}`, lim.attest, res);
          checkLimit(unauthLimiter, 'attest:global', lim.attestGlobal, res);
          const challengeParam = url.searchParams.get('challenge')?.trim();
          const pkParam = url.searchParams.get('pk')?.trim();
          let challenge: string;
          let auditorPk: string;
          try {
            challenge = challengeParam
              ? (decodeBase64Url(challengeParam, 32), challengeParam)
              : randomBytes(32).toString('base64url');
            auditorPk = pkParam ? (decodeBase64Url(pkParam, 32), pkParam) : pkIngress;
          } catch {
            throw new McpIngressError('challenge and pk must be 32-byte base64url.', 'INVALID_REQUEST', 400);
          }
          if (inFlightAttestations >= lim.maxConcurrentAttestations) {
            res.setHeader('Retry-After', '2');
            throw new McpIngressError('Attestation service busy', 'ATTESTATION_BUSY', 503, 'temporarily_unavailable');
          }
          inFlightAttestations += 1;
          let evidence: AttestationEvidenceBundle;
          let tlsCertSha256: string | null;
          let effectiveChallenge: string;
          try {
            tlsCertSha256 = store.tlsStore.getCertSha256() ?? null;
            effectiveChallenge = createHash('sha256')
              .update(`briand-mcp-ingress-attestation-v1\0${challenge}\0${tlsCertSha256 ?? 'none'}`, 'utf8')
              .digest('base64url');
            evidence = await options.generateSelfBundle({
              challengeB: effectiveChallenge,
              pkB: auditorPk,
              sessionId: nodeId,
            });
          } finally {
            inFlightAttestations -= 1;
          }
          return sendPublicJson(res, 200, {
            domain: store.mcpDomain,
            nodeId,
            pkIngress,
            tlsCertSha256,
            challenge,
            effectiveChallenge,
            auditorPk,
            evidence,
          });
        }
      }

      // OAuth 2.1 DCR / CIMD Registration
      if (path === '/oauth/register') {
        setPublicCors(res, 'POST, OPTIONS');
        if (method === 'OPTIONS') return endNoContent(res);
        if (method === 'POST') {
          checkLimit(unauthLimiter, `reg:${clientIp(req)}`, lim.oauth, res);
          const body = await readJsonObject<Record<string, unknown>>(req, MAX_OAUTH_BODY_BYTES);
          const reg =
            typeof body.metadata_url === 'string' && body.metadata_url.trim()
              ? await store.registerCimdClient(body.metadata_url.trim())
              : await store.registerDcrClient({
                  client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
                  client_uri: typeof body.client_uri === 'string' ? body.client_uri : undefined,
                  redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [],
                });
          return sendPublicJson(res, 201, {
            client_id: reg.clientId,
            client_name: reg.clientName,
            ...(reg.clientUri ? { client_uri: reg.clientUri } : {}),
            verified_origin: reg.verifiedOrigin ?? null,
            redirect_uris: reg.redirectUris,
            registration_kind: reg.registrationKind,
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
          });
        }
      }

      // OAuth 2.1 Authorize Redirect -> private.briand.app Consent Handoff
      if (path === '/oauth/authorize' && method === 'GET') {
        checkLimit(unauthLimiter, `authz:${clientIp(req)}`, lim.oauth, res);
        const created = await store.createAuthorizeTransaction({
          responseType: url.searchParams.get('response_type') ?? '',
          clientId: url.searchParams.get('client_id') ?? '',
          redirectUri: url.searchParams.get('redirect_uri') ?? '',
          codeChallenge: url.searchParams.get('code_challenge') ?? '',
          codeChallengeMethod: url.searchParams.get('code_challenge_method') ?? '',
          resource: url.searchParams.get('resource') ?? undefined,
          scope: url.searchParams.get('scope') ?? undefined,
          state: url.searchParams.get('state') ?? undefined,
        });
        setPublicSecurityHeaders(res);
        res.writeHead(302, { Location: created.redirectToPrivateWeb }).end();
        return;
      }

      // Consent Handoff API (strict CORS = privateWebOrigin + Bearer <consentToken> + rate limit)
      const txMatch = /^\/oauth\/authorize\/([^/]+)(?:\/(approve|decline))?$/.exec(path);
      if (txMatch) {
        if (!applyConsentCors(req, res, store.privateWebOrigin)) {
          return sendPublicJson(res, 403, {
            error: 'access_denied',
            error_description: 'Origin not allowed for OAuth consent.',
          });
        }
        if (method === 'OPTIONS') return endNoContent(res);
        checkLimit(unauthLimiter, `consent:${clientIp(req)}`, lim.oauth, res);
        let txId: string;
        try {
          txId = decodeURIComponent(txMatch[1]!);
        } catch {
          throw new McpIngressError('Malformed transactionId.', 'INVALID_REQUEST', 400, 'invalid_request');
        }
        const action = txMatch[2];
        const consentToken = extractBearer(req) ?? '';
        if (!action && method === 'GET') {
          return sendPublicJson(res, 200, await store.getAuthorizeTransaction(txId, consentToken, pkIngress));
        }
        if (action === 'approve' && method === 'POST') {
          const body = await readJsonObject<{ approval: unknown; evidence: AttestationEvidenceBundle }>(
            req,
            MAX_ATTESTATION_BODY_BYTES,
          );
          return sendPublicJson(
            res,
            200,
            await store.approveAuthorizeTransaction({
              txId,
              consentToken,
              approval: body.approval,
              evidence: body.evidence,
            }),
          );
        }
        if (action === 'decline' && method === 'POST') {
          await readRawBody(req, MAX_OAUTH_BODY_BYTES);
          return sendPublicJson(res, 200, await store.declineAuthorizeTransaction({ txId, consentToken }));
        }
      }

      // OAuth 2.1 Token & Revocation
      if (path === '/oauth/token' || path === '/oauth/revoke') {
        setPublicCors(res, 'POST, OPTIONS');
        if (method === 'OPTIONS') return endNoContent(res);
        if (method === 'POST') {
          checkLimit(unauthLimiter, `${path}:${clientIp(req)}`, lim.oauth, res);
          const body = await readOAuthFormOrJson(req);
          if (path === '/oauth/revoke') {
            await store.revokeToken(body.token ?? '');
            return sendPublicJson(res, 200, {});
          }
          const clientId = extractOAuthClientIdFromHeaders(req.headers.authorization, body.client_id);
          if (body.grant_type === 'authorization_code') {
            return sendPublicJson(
              res,
              200,
              await store.exchangeAuthorizationCode({
                code: body.code ?? '',
                clientId,
                redirectUri: body.redirect_uri ?? '',
                codeVerifier: body.code_verifier ?? '',
                resource: body.resource,
              }),
            );
          }
          if (body.grant_type === 'refresh_token') {
            return sendPublicJson(
              res,
              200,
              await store.rotateRefreshToken({
                refreshToken: body.refresh_token ?? '',
                clientId,
                resource: body.resource,
                ...(body.scope ? { scope: body.scope } : {}),
              }),
            );
          }
          throw new McpIngressError('Unsupported grant_type.', 'UNSUPPORTED_GRANT_TYPE', 400, 'unsupported_grant_type');
        }
      }

      // MCP Streamable HTTP Endpoint (/mcp)
      if (path === '/mcp') {
        if (!applyMcpCors(req, res, store.privateWebOrigin)) {
          return sendPublicJson(res, 403, {
            error: 'invalid_origin',
            error_description: 'Request Origin is not allowed.',
          });
        }
        if (method === 'OPTIONS' || method === 'DELETE') return endNoContent(res);
        if (method === 'GET') {
          res.setHeader('Allow', 'POST, DELETE, OPTIONS');
          return sendPublicJson(res, 405, {
            error: 'method_not_allowed',
            error_description: 'Use POST /mcp for JSON-RPC requests.',
          });
        }
        if (method === 'POST') {
          if (!store.isAcceptingRequests()) {
            throw new McpIngressError('MCP Front Door replica is not active.', 'NOT_ACTIVE_LEADER', 503);
          }
          // Pre-auth per-IP rate limit before JWT verification or worker dispatch.
          checkLimit(unauthLimiter, `mcp-ip:${clientIp(req)}`, lim.mcpIp, res);
          const bearer = extractBearer(req);
          if (!bearer) {
            res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${resourceMetaUrl}"`);
            return sendPublicJson(res, 401, {
              error: 'invalid_token',
              error_description: 'Bearer access token is required.',
            });
          }
          let grant;
          try {
            grant = store.verifyAccessToken(bearer);
          } catch (err) {
            res.setHeader('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${resourceMetaUrl}"`);
            return sendPublicJson(res, 401, {
              error: 'invalid_token',
              error_description: err instanceof Error ? err.message : 'Invalid access token.',
            });
          }
          checkLimit(authLimiter, `conn:${grant.entryId}`, lim.conn, res);
          checkLimit(authLimiter, `ws:${grant.workspaceId}`, lim.ws, res);
          const raw = await readRawBody(req, MAX_MCP_RPC_BODY_BYTES);
          let body: unknown;
          try {
            body = JSON.parse(raw.toString('utf8'));
          } catch {
            return sendPublicJson(res, 400, { error: 'invalid_json', error_description: 'Malformed JSON-RPC body.' });
          }
          const protocolVersion =
            typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'] : undefined;
          const workerRes = await workerTunnel.sendMcpRpc({
            workspaceId: grant.workspaceId,
            accountId: grant.accountId,
            payload: {
              requestId: `req_${randomUUID()}`,
              entryId: grant.entryId,
              grantGeneration: grant.grantGeneration,
              clientId: grant.clientId,
              scope: grant.scope,
              sub: grant.sub,
              ...(protocolVersion ? { mcpProtocolVersion: protocolVersion } : {}),
              method: 'POST',
              body,
            },
          });
          if (workerRes.connectorRevoked) {
            await store.revokeGrantFamily(grant.grantFamilyId, grant.jti, grant.exp).catch(() => {});
            res.setHeader('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${resourceMetaUrl}"`);
            return sendPublicJson(res, 401, {
              error: 'invalid_token',
              error_description: 'Connector authorization revoked by owner.',
            });
          }
          if (workerRes.headers) {
            for (const [k, v] of Object.entries(workerRes.headers)) {
              if (SAFE_FORWARD_HEADERS.has(k.toLowerCase())) res.setHeader(k, v);
            }
          }
          if (workerRes.body === undefined || workerRes.status === 204) {
            setPublicSecurityHeaders(res);
            res.writeHead(workerRes.status).end();
            return;
          }
          return sendPublicJson(res, workerRes.status, workerRes.body);
        }
      }

      sendPublicJson(res, 404, { error: 'not_found', error_description: 'Endpoint not found.' });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof McpIngressError) {
        if (err.status === 401 && path === '/mcp') {
          res.setHeader('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${resourceMetaUrl}"`);
        }
        return sendPublicJson(
          res,
          err.status,
          {
            error: err.oauthError ?? err.code.toLowerCase(),
            code: err.code,
            error_description: sanitizePublicErrorDescription(err),
          },
          {
            closeConnection: err.status === 413 || (err.status === 503 && err.code === 'NOT_ACTIVE_LEADER'),
          },
        );
      }
      sendPublicJson(res, 500, { error: 'server_error', error_description: 'Internal MCP Front Door error.' });
    }
  };
}

export function createMcpIngressHttpsServer(
  options: McpIngressPublicServerOptions,
  sharedHandler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): HttpsServer {
  const server = createHttpsServer(
    { minVersion: 'TLSv1.3', SNICallback: (servername, cb) => options.store.tlsStore.sniCallback(servername, cb) },
    sharedHandler ?? createMcpIngressPublicHandler(options),
  );
  server.headersTimeout = options.serverTimeouts?.headersTimeoutMs ?? DEFAULT_HTTPS_HEADERS_TIMEOUT_MS;
  server.requestTimeout = options.serverTimeouts?.requestTimeoutMs ?? DEFAULT_HTTPS_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = options.serverTimeouts?.keepAliveTimeoutMs ?? DEFAULT_HTTPS_KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = options.serverTimeouts?.maxConnections ?? DEFAULT_HTTPS_MAX_CONNECTIONS;
  return server;
}

/** Shared HTTP handler for VPC/GCP External Passthrough NLB health probes (`:8445`). Never serves user data. */
export function createMcpIngressHealthHandler(
  store: McpIngressOAuthStore,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    if ((req.method ?? 'GET').toUpperCase() === 'GET' && (req.url ?? '/').split('?')[0] === '/healthz') {
      const active = store.isAcceptingRequests();
      const tlsReady = store.tlsStore.hasValidCert();
      const ok = active && tlsReady;
      return sendPublicJson(
        res,
        ok ? 200 : 503,
        {
          ok,
          role: store.getRole(),
          tlsReady,
          clusterEpoch: store.getClusterEpoch(),
          stateRevision: store.getStateRevision(),
          ...(ok ? {} : { code: !active ? 'NOT_ACTIVE_LEADER' : 'TLS_NOT_READY' }),
        },
        { closeConnection: !ok, isPublic: false },
      );
    }
    sendPublicJson(res, 404, { ok: false, error: 'Not found.' }, { isPublic: false });
  };
}

export function createMcpIngressHealthServer(
  store: McpIngressOAuthStore,
  sharedHandler?: (req: IncomingMessage, res: ServerResponse) => void,
): HttpServer {
  const server = createHttpServer(sharedHandler ?? createMcpIngressHealthHandler(store));
  server.headersTimeout = DEFAULT_HTTPS_HEADERS_TIMEOUT_MS;
  server.requestTimeout = DEFAULT_HTTPS_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_HTTPS_KEEP_ALIVE_TIMEOUT_MS;
  return server;
}

/** VPC-only peer-to-peer HA sync server (`:9444`). */
export function createMcpIngressPeerServer(options: McpIngressPeerServerOptions): HttpServer {
  const { store } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  return createEnclavePeerHttpServer({
    pathPrefix: '/mi/v1/peer',
    maxAttestationBodyBytes: MAX_ATTESTATION_BODY_BYTES,
    getHealth: () => ({
      ok: true,
      zone: store.zone,
      role: store.isActiveLeader() ? 'active' : 'backup',
      clusterEpoch: store.getClusterEpoch(),
      stateRevision: store.getStateRevision(),
      pkIngress: options.localPublicKeyBase64Url,
      tlsReady: store.tlsStore.hasValidCert(),
    }),
    isServingActive: () => store.isActiveLeader(),
    getNotifyState: () => ({
      role: store.getRole(),
      clusterEpoch: store.getClusterEpoch(),
      stateRevision: store.getStateRevision(),
    }),
    issueChallenge: () => store.issuePeerChallenge(),
    handleHandoff: async (body: {
      challengeB: string;
      replacementEvidence: AttestationEvidenceBundle;
      senderChallengeB: string;
    }) => {
      if (!store.isActiveLeader()) {
        throw new McpIngressError('Backup peer cannot serve handoff.', 'NOT_ACTIVE_LEADER', 503);
      }
      store.consumePeerChallenge(body.challengeB);
      let senderEvidence: AttestationEvidenceBundle | undefined;
      const packet = await sealPeerStateForReplica({
        state: store.exportPeerState(),
        recipientEvidence: body.replacementEvidence,
        expectedChallengeB: body.challengeB,
        verifier: options.verifier,
        referenceTimeSeconds: Math.floor(nowMs() / 1000),
        prepareSenderAuth: async () => {
          senderEvidence = await options.generateSelfBundle({
            challengeB: body.senderChallengeB,
            pkB: body.replacementEvidence.pkW,
            sessionId: options.sessionId,
          });
          return {
            senderPrivateKey: options.localPrivateKey,
            senderPublicKeyBase64Url: options.localPublicKeyBase64Url,
            senderQuoteHash: createHash('sha256').update(Buffer.from(senderEvidence.quote, 'base64url')).digest('hex'),
            senderChallengeB: body.senderChallengeB,
          };
        },
      });
      return { packet, senderEvidence };
    },
    onPeerNotify: options.onPeerNotify,
    isDomainError: (err): err is McpIngressError => err instanceof McpIngressError,
    createError: createMcpIngressError,
    fallbackErrorMessage: 'Peer request failed.',
  });
}

export function listenServer(
  server: HttpServer | HttpsServer,
  opts: { host: string; port: number; privateOnly?: boolean; allowLoopback?: boolean },
): Promise<{ host: string; port: number }> {
  return listenEnclaveServer(server, { ...opts, createError: createMcpIngressError });
}
