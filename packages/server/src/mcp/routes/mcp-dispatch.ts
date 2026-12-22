import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import type { Request, Response } from 'express';
import type { RegisteredOAuthClient } from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  MCP_RESULT_META,
  MemoryMcpError,
  type MemoryMcpServer,
  UI_CARD_TOOLS,
} from '../mcp-server.js';
import { getMcpSkill, listMcpSkills, MCP_SKILLS_EXTENSION } from '../mcp-skills.js';
import { MCP_TASKS_EXTENSION } from '../mcp-tasks.js';
import { resultText } from '../presentation.js';
import { computeMrtrContinuation, handleMrtrInputResponses, maybeBuildElicitationResponse } from './mcp-mrtr.js';
import type { RemoteMcpBridgeRegistry, RemoteMcpRouterOptions } from './registry.js';
import {
  buildChatGptInsufficientScopeReply,
  buildMcpServerInfo,
  HANDSHAKE_ALLOWED_RPC_METHODS,
  HANDSHAKE_MCP_VERSIONS,
  isAllLoopbackRedirects,
  MCP_APPS_EXTENSION,
  type McpHttpContext,
  matchesMcpNameHeader,
  STATELESS_ALLOWED_RPC_METHODS,
  STATELESS_MCP_VERSION,
  SUPPORTED_MCP_VERSIONS,
} from './shared.js';

const PRIVATE_LIST_TTL_MS = 120_000;

export type McpRequestDispatcher = (
  req: Request,
  res: Response,
  token: string,
  baseUrl: string,
  dispatchOptions?: { onVerified?: (entry: ConnectorRegistrationEntry) => void },
) => Promise<Response>;

interface McpDispatcherDeps {
  options: RemoteMcpRouterOptions;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  http: McpHttpContext;
}

type ValidationFailure = { ok: false; status: number; body: Record<string, unknown> };
type HeaderValidationResult =
  ValidationFailure | { ok: true; stateless: boolean; registeredClient: RegisteredOAuthClient | undefined };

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

function validateProtocolVersionHeaders(
  requestId: string | number | null,
  headerVersionRaw: string,
  metaVersionRaw: string,
): ValidationFailure | undefined {
  if (headerVersionRaw && metaVersionRaw && headerVersionRaw !== metaVersionRaw) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32020, 'HeaderMismatch: MCP-Protocol-Version does not match _meta protocolVersion.', {
        reason: 'HeaderMismatch',
        header: 'MCP-Protocol-Version',
        supported: [...SUPPORTED_MCP_VERSIONS],
      }),
    };
  }
  if (headerVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(headerVersionRaw)) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32022, `Unsupported MCP-Protocol-Version "${headerVersionRaw}".`, {
        requested: headerVersionRaw,
        supported: [...SUPPORTED_MCP_VERSIONS],
      }),
    };
  }
  if (metaVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(metaVersionRaw)) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32022, `Unsupported protocol version "${metaVersionRaw}".`, {
        requested: metaVersionRaw,
        supported: [...SUPPORTED_MCP_VERSIONS],
      }),
    };
  }
  return undefined;
}

function validateStatelessRequirements(input: {
  hasId: boolean;
  requestId: string | number | null;
  method: string | undefined;
  requestMeta: Record<string, unknown>;
  headerVersionRaw: string;
  metaVersionRaw: string;
  headerMethodRaw: string;
  headerNameRaw: string;
  isNamedMethod: boolean;
}): ValidationFailure | undefined {
  const {
    hasId,
    requestId,
    method,
    requestMeta,
    headerVersionRaw,
    metaVersionRaw,
    headerMethodRaw,
    headerNameRaw,
    isNamedMethod,
  } = input;
  if (!headerVersionRaw) {
    return {
      ok: false,
      status: 400,
      body: rpcError(
        requestId,
        -32020,
        'HeaderMismatch: MCP-Protocol-Version header is required on 2026-07-28 requests.',
        { reason: 'HeaderMismatch', header: 'MCP-Protocol-Version' },
      ),
    };
  }
  if (!headerMethodRaw) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32020, 'HeaderMismatch: Mcp-Method header is required on 2026-07-28 requests.', {
        reason: 'HeaderMismatch',
        header: 'Mcp-Method',
      }),
    };
  }
  if (isNamedMethod && !headerNameRaw) {
    return {
      ok: false,
      status: 400,
      body: rpcError(
        requestId,
        -32020,
        'HeaderMismatch: Mcp-Name header is required for tools/call, resources/read, and prompts/get on 2026-07-28 requests.',
        { reason: 'HeaderMismatch', header: 'Mcp-Name' },
      ),
    };
  }
  const isNotificationReq = typeof method === 'string' && method.startsWith('notifications/') && !hasId;
  if (!isNotificationReq && method && STATELESS_ALLOWED_RPC_METHODS.has(method)) {
    const hasMetaVersion = metaVersionRaw === STATELESS_MCP_VERSION;
    const hasClientCaps = isRecord(requestMeta['io.modelcontextprotocol/clientCapabilities']);
    if (!hasMetaVersion || !hasClientCaps) {
      return {
        ok: false,
        status: 400,
        body: rpcError(
          requestId,
          -32602,
          'Invalid params: 2026-07-28 requests require _meta["io.modelcontextprotocol/protocolVersion"] and _meta["io.modelcontextprotocol/clientCapabilities"].',
        ),
      };
    }
  }
  return undefined;
}

