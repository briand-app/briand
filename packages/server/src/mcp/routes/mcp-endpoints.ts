import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import type express from 'express';
import type { Request, Response } from 'express';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import type { McpRequestDispatcher } from './mcp-dispatch.js';
import { buildMcpServerCard, extractBearerOnly, type McpHttpContext, resolveSafeBaseUrl } from './shared.js';

interface McpEndpointsDeps {
  oauthIssuer: OAuthIssuer;
  http: McpHttpContext;
  dispatchMcpRequest: McpRequestDispatcher;
}

function setPublicDiscoveryCors(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
}

function rejectDisallowedOrigin(res: Response): Response {
  return res.status(403).json({
    error: 'invalid_origin',
    error_description: 'Request Origin is not allowed for MCP requests.',
  });
}

function mountPublicMcpEndpoints(
  app: express.Express,
  deps: McpEndpointsDeps,
  handleMcpOptions: express.RequestHandler,
) {
  const { oauthIssuer, http, dispatchMcpRequest } = deps;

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
