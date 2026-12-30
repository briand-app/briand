import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import { resultText } from '../presentation.js';
import { MCP_RESULT_META, MemoryMcpError, type MemoryMcpServer, UI_CARD_TOOLS } from '../server/index.js';

export const SUPPORTED_MCP_VERSIONS: readonly string[] = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';

export const ALLOWED_MCP_RPC_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

export function buildMcpServerInfo(baseUrl: string) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    name: 'briand',
    title: 'Briand',
    version: '2.0.0',
    icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }],
  };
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
  return order === 'openai'
    ? `Bearer resource_metadata="${metaUrl}", error="insufficient_scope"${scopeAttr}${descAttr}`
    : `Bearer error="insufficient_scope"${scopeAttr}, resource_metadata="${metaUrl}"${descAttr}`;
}

export function buildChatGptInsufficientScopeReply(
  error: unknown,
  connectorEntry: Pick<ConnectorRegistrationEntry, 'verifiedOrigin'> | undefined,
  baseUrl: string,
): Record<string, unknown> | undefined {
  if (
    !(error instanceof MemoryMcpError) ||
    error.code !== 'INSUFFICIENT_SCOPE' ||
    connectorEntry?.verifiedOrigin !== 'https://chatgpt.com'
  ) {
    return undefined;
  }
  const metaUrl = `${baseUrl.replace(/\/+$/, '')}/.well-known/oauth-protected-resource`;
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

export interface McpErrorPayloadResult {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export function formatMcpErrorPayload(
  err: unknown,
  baseUrl: string,
  fallbackMessage = 'MCP execution failed.',
): McpErrorPayloadResult {
  const metaUrl = `${baseUrl.replace(/\/+$/, '')}/.well-known/oauth-protected-resource`;
  if (err instanceof MemoryMcpError && err.code === 'INSUFFICIENT_SCOPE') {
    return {
      status: 403,
      headers: {
        'WWW-Authenticate': formatInsufficientScopeWwwAuthenticate(metaUrl, err.requiredScope, err.message, 'standard'),
      },
      body: {
        error: 'insufficient_scope',
        error_description: err.message,
        ...(err.requiredScope ? { scope: err.requiredScope } : {}),
      },
    };
  }
  if (err instanceof MemoryMcpError) {
    const headers: Record<string, string> = {};
    if (err.status === 401) {
      headers['WWW-Authenticate'] =
        err.code === 'missing_token'
          ? `Bearer resource_metadata="${metaUrl}", scope="memory:read"`
          : `Bearer error="invalid_token", resource_metadata="${metaUrl}", scope="memory:read"`;
    }
    return {
      status: err.status,
      headers,
      body: {
        error: err.code === 'missing_token' ? 'invalid_token' : err.code,
        error_description: err.message,
      },
    };
  }
  if (
    err instanceof Error &&
    typeof (err as unknown as { status?: unknown }).status === 'number' &&
    typeof (err as unknown as { code?: unknown }).code === 'string'
  ) {
    const status = (err as unknown as { status: number }).status;
    const code = (err as unknown as { code: string }).code;
    const headers: Record<string, string> = {};
    if (status === 401) {
      headers['WWW-Authenticate'] =
        code === 'missing_token'
          ? `Bearer resource_metadata="${metaUrl}", scope="memory:read"`
          : `Bearer error="invalid_token", resource_metadata="${metaUrl}", scope="memory:read"`;
    }
    return {
      status,
      headers,
      body: {
        error: code === 'missing_token' ? 'invalid_token' : code,
        error_description: err.message,
      },
    };
  }
  return {
    status: 500,
    headers: {},
    body: {
      error: 'mcp_error',
      error_description: err instanceof Error ? err.message : fallbackMessage,
    },
  };
}

export interface ExecuteMcpJsonRpcOptions {
  mcpServer: MemoryMcpServer;
  body: unknown;
  baseUrl: string;
  expectedGrantGeneration?: number;
  grantedScopes?: string[];
  protocolVersionHeader?: string;
  connectorEntry?: Pick<ConnectorRegistrationEntry, 'verifiedOrigin'>;
  signal?: AbortSignal;
}

export interface McpJsonRpcResponse {
  status: number;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

interface McpRpcCallContext {
  readonly mcpServer: MemoryMcpServer;
  readonly connectorEntry: Pick<ConnectorRegistrationEntry, 'verifiedOrigin'> | undefined;
  readonly expectedGrantGeneration: number | undefined;
  readonly grantedScopes: string[];
  readonly baseUrl: string;
  readonly requestId: string | number | null;
  readonly params: Record<string, unknown>;
  readonly serverInfo: ReturnType<typeof buildMcpServerInfo>;
  readonly signal?: AbortSignal;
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

function okResult(
  requestId: string | number | null,
  result: Record<string, unknown>,
  headers?: Record<string, string>,
): McpJsonRpcResponse {
  return {
    status: 200,
    ...(headers ? { headers } : {}),
    body: { jsonrpc: '2.0', id: requestId, result },
  };
}

async function handleToolsCall(rpc: McpRpcCallContext): Promise<McpJsonRpcResponse> {
  const { mcpServer, connectorEntry, expectedGrantGeneration, grantedScopes, baseUrl, requestId, params, signal } = rpc;
  if (typeof params.name !== 'string' || !params.name.trim()) {
    return { status: 200, body: rpcError(requestId, -32602, 'tools/call requires params.name.') };
  }
  const toolName = params.name.trim();
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};

  let output: Record<string, unknown>;
  try {
    output = await mcpServer.callTool(toolName, toolArgs, {
      ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
      grantedScopes,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    // ChatGPT requires a 200 tool result carrying `_meta["mcp/www_authenticate"]` to trigger linking UI.
    const chatGptReply = buildChatGptInsufficientScopeReply(error, connectorEntry, baseUrl);
    if (chatGptReply) return okResult(requestId, chatGptReply);
    // Auth (401) and OAuth insufficient_scope (403 Bearer challenge) propagate as HTTP errors for other clients.
    // Unknown tool names return a protocol-level JSON-RPC -32602 error.
    // Wallet decisions, collection access, and field-level validation stay inside tool results.
    if (!(error instanceof MemoryMcpError) || error.status === 401 || error.code === 'INSUFFICIENT_SCOPE') {
      throw error;
    }
    if (error.code === 'UNKNOWN_TOOL') {
      return { status: 200, body: rpcError(requestId, -32602, error.message) };
    }
    return okResult(requestId, {
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: { error: error.code ?? 'tool_error', message: error.message },
    });
  }

  const resultMeta = (output as Record<symbol, unknown>)[MCP_RESULT_META];
  return okResult(requestId, {
    content: [{ type: 'text', text: resultText(output, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
    structuredContent: output,
    ...(resultMeta && typeof resultMeta === 'object' ? { _meta: resultMeta } : {}),
  });
}

async function handleResourceMethod(
  rpc: McpRpcCallContext,
  method: 'resources/list' | 'resources/templates/list' | 'resources/read',
): Promise<McpJsonRpcResponse> {
  const { requestId, params, mcpServer, expectedGrantGeneration, grantedScopes } = rpc;
  if (method === 'resources/list') {
    return okResult(requestId, { resources: mcpServer.listResources({ grantedScopes }) });
  }
  if (method === 'resources/templates/list') {
    return okResult(requestId, { resourceTemplates: [] });
  }
  const requestedUri = String(params.uri || '');
  try {
    const resourceResult = await mcpServer.readResource(requestedUri, {
      ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
      grantedScopes,
    });
    return okResult(requestId, resourceResult);
  } catch (error) {
    if (error instanceof MemoryMcpError && (error.status === 401 || error.code === 'INSUFFICIENT_SCOPE')) throw error;
    if (error instanceof MemoryMcpError) {
      const code = error.code === 'RESOURCE_NOT_FOUND' ? -32602 : -32000;
      return {
        status: 200,
        body: rpcError(
          requestId,
          code,
          error.message,
          error.code === 'RESOURCE_NOT_FOUND' && requestedUri ? { uri: requestedUri } : undefined,
        ),
      };
    }
    throw error;
  }
}

async function handleReadOnlyRpcMethod(
  rpc: McpRpcCallContext,
  method: string,
): Promise<McpJsonRpcResponse | undefined> {
  const { requestId, params, mcpServer, grantedScopes } = rpc;
  if (method === 'ping') return okResult(requestId, {});
  if (method === 'tools/list') {
    return okResult(requestId, { tools: mcpServer.listTools({ grantedScopes }) });
  }
  if (method === 'prompts/list') {
    return okResult(requestId, { prompts: mcpServer.listPrompts({ grantedScopes }) });
  }
  if (method === 'prompts/get') {
    try {
      const promptResult = mcpServer.getPrompt(
        String(params.name || ''),
        isRecord(params.arguments) ? params.arguments : undefined,
        { grantedScopes },
      );
      return okResult(requestId, promptResult);
    } catch (error) {
      if (error instanceof MemoryMcpError && error.code === 'INSUFFICIENT_SCOPE') throw error;
      if (error instanceof MemoryMcpError) {
        const code = error.code === 'UNKNOWN_PROMPT' ? -32602 : -32000;
        return { status: 200, body: rpcError(requestId, code, error.message) };
      }
      throw error;
    }
  }
  if (method === 'resources/list' || method === 'resources/templates/list' || method === 'resources/read') {
    return handleResourceMethod(rpc, method);
  }
  return undefined;
}

async function dispatchJsonRpcMethod(rpc: McpRpcCallContext, method: string): Promise<McpJsonRpcResponse> {
  const { mcpServer, expectedGrantGeneration, grantedScopes, requestId, params, serverInfo } = rpc;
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
    const instructions = await mcpServer.buildInitializeInstructions({
      ...(expectedGrantGeneration !== undefined ? { expectedGrantGeneration } : {}),
      grantedScopes,
    });
    return okResult(
      requestId,
      { protocolVersion: negotiated, capabilities, serverInfo, instructions },
      { 'MCP-Protocol-Version': negotiated },
    );
  }

  const readOnlyHandled = await handleReadOnlyRpcMethod(rpc, method);
  if (readOnlyHandled) return readOnlyHandled;

  if (method !== 'tools/call') {
    return { status: 200, body: rpcError(requestId, -32601, `Method not found: ${method}`) };
  }
  return handleToolsCall(rpc);
}

/**
 * Transport-agnostic JSON-RPC 2.0 dispatcher for `MemoryMcpServer`.
 * Carries zero Express, OAuth, or consent dependencies so Confidential MCP (Step 4B)
 * can dispatch over any attested transport.
 */
export async function executeMcpJsonRpcBody(options: ExecuteMcpJsonRpcOptions): Promise<McpJsonRpcResponse> {
  const { body, baseUrl, mcpServer, connectorEntry, expectedGrantGeneration, signal } = options;
  const grantedScopes = options.grantedScopes ?? [];

  if (Array.isArray(body) || !isRecord(body)) {
    return { status: 400, body: rpcError(null, -32600, 'Expected a single JSON-RPC request object.') };
  }

  const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
  const requestId = hasId ? (body.id as string | number | null) : null;
  const isJsonRpc = body.jsonrpc === '2.0';
  const method = typeof body.method === 'string' ? body.method : undefined;
  const params = isRecord(body.params) ? body.params : {};

  const headerVersionRaw = options.protocolVersionHeader?.trim() || '';
  if (headerVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(headerVersionRaw)) {
    return {
      status: 400,
      body: rpcError(requestId, -32022, `Unsupported MCP-Protocol-Version "${headerVersionRaw}".`, {
        requested: headerVersionRaw,
        supported: [...SUPPORTED_MCP_VERSIONS],
      }),
    };
  }

  if (!isJsonRpc) {
    return {
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'Expected a JSON-RPC 2.0 request.',
      },
    };
  }
  if (!method) {
    return { status: 400, body: rpcError(requestId, -32600, 'JSON-RPC method is required.') };
  }
  if (!hasId) {
    if (method.startsWith('notifications/')) {
      return { status: 202 };
    }
    return { status: 400, body: rpcError(null, -32601, `Unsupported notification: ${method}`) };
  }

  if (!ALLOWED_MCP_RPC_METHODS.has(method)) {
    return { status: 200, body: rpcError(requestId, -32601, `Method not found: ${method}`) };
  }

  const serverInfo = buildMcpServerInfo(baseUrl);
  return dispatchJsonRpcMethod(
    {
      mcpServer,
      connectorEntry,
      expectedGrantGeneration,
      grantedScopes,
      baseUrl,
      requestId,
      params,
      serverInfo,
      signal,
    },
    method,
  );
}