/** Validate routing and protocol-version headers BEFORE any method or tool dispatch. */
function validateMcpHeadersAndVersion(
  req: Request,
  oauthIssuer: OAuthIssuer,
  connectorEntry: ConnectorRegistrationEntry,
  input: {
    hasId: boolean;
    requestId: string | number | null;
    isJsonRpc: boolean;
    method: string | undefined;
    params: Record<string, unknown>;
    requestMeta: Record<string, unknown>;
  },
): HeaderValidationResult {
  const { hasId, requestId, isJsonRpc, method, params, requestMeta } = input;
  const headerVersionRaw = req.get('mcp-protocol-version')?.trim() || '';
  const metaVersionRaw =
    typeof requestMeta['io.modelcontextprotocol/protocolVersion'] === 'string'
      ? requestMeta['io.modelcontextprotocol/protocolVersion'].trim()
      : '';

  const versionFailure = validateProtocolVersionHeaders(requestId, headerVersionRaw, metaVersionRaw);
  if (versionFailure) return versionFailure;

  const requestedVersion = metaVersionRaw || headerVersionRaw;
  const stateless = requestedVersion === STATELESS_MCP_VERSION;
  const registeredClient = oauthIssuer.connectController.getClient(connectorEntry.clientId);
  const reqUserAgent = req.get('user-agent') ?? '';
  // Exempt pre-existing installed .mcpb bundles (dynamic "Claude Desktop" + loopback redirects without v2 UA)
  // from strict 2026-07-28 header/_meta enforcement until those bundles are updated or retired.
  const isLegacyMcpbBridge =
    !reqUserAgent.startsWith('briand-mcpb-bridge/2') &&
    registeredClient?.registrationKind === 'dcr' &&
    registeredClient.displayName === 'Claude Desktop' &&
    isAllLoopbackRedirects(registeredClient.redirectUris);

  const headerMethodRaw = req.get('mcp-method')?.trim() || '';
  if (headerMethodRaw && (!isJsonRpc || headerMethodRaw !== method)) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32020, 'HeaderMismatch: Mcp-Method header does not match JSON-RPC method.', {
        reason: 'HeaderMismatch',
        header: 'Mcp-Method',
      }),
    };
  }

  const headerNameRaw = req.get('mcp-name')?.trim() || '';
  const isNamedMethod =
    isJsonRpc && (method === 'tools/call' || method === 'prompts/get' || method === 'resources/read');
  let expectedTargetName = '';
  if (isJsonRpc && (method === 'tools/call' || method === 'prompts/get')) {
    expectedTargetName = typeof params.name === 'string' ? params.name : '';
  } else if (isJsonRpc && (method === 'resources/read' || method === 'skills/get')) {
    expectedTargetName = typeof params.uri === 'string' ? params.uri : '';
  }
  if (headerNameRaw && (!expectedTargetName || !matchesMcpNameHeader(headerNameRaw, expectedTargetName, stateless))) {
    return {
      ok: false,
      status: 400,
      body: rpcError(requestId, -32020, 'HeaderMismatch: Mcp-Name header does not match the request target.', {
        reason: 'HeaderMismatch',
        header: 'Mcp-Name',
      }),
    };
  }

  if (stateless && isJsonRpc && !isLegacyMcpbBridge) {
    const statelessFailure = validateStatelessRequirements({
      hasId,
      requestId,
      method,
      requestMeta,
      headerVersionRaw,
      metaVersionRaw,
      headerMethodRaw,
      headerNameRaw,
      isNamedMethod,
    });
    if (statelessFailure) return statelessFailure;
  }

  return { ok: true, stateless, registeredClient };
}

