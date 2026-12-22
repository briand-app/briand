import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import type express from 'express';
import type { Request, Response } from 'express';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { listVisibleMcpTools } from '../server/index.js';
import { CANONICAL_MCP_TOOL_NAMES } from '../tool-contracts.js';
import { buildClaudeDesktopBundleZip } from './bundles.js';
import type { McpRequestDispatcher } from './mcp-dispatch.js';
import { buildPublicOpenApiSpec } from './openapi.js';
import type { RemoteMcpBridgeRegistry, RemoteMcpRouterOptions } from './registry.js';
import { buildMcpServerCard, extractBearerOnly, type McpHttpContext, resolveSafeBaseUrl } from './shared.js';

interface McpEndpointsDeps {
  options: RemoteMcpRouterOptions;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  http: McpHttpContext;
  dispatchMcpRequest: McpRequestDispatcher;
}

function sendDesktopBundleZip(res: Response, zipBuf: Buffer): Response {
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="briand.mcpb"');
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
  },
): Promise<Response> {
  const { claims, connectorEntry } = await deps.oauthIssuer.verifyAccessToken(input.token, `${input.baseUrl}/mcp`);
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

  app.get('/mcp/briand.mcpb', (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) return rejectDisallowedOrigin(res);
    http.checkMcpRateLimit(`mcp-bundle:${req.ip || 'unknown'}`, 30);
    const visibleTools = listVisibleMcpTools({ background: Boolean(options.background) });
    return sendDesktopBundleZip(res, buildClaudeDesktopBundleZip(baseUrl, visibleTools));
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
  app.all('/mcp/{*path}', (_req, res) =>
    res.status(404).json({ error: 'not_found', error_description: 'MCP endpoint not found.' }),
  );
}
