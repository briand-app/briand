import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import type { Request, Response } from 'express';
import type { RegisteredOAuthClient } from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { resultText } from '../presentation.js';
import { MCP_RESULT_META, MemoryMcpError, type MemoryMcpServer, UI_CARD_TOOLS } from '../server/index.js';
import type { RemoteMcpBridgeRegistry } from './registry.js';
import {
  ALLOWED_MCP_RPC_METHODS,
  buildChatGptInsufficientScopeReply,
  buildMcpServerInfo,
  MCP_APPS_EXTENSION,
  type McpHttpContext,
  SUPPORTED_MCP_VERSIONS,
} from './shared.js';

export type McpRequestDispatcher = (req: Request, res: Response, token: string, baseUrl: string) => Promise<Response>;

interface McpDispatcherDeps {
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  http: McpHttpContext;
}

interface McpRpcCallContext {
  readonly res: Response;
  readonly mcpServer: MemoryMcpServer;
  readonly connectorEntry: ConnectorRegistrationEntry;
  readonly registeredClient: RegisteredOAuthClient | undefined;
  readonly expectedGrantGeneration: number;
  readonly grantedScopes: string[];
  readonly baseUrl: string;
  readonly requestId: string | number | null;
  readonly params: Record<string, unknown>;
  readonly serverInfo: ReturnType<typeof buildMcpServerInfo>;
  readonly reply: (result: Record<string, unknown>) => Response;
}

function rpcError(
  requestId: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: requestId,
    error: { code, message, ...(data ? { data } : {}) },
  };
}