/**
 * Isolate legacy non-RPC compatibility format (`{ tool: string, arguments?: object }`)
 * strictly from JSON-RPC dispatch so unknown RPC methods can never invoke tools.
 */
async function handleCompatToolCall(
  res: Response,
  registry: RemoteMcpBridgeRegistry,
  connectorEntry: ConnectorRegistrationEntry,
  expectedGrantGeneration: number,
  grantedScopes: string[],
  body: Record<string, unknown>,
): Promise<Response> {
  const isCompatToolCall =
    body.jsonrpc === undefined &&
    body.method === undefined &&
    typeof body.tool === 'string' &&
    body.tool.trim().length > 0;
  if (!isCompatToolCall) {
    return res.status(400).json({
      error: 'invalid_request',
      error_description: 'Expected a JSON-RPC 2.0 request.',
    });
  }
  const compatTool = String(body.tool).trim();
  const compatArgs = isRecord(body.arguments) ? body.arguments : {};
  const mcpServer = await registry.getServerForConnector(connectorEntry.ownerDid, connectorEntry.entryId);
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    const output = await mcpServer.callTool(compatTool, compatArgs, {
      expectedGrantGeneration,
      grantedScopes,
      signal: controller.signal,
    });
    return res.json(output);
  } finally {
    res.off('close', onClose);
  }
}

async function handleTasksMethod(ctx: {
  res: Response;
  method: 'tasks/get' | 'tasks/update' | 'tasks/cancel';
  requestId: string | number | null;
  params: Record<string, unknown>;
  mcpServer: MemoryMcpServer;
  connectorEntry: ConnectorRegistrationEntry;
  registeredClient: RegisteredOAuthClient | undefined;
  expectedGrantGeneration: number;
  grantedScopes: string[];
  baseUrl: string;
  reply: (result: Record<string, unknown>) => Response;
}): Promise<Response> {
  const {
    res,
    method,
    requestId,
    params,
    mcpServer,
    connectorEntry,
    registeredClient,
    expectedGrantGeneration,
    grantedScopes,
    baseUrl,
    reply,
  } = ctx;
  const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
  if (!taskId) {
    return res.json(rpcError(requestId, -32602, `${method} requires params.taskId.`));
  }
  try {
    if (method === 'tasks/get') {
      const task = await mcpServer.getTask(taskId, { expectedGrantGeneration, grantedScopes });
      return reply({ task });
    }
    if (method === 'tasks/update') {
      if (!isRecord(params.inputResponses)) {
        return res.json(rpcError(requestId, -32602, 'tasks/update requires params.inputResponses.'));
      }
      await mcpServer.updateTask(taskId, params.inputResponses, { expectedGrantGeneration, grantedScopes });
      return reply({});
    }
    await mcpServer.cancelTask(taskId, { expectedGrantGeneration, grantedScopes });
    return reply({});
  } catch (error) {
    const chatGptReply = buildChatGptInsufficientScopeReply(error, connectorEntry, registeredClient, baseUrl);
    if (chatGptReply) return reply(chatGptReply);
    if (!(error instanceof MemoryMcpError) || error.status === 401 || error.code === 'INSUFFICIENT_SCOPE') {
      throw error;
    }
    const rpcCode = ['NOT_FOUND', 'INVALID_TASK_ID', 'INVALID_ARGUMENTS'].includes(error.code) ? -32602 : -32000;
    return res.json(rpcError(requestId, rpcCode, error.message, { errorCode: error.code }));
  }
}

