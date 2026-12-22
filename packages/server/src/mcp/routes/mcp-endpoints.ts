import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import type express from 'express';
import type { Request, Response } from 'express';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { listVisibleMcpTools } from '../mcp-server.js';
import { CANONICAL_MCP_TOOL_NAMES } from '../tool-contracts.js';
import { buildClaudeDesktopBundleZip } from './bundles.js';
import type { McpRequestDispatcher } from './mcp-dispatch.js';
import { buildOpenApiSpecForConnector, buildPublicOpenApiSpec } from './openapi.js';
import type { RemoteMcpBridgeRegistry, RemoteMcpRouterOptions } from './registry.js';
import { buildMcpServerCard, extractBearerOnly, type McpHttpContext, resolveSafeBaseUrl } from './shared.js';

interface McpEndpointsDeps {
  options: RemoteMcpRouterOptions;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  http: McpHttpContext;
  dispatchMcpRequest: McpRequestDispatcher;
}

function sendDesktopBundleZip(res: Response, ext: 'dxt' | 'mcpb', zipBuf: Buffer): Response {
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="briand.${ext}"`);
  res.setHeader('Content-Length', String(zipBuf.length));
  return res.status(200).send(zipBuf);
}

function setPublicDiscoveryCors(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
}

function extractToolArgs(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

function rejectDisallowedOrigin(res: Response, label = 'MCP'): Response {
  return res.status(403).json({
    error: 'invalid_origin',
    error_description: `Request Origin is not allowed for ${label} requests.`,
  });
}

async function invokeAuthenticatedRestTool(
  deps: Pick<McpEndpointsDeps, 'oauthIssuer' | 'registry' | 'http'>,
  req: Request,
  res: Response,
  input: {
    token: string;
    toolName: string;
    baseUrl: string;
    signal: AbortSignal;
    onVerified?: (entry: Parameters<McpHttpContext['recordLegacyHit']>[0]) => void;
  },
): Promise<Response> {
  const { claims, connectorEntry } = await deps.oauthIssuer.verifyAccessToken(input.token, `${input.baseUrl}/mcp`);
  input.onVerified?.(connectorEntry);
  deps.http.checkMcpRateLimit(`mcp-conn:${connectorEntry.entryId}`, 120);
  deps.http.checkMcpRateLimit(`mcp-owner:${connectorEntry.ownerDid}`, 300);
  const mcpServer = await deps.registry.getServerForConnector(connectorEntry.ownerDid, connectorEntry.entryId);
  const output = await mcpServer.callTool(input.toolName, extractToolArgs(req.body), {
    expectedGrantGeneration: claims.grant_generation,
    grantedScopes: String(claims.scope || '')
      .split(/\s+/)
      .filter(Boolean),
    signal: input.signal,
  });
  return res.json(output);
}

function mountPublicMcpEndpoints(
  app: express.Express,
  deps: McpEndpointsDeps,
  handleMcpOptions: express.RequestHandler,
) {
  const { options, oauthIssuer, http, dispatchMcpRequest } = deps;

  app.options('/mcp', handleMcpOptions);
  app.get('/mcp', (req, res) => {
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    res.setHeader('Allow', 'POST, DELETE, OPTIONS');
    return res.status(405).json({
      error: 'method_not_allowed',
      error_description: 'SSE GET stream is not used; send JSON-RPC requests via POST /mcp.',
    });
  });
  app.delete('/mcp', (req, res) => {
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    return res.status(204).end();
  });
  app.post('/mcp', http.mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    try {
      http.checkMcpRateLimit(`mcp:${req.ip || 'unknown'}`, 600);
      const bearer = extractBearerOnly(req);
      return await dispatchMcpRequest(req, res, bearer, baseUrl);
    } catch (err) {
      return http.sendMcpErrorResponse(req, res, err, baseUrl);
    }
  });

  app.options('/openapi.json', handleMcpOptions);
  app.get('/openapi.json', (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res, 'OpenAPI');
    try {
      http.checkMcpRateLimit(`mcp-openapi-public:${req.ip || 'unknown'}`, 120);
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json(buildPublicOpenApiSpec(baseUrl, { background: Boolean(options.background) }));
    } catch (err) {
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'OpenAPI specification unavailable.');
    }
  });

  // SEP-2127 MCP Server Card at <mcp-url>/server-card (plus .well-known alias)
  const serveServerCard = (req: Request, res: Response) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    setPublicDiscoveryCors(res);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.json(buildMcpServerCard(baseUrl));
  };
  const handleServerCardOptions = (_req: Request, res: Response) => {
    setPublicDiscoveryCors(res);
    return res.status(204).end();
  };
  app.options('/mcp/server-card', handleServerCardOptions);
  app.get('/mcp/server-card', serveServerCard);
  app.options('/.well-known/mcp/server-card.json', handleServerCardOptions);
  app.get('/.well-known/mcp/server-card.json', serveServerCard);

  // Canonical Agent Skill (SKILL.md, agentskills.io format)
  app.get('/mcp/skill/SKILL.md', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="SKILL.md"');
    return res.send(BRIAND_AGENT_SKILL_MD);
  });

  app.options('/mcp/tools/:toolName', handleMcpOptions);
  app.post('/mcp/tools/:toolName', http.mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    try {
      http.checkMcpRateLimit(`mcp-tool:${req.ip || 'unknown'}`, 600);
      const bearer = extractBearerOnly(req);
      const toolName = String(req.params.toolName || '').trim();
      if (!(CANONICAL_MCP_TOOL_NAMES as readonly string[]).includes(toolName)) {
        return res.status(404).json({
          error: 'UNKNOWN_TOOL',
          error_description: `Unsupported OpenAPI action "${toolName}".`,
        });
      }
      return await invokeAuthenticatedRestTool(deps, req, res, {
        token: bearer,
        toolName,
        baseUrl,
        signal: controller.signal,
      });
    } catch (err) {
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'Tool execution failed.');
    } finally {
      res.off('close', onClose);
    }
  });

  const servePublicClaudeDesktopBundle = (req: Request, res: Response, ext: 'dxt' | 'mcpb') => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    http.checkMcpRateLimit(`mcp-bundle:${req.ip || 'unknown'}`, 30);
    const visibleTools = listVisibleMcpTools({ background: Boolean(options.background) });
    return sendDesktopBundleZip(res, ext, buildClaudeDesktopBundleZip(baseUrl, ext, visibleTools));
  };

  app.get('/mcp/briand.mcpb', (req, res) => servePublicClaudeDesktopBundle(req, res, 'mcpb'));
  app.get('/mcp/briand.dxt', (req, res) => servePublicClaudeDesktopBundle(req, res, 'dxt'));
}

function mountLegacyConnectorMcpEndpoints(
  app: express.Express,
  deps: McpEndpointsDeps,
  handleMcpOptions: express.RequestHandler,
) {
  const { options, oauthIssuer, http, dispatchMcpRequest } = deps;

  // Personal Pre-Authenticated MCP URLs & ChatGPT OpenAPI Action Endpoints (/mcp/c/:connectorToken)
  // Usage is measured per UTC day and per connector entry (never logging token or URL path).
  app.options('/mcp/c/:connectorToken', handleMcpOptions);
  app.options('/mcp/c/:connectorToken/openapi.json', handleMcpOptions);
  app.options('/mcp/c/:connectorToken/tools/:toolName', handleMcpOptions);

  app.get('/mcp/c/:connectorToken', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    let recorded = false;
    try {
      http.checkMcpRateLimit(`mcp-c-get:${req.ip || 'unknown'}`, 600);
      const token = String(req.params.connectorToken || '').trim();
      const verified = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      http.recordLegacyHit(verified.connectorEntry, 'mcp');
      recorded = true;
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      return res.status(405).json({
        error: 'method_not_allowed',
        error_description: 'SSE GET stream is not used; send JSON-RPC requests via POST.',
      });
    } catch (err) {
      if (!recorded) http.recordLegacyHit(undefined, 'mcp');
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector URL.');
    }
  });

  app.delete('/mcp/c/:connectorToken', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    try {
      const token = String(req.params.connectorToken || '').trim();
      const verified = token ? await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`) : undefined;
      http.recordLegacyHit(verified?.connectorEntry, 'mcp');
    } catch {
      http.recordLegacyHit(undefined, 'mcp');
    }
    return res.status(204).end();
  });

  app.post('/mcp/c/:connectorToken', http.mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    let recorded = false;
    try {
      http.checkMcpRateLimit(`mcp-c:${req.ip || 'unknown'}`, 600);
      const token = String(req.params.connectorToken || '').trim();
      return await dispatchMcpRequest(req, res, token, baseUrl, {
        onVerified: entry => {
          http.recordLegacyHit(entry, 'mcp');
          recorded = true;
        },
      });
    } catch (err) {
      if (!recorded) http.recordLegacyHit(undefined, 'mcp');
      return http.sendMcpErrorResponse(req, res, err, baseUrl);
    }
  });

  app.get('/mcp/c/:connectorToken/openapi.json', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    let recorded = false;
    try {
      http.checkMcpRateLimit(`mcp-openapi:${req.ip || 'unknown'}`, 60);
      const token = String(req.params.connectorToken || '').trim();
      const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      http.recordLegacyHit(connectorEntry, 'openapi');
      recorded = true;
      const grantedScopes = String(claims.scope || '')
        .split(/\s+/)
        .filter(Boolean);
      return res.json(
        buildOpenApiSpecForConnector(baseUrl, token, connectorEntry, {
          grantedScopes,
          background: Boolean(options.background),
        }),
      );
    } catch (err) {
      if (!recorded) http.recordLegacyHit(undefined, 'openapi');
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector OpenAPI URL.');
    }
  });

  const serveClaudeDesktopBundle = async (req: Request, res: Response, ext: 'dxt' | 'mcpb') => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    let recorded = false;
    try {
      http.checkMcpRateLimit(`mcp-bundle:${req.ip || 'unknown'}`, 30);
      const token = String(req.params.connectorToken || '').trim();
      const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      http.recordLegacyHit(connectorEntry, 'bundle');
      recorded = true;
      const grantedScopes = String(claims.scope || '')
        .split(/\s+/)
        .filter(Boolean);
      const visibleTools = listVisibleMcpTools({
        grantedScopes,
        background: Boolean(options.background),
      });
      // Never embed personal bearer tokens inside downloaded desktop archives.
      return sendDesktopBundleZip(res, ext, buildClaudeDesktopBundleZip(baseUrl, ext, visibleTools));
    } catch (err) {
      if (!recorded) http.recordLegacyHit(undefined, 'bundle');
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector bundle URL.');
    }
  };

  app.get('/mcp/c/:connectorToken/briand.dxt', (req, res) => void serveClaudeDesktopBundle(req, res, 'dxt'));
  app.get('/mcp/c/:connectorToken/briand.mcpb', (req, res) => void serveClaudeDesktopBundle(req, res, 'mcpb'));
  app.get('/mcp/c/:connectorToken/enbox.dxt', (req, res) => void serveClaudeDesktopBundle(req, res, 'dxt'));
  app.get('/mcp/c/:connectorToken/enbox.mcpb', (req, res) => void serveClaudeDesktopBundle(req, res, 'mcpb'));

  app.post('/mcp/c/:connectorToken/tools/:toolName', http.mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    let recorded = false;
    try {
      http.checkMcpRateLimit(`mcp-tool:${req.ip || 'unknown'}`, 600);
      const token = String(req.params.connectorToken || '').trim();
      const toolName = String(req.params.toolName || '').trim();
      return await invokeAuthenticatedRestTool(deps, req, res, {
        token,
        toolName,
        baseUrl,
        signal: controller.signal,
        onVerified: entry => {
          http.recordLegacyHit(entry, 'tool');
          recorded = true;
        },
      });
    } catch (err) {
      if (!recorded) http.recordLegacyHit(undefined, 'tool');
      return http.sendMcpErrorResponse(req, res, err, baseUrl, 'Tool execution failed.');
    } finally {
      res.off('close', onClose);
    }
  });
}

export function mountMcpEndpoints(app: express.Express, deps: McpEndpointsDeps): void {
  const handleMcpOptions = (req: Request, res: Response) => {
    if (!deps.http.applyMcpCorsAndCheckOrigin(req, res)) {
      return rejectDisallowedOrigin(res);
    }
    return res.status(204).end();
  };
  mountPublicMcpEndpoints(app, deps, handleMcpOptions);
  mountLegacyConnectorMcpEndpoints(app, deps, handleMcpOptions);
}