async function handleToolsCall(rpc: McpRpcCallContext): Promise<Response> {
  const {
    res,
    mcpServer,
    connectorEntry,
    registeredClient,
    expectedGrantGeneration,
    grantedScopes,
    baseUrl,
    requestId,
    params,
    reply,
  } = rpc;
  if (typeof params.name !== 'string' || !params.name.trim()) {
    return res.json(rpcError(requestId, -32602, 'tools/call requires params.name.'));
  }
  const toolName = params.name.trim();
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  let output: Record<string, unknown>;
  try {
    output = await mcpServer.callTool(toolName, toolArgs, {
      expectedGrantGeneration,
      grantedScopes,
      signal: controller.signal,
    });
  } catch (error) {
    // ChatGPT requires a 200 tool result carrying `_meta["mcp/www_authenticate"]` to trigger linking UI.
    const chatGptReply = buildChatGptInsufficientScopeReply(error, connectorEntry, registeredClient, baseUrl);
    if (chatGptReply) return reply(chatGptReply);
    // Auth (401) and OAuth insufficient_scope (403 Bearer challenge) propagate as HTTP errors for other clients.
    // Unknown tool names return a protocol-level JSON-RPC -32602 error.
    // Wallet decisions, collection access, and field-level validation stay inside tool results.
    if (!(error instanceof MemoryMcpError) || error.status === 401 || error.code === 'INSUFFICIENT_SCOPE') {
      throw error;
    }
    if (error.code === 'UNKNOWN_TOOL') {
      return res.json(rpcError(requestId, -32602, error.message));
    }
    return reply({
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: { error: error.code ?? 'tool_error', message: error.message },
    });
  } finally {
    res.off('close', onClose);
  }

  const resultMeta = (output as Record<symbol, unknown>)[MCP_RESULT_META];
  return reply({
    content: [{ type: 'text', text: resultText(output, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
    structuredContent: output,
    ...(resultMeta && typeof resultMeta === 'object' ? { _meta: resultMeta } : {}),
  });
}

async function handleResourceMethod(
  rpc: McpRpcCallContext,
  method: 'resources/list' | 'resources/templates/list' | 'resources/read',
): Promise<Response> {
  const { res, requestId, params, mcpServer, expectedGrantGeneration, grantedScopes, reply } = rpc;
  // MCP Apps save card plus scope-filtered read-only Briand data resources.
  if (method === 'resources/list') {
    return reply({ resources: mcpServer.listResources({ grantedScopes }) });
  }
  if (method === 'resources/templates/list') {
    return reply({ resourceTemplates: [] });
  }
  const requestedUri = String(params.uri || '');
  try {
    const resourceResult = await mcpServer.readResource(requestedUri, { expectedGrantGeneration, grantedScopes });
    return reply(resourceResult);
  } catch (error) {
    if (error instanceof MemoryMcpError && (error.status === 401 || error.code === 'INSUFFICIENT_SCOPE')) throw error;
    if (error instanceof MemoryMcpError) {
      const code = error.code === 'RESOURCE_NOT_FOUND' ? -32602 : -32000;
      return res.json(
        rpcError(
          requestId,
          code,
          error.message,
          error.code === 'RESOURCE_NOT_FOUND' && requestedUri ? { uri: requestedUri } : undefined,
        ),
      );
    }
    throw error;
  }
}

async function handleReadOnlyRpcMethod(rpc: McpRpcCallContext, method: string): Promise<Response | undefined> {
  const { res, requestId, params, mcpServer, grantedScopes, reply } = rpc;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({ tools: mcpServer.listTools({ grantedScopes }) });
  }
  if (method === 'prompts/list') {
    return reply({ prompts: mcpServer.listPrompts({ grantedScopes }) });
  }
  if (method === 'prompts/get') {
    try {
      const promptResult = mcpServer.getPrompt(
        String(params.name || ''),
        isRecord(params.arguments) ? params.arguments : undefined,
        { grantedScopes },
      );
      return reply(promptResult);
    } catch (error) {
      if (error instanceof MemoryMcpError && error.code === 'INSUFFICIENT_SCOPE') throw error;
      if (error instanceof MemoryMcpError) {
        const code = error.code === 'UNKNOWN_PROMPT' ? -32602 : -32000;
        return res.json(rpcError(requestId, code, error.message));
      }
      throw error;
    }
  }
  if (method === 'resources/list' || method === 'resources/templates/list' || method === 'resources/read') {
    return handleResourceMethod(rpc, method);
  }
  return undefined;
}

async function dispatchJsonRpcMethod(rpc: McpRpcCallContext, method: string): Promise<Response> {
  const { res, mcpServer, expectedGrantGeneration, grantedScopes, requestId, params, serverInfo, reply } = rpc;
  const capabilities = {
    tools: { listChanged: false },
    prompts: { listChanged: false },
    resources: {},
    extensions: {
      [MCP_APPS_EXTENSION]: {},
    },
  };

  if (method === 'initialize') {
    const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
    const negotiated = SUPPORTED_MCP_VERSIONS.includes(asked) ? asked : SUPPORTED_MCP_VERSIONS.at(-1)!;
    res.setHeader('MCP-Protocol-Version', negotiated);
    const instructions = await mcpServer.buildInitializeInstructions({ expectedGrantGeneration, grantedScopes });
    return reply({ protocolVersion: negotiated, capabilities, serverInfo, instructions });
  }

  const readOnlyHandled = await handleReadOnlyRpcMethod(rpc, method);
  if (readOnlyHandled) return readOnlyHandled;

  if (method !== 'tools/call') {
    return res.json(rpcError(requestId, -32601, `Method not found: ${method}`));
  }
  return handleToolsCall(rpc);
}

export function createMcpRequestDispatcher(deps: McpDispatcherDeps): McpRequestDispatcher {
  const { oauthIssuer, registry, http } = deps;

  return async (req, res, token, baseUrl) => {
    const expectedResource = `${baseUrl}/mcp`;
    const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, expectedResource);
    http.checkMcpRateLimit(`mcp-conn:${connectorEntry.entryId}`, 120);
    http.checkMcpRateLimit(`mcp-owner:${connectorEntry.ownerDid}`, 300);

    if (Array.isArray(req.body) || !isRecord(req.body)) {
      return res.status(400).json(rpcError(null, -32600, 'Expected a single JSON-RPC request object.'));
    }

    const body = req.body as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
    const requestId = hasId ? (body.id as string | number | null) : null;
    const isJsonRpc = body.jsonrpc === '2.0';
    const method = typeof body.method === 'string' ? body.method : undefined;
    const params = isRecord(body.params) ? body.params : {};

    const headerVersionRaw = req.get('mcp-protocol-version')?.trim() || '';
    if (headerVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(headerVersionRaw)) {
      return res.status(400).json(
        rpcError(requestId, -32022, `Unsupported MCP-Protocol-Version "${headerVersionRaw}".`, {
          requested: headerVersionRaw,
          supported: [...SUPPORTED_MCP_VERSIONS],
        }),
      );
    }

    const registeredClient = oauthIssuer.connectController.getClient(connectorEntry.clientId);
    const grantedScopes = String(claims.scope || '')
      .split(/\s+/)
      .filter(Boolean);

    if (!isJsonRpc) {
      return res.status(400).json({
        error: 'invalid_request',
        error_description: 'Expected a JSON-RPC 2.0 request.',
      });
    }
    if (!method) {
      return res.status(400).json(rpcError(requestId, -32600, 'JSON-RPC method is required.'));
    }
    if (!hasId) {
      if (method.startsWith('notifications/')) {
        return res.status(202).end();
      }
      return res.status(400).json(rpcError(null, -32601, `Unsupported notification: ${method}`));
    }

    if (!ALLOWED_MCP_RPC_METHODS.has(method)) {
      return res.json(rpcError(requestId, -32601, `Method not found: ${method}`));
    }

    const mcpServer = await registry.getServerForConnector(connectorEntry.ownerDid, connectorEntry.entryId);
    const serverInfo = buildMcpServerInfo(baseUrl);
    const reply = (result: Record<string, unknown>) => res.json({ jsonrpc: '2.0', id: requestId, result });

    return dispatchJsonRpcMethod(
      {
        res,
        mcpServer,
        connectorEntry,
        registeredClient,
        expectedGrantGeneration: claims.grant_generation,
        grantedScopes,
        baseUrl,
        requestId,
        params,
        serverInfo,
        reply,
      },
      method,
    );
  };
}