async function maybeBuildTaskResponse(ctx: {
  options: RemoteMcpRouterOptions;
  mcpServer: MemoryMcpServer;
  stateless: boolean;
  clientCapabilities: Record<string, unknown>;
  output: Record<string, unknown>;
  requestId: string | number | null;
  serverInfo: ReturnType<typeof buildMcpServerInfo>;
  expectedGrantGeneration: number;
  grantedScopes: string[];
}): Promise<Record<string, unknown> | undefined> {
  const clientExtensions = isRecord(ctx.clientCapabilities.extensions) ? ctx.clientCapabilities.extensions : {};
  const clientSupportsTasks = Boolean(ctx.options.background && isRecord(clientExtensions[MCP_TASKS_EXTENSION]));
  if (
    !ctx.stateless ||
    !clientSupportsTasks ||
    typeof ctx.output.jobId !== 'string' ||
    ['succeeded', 'failed', 'cancelled'].includes(String(ctx.output.status ?? ''))
  ) {
    return undefined;
  }
  const task = await ctx.mcpServer.getTask(ctx.output.jobId, {
    expectedGrantGeneration: ctx.expectedGrantGeneration,
    grantedScopes: ctx.grantedScopes,
  });
  return {
    jsonrpc: '2.0',
    id: ctx.requestId,
    result: {
      resultType: 'task',
      task,
      _meta: {
        'io.modelcontextprotocol/serverInfo': ctx.serverInfo,
      },
    },
  };
}

async function handleToolsCall(ctx: {
  res: Response;
  options: RemoteMcpRouterOptions;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  mcpServer: MemoryMcpServer;
  connectorEntry: ConnectorRegistrationEntry;
  registeredClient: RegisteredOAuthClient | undefined;
  expectedGrantGeneration: number;
  grantedScopes: string[];
  baseUrl: string;
  stateless: boolean;
  requestId: string | number | null;
  params: Record<string, unknown>;
  clientCapabilities: Record<string, unknown>;
  serverInfo: ReturnType<typeof buildMcpServerInfo>;
  reply: (result: Record<string, unknown>) => Response;
}): Promise<Response> {
  const {
    res,
    options,
    oauthIssuer,
    registry,
    mcpServer,
    connectorEntry,
    registeredClient,
    expectedGrantGeneration,
    grantedScopes,
    baseUrl,
    stateless,
    requestId,
    params,
    clientCapabilities,
    serverInfo,
    reply,
  } = ctx;
  if (typeof params.name !== 'string' || !params.name.trim()) {
    return res.json(rpcError(requestId, -32602, 'tools/call requires params.name.'));
  }
  const toolName = params.name.trim();
  const toolArgs = isRecord(params.arguments) ? params.arguments : {};
  const continuation = computeMrtrContinuation(connectorEntry, toolName, toolArgs);

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);

  let output: Record<string, unknown>;
  try {
    if (params.inputResponses !== undefined) {
      return await handleMrtrInputResponses({
        oauthIssuer,
        registry,
        mcpServer,
        connectorEntry,
        registeredClient,
        expectedGrantGeneration,
        grantedScopes,
        baseUrl,
        toolName,
        continuation,
        params,
        signal: controller.signal,
        reply,
      });
    }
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
      return res.status(stateless ? 400 : 200).json(rpcError(requestId, -32602, error.message));
    }
    return reply({
      isError: true,
      content: [{ type: 'text', text: error.message }],
      structuredContent: { error: error.code ?? 'tool_error', message: error.message },
    });
  } finally {
    res.off('close', onClose);
  }

  // SEP-2663: If a stateless 2026-07-28 client declares io.modelcontextprotocol/tasks,
  // return a durable server-directed Task handle for non-terminal background jobs.
  const taskResponse = await maybeBuildTaskResponse({
    options,
    mcpServer,
    stateless,
    clientCapabilities,
    output,
    requestId,
    serverInfo,
    expectedGrantGeneration,
    grantedScopes,
  });
  if (taskResponse) return res.json(taskResponse);

  const elicitation = maybeBuildElicitationResponse({
    oauthIssuer,
    registry,
    connectorEntry,
    stateless,
    clientCapabilities,
    requestId,
    toolName,
    continuation,
    output,
  });
  if (elicitation) return res.json(elicitation);

  const resultMeta = (output as Record<symbol, unknown>)[MCP_RESULT_META];
  return reply({
    content: [{ type: 'text', text: resultText(output, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
    structuredContent: output,
    ...(resultMeta && typeof resultMeta === 'object' ? { _meta: resultMeta } : {}),
  });
}

async function handleResourceOrSkillMethod(ctx: {
  res: Response;
  method: 'resources/list' | 'resources/templates/list' | 'resources/read' | 'skills/list' | 'skills/get';
  requestId: string | number | null;
  params: Record<string, unknown>;
  stateless: boolean;
  mcpServer: MemoryMcpServer;
  expectedGrantGeneration: number;
  grantedScopes: string[];
  reply: (result: Record<string, unknown>) => Response;
}): Promise<Response> {
  const { res, method, requestId, params, stateless, mcpServer, expectedGrantGeneration, grantedScopes, reply } = ctx;
  // MCP Apps save card plus scope-filtered read-only Briand data resources.
  if (method === 'resources/list') {
    return reply({
      resources: mcpServer.listResources({ grantedScopes }),
      ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
    });
  }
  if (method === 'resources/templates/list') {
    return reply({
      resourceTemplates: [],
      ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
    });
  }
  if (method === 'resources/read') {
    const requestedUri = String(params.uri || '');
    try {
      const resourceResult = await mcpServer.readResource(requestedUri, { expectedGrantGeneration, grantedScopes });
      const isPublicUiResource = requestedUri.startsWith('ui://') || requestedUri.startsWith('skill://');
      return reply({
        ...resourceResult,
        ...(stateless
          ? {
              ttlMs: isPublicUiResource ? 3_600_000 : 60_000,
              cacheScope: isPublicUiResource ? 'public' : 'private',
            }
          : {}),
      });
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
  if (method === 'skills/list') {
    return reply({
      ...listMcpSkills(),
      ...(stateless ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}),
    });
  }
  try {
    const skillResult = getMcpSkill(String(params.uri || ''));
    return reply({
      ...skillResult,
      ...(stateless ? { ttlMs: 3_600_000, cacheScope: 'public' } : {}),
    });
  } catch (error) {
    if (error instanceof MemoryMcpError) {
      return res.json(
        rpcError(
          requestId,
          error.code === 'SKILL_NOT_FOUND' ? -32602 : -32000,
          error.message,
          error.code === 'SKILL_NOT_FOUND' ? { uri: String(params.uri || '') } : undefined,
        ),
      );
    }
    throw error;
  }
}

async function handleReadOnlyRpcMethod(ctx: {
  res: Response;
  method: string;
  requestId: string | number | null;
  params: Record<string, unknown>;
  stateless: boolean;
  mcpServer: MemoryMcpServer;
  expectedGrantGeneration: number;
  grantedScopes: string[];
  reply: (result: Record<string, unknown>) => Response;
}): Promise<Response | undefined> {
  const { res, method, requestId, params, stateless, mcpServer, grantedScopes, reply } = ctx;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') {
    return reply({
      tools: mcpServer.listTools({ grantedScopes }),
      ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
    });
  }
  if (method === 'prompts/list') {
    return reply({
      prompts: mcpServer.listPrompts({ grantedScopes }),
      ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
    });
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
  if (
    method === 'resources/list' ||
    method === 'resources/templates/list' ||
    method === 'resources/read' ||
    method === 'skills/list' ||
    method === 'skills/get'
  ) {
    return handleResourceOrSkillMethod({ ...ctx, method });
  }
  return undefined;
}

async function dispatchJsonRpcMethod(ctx: {
  res: Response;
  options: RemoteMcpRouterOptions;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
  connectorEntry: ConnectorRegistrationEntry;
  registeredClient: RegisteredOAuthClient | undefined;
  expectedGrantGeneration: number;
  grantedScopes: string[];
  baseUrl: string;
  stateless: boolean;
  requestId: string | number | null;
  method: string;
  params: Record<string, unknown>;
  requestMeta: Record<string, unknown>;
}): Promise<Response> {
  const {
    res,
    options,
    oauthIssuer,
    registry,
    connectorEntry,
    registeredClient,
    expectedGrantGeneration,
    grantedScopes,
    baseUrl,
    stateless,
    requestId,
    method,
    params,
    requestMeta,
  } = ctx;
  const mcpServer = await registry.getServerForConnector(connectorEntry.ownerDid, connectorEntry.entryId);
  const clientCapabilities = isRecord(requestMeta['io.modelcontextprotocol/clientCapabilities'])
    ? requestMeta['io.modelcontextprotocol/clientCapabilities']
    : {};
  const serverInfo = buildMcpServerInfo(baseUrl);
  const reply = (result: Record<string, unknown>) =>
    res.json({
      jsonrpc: '2.0',
      id: requestId,
      result: stateless
        ? {
            resultType: 'complete',
            ...result,
            _meta: {
              ...(isRecord(result._meta) ? result._meta : {}),
              'io.modelcontextprotocol/serverInfo': serverInfo,
            },
          }
        : result,
    });
  const capabilities = {
    tools: { listChanged: false },
    prompts: { listChanged: false },
    resources: {},
    extensions: {
      [MCP_APPS_EXTENSION]: {},
      [MCP_SKILLS_EXTENSION]: {},
      ...(options.background ? { [MCP_TASKS_EXTENSION]: {} } : {}),
    },
  };

  if (method === 'initialize') {
    const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
    const negotiated = HANDSHAKE_MCP_VERSIONS.includes(asked) ? asked : HANDSHAKE_MCP_VERSIONS.at(-1)!;
    res.setHeader('MCP-Protocol-Version', negotiated);
    const instructions = await mcpServer.buildInitializeInstructions({ expectedGrantGeneration, grantedScopes });
    return reply({ protocolVersion: negotiated, capabilities, serverInfo, instructions });
  }
  if (method === 'server/discover') {
    return res.json({
      jsonrpc: '2.0',
      id: requestId,
      result: {
        resultType: 'complete',
        supportedVersions: [...SUPPORTED_MCP_VERSIONS],
        capabilities,
        serverInfo,
        instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
        ttlMs: 3_600_000,
        cacheScope: 'public',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      },
    });
  }

  const readOnlyHandled = await handleReadOnlyRpcMethod({
    res,
    method,
    requestId,
    params,
    stateless,
    mcpServer,
    expectedGrantGeneration,
    grantedScopes,
    reply,
  });
  if (readOnlyHandled) return readOnlyHandled;

  if (method === 'tasks/get' || method === 'tasks/update' || method === 'tasks/cancel') {
    return handleTasksMethod({
      res,
      method,
      requestId,
      params,
      mcpServer,
      connectorEntry,
      registeredClient,
      expectedGrantGeneration,
      grantedScopes,
      baseUrl,
      reply,
    });
  }

  // method === 'tools/call'
  return handleToolsCall({
    res,
    options,
    oauthIssuer,
    registry,
    mcpServer,
    connectorEntry,
    registeredClient,
    expectedGrantGeneration,
    grantedScopes,
    baseUrl,
    stateless,
    requestId,
    params,
    clientCapabilities,
    serverInfo,
    reply,
  });
}

export function createMcpRequestDispatcher(deps: McpDispatcherDeps): McpRequestDispatcher {
  const { options, oauthIssuer, registry, http } = deps;

  return async (req, res, token, baseUrl, dispatchOptions) => {
    if (!http.applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    const expectedResource = `${baseUrl}/mcp`;
    const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, expectedResource);
    dispatchOptions?.onVerified?.(connectorEntry);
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
    const requestMeta = isRecord(params._meta) ? params._meta : {};

    const validation = validateMcpHeadersAndVersion(req, oauthIssuer, connectorEntry, {
      hasId,
      requestId,
      isJsonRpc,
      method,
      params,
      requestMeta,
    });
    if (!validation.ok) {
      return res.status(validation.status).json(validation.body);
    }
    const { stateless, registeredClient } = validation;
    const grantedScopes = String(claims.scope || '')
      .split(/\s+/)
      .filter(Boolean);

    if (!isJsonRpc) {
      return handleCompatToolCall(res, registry, connectorEntry, claims.grant_generation, grantedScopes, body);
    }
    if (!method) {
      return res.status(400).json(rpcError(requestId, -32600, 'JSON-RPC method is required.'));
    }
    if (!hasId) {
      if (!stateless && method.startsWith('notifications/')) {
        return res.status(202).end();
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return res.status(202).end();
      }
      return res.status(400).json(rpcError(null, -32601, `Unsupported notification: ${method}`));
    }

    const allowedMethods = stateless ? STATELESS_ALLOWED_RPC_METHODS : HANDSHAKE_ALLOWED_RPC_METHODS;
    if (!allowedMethods.has(method)) {
      return res.status(stateless ? 404 : 200).json(rpcError(requestId, -32601, `Method not found: ${method}`));
    }

    return dispatchJsonRpcMethod({
      res,
      options,
      oauthIssuer,
      registry,
      connectorEntry,
      registeredClient,
      expectedGrantGeneration: claims.grant_generation,
      grantedScopes,
      baseUrl,
      stateless,
      requestId,
      method,
      params,
      requestMeta,
    });
  };
}
