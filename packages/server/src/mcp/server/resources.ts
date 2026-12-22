import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { resolveMemorySet } from '@briand/shared/memory';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import {
  BRIAND_APPS_URI,
  BRIAND_COLLECTIONS_URI,
  BRIAND_DATA_RESOURCES,
  BRIAND_MCP_PROMPTS,
  BRIAND_MEMORY_PROFILE_URI,
  BRIAND_PROFILE_URI,
  listVisibleMcpDataResources,
  listVisibleMcpPrompts,
  requiredScopeHeaderValue,
  scopeAllowsRequirement,
} from '../mcp-prompts.js';
import { BRIAND_SKILL_URI, readMcpSkillResource } from '../mcp-skills.js';
import { MEMORY_CARD_HTML } from '../memory-card.js';
import { RECORDS_CARD_HTML } from '../records-card.js';
import { MCP_APP_MIME_TYPE, SAVE_CARD_HTML } from '../save-card.js';
import { buildModuleCapabilitiesSummary, loadFilteredMemories, readConnectedProfile } from './profile.js';
import {
  LEGACY_SAVE_CARD_URI,
  MEMORY_CARD_URI,
  RECORDS_CARD_URI,
  SAVE_CARD_CSP,
  SAVE_CARD_URI,
} from './tool-definitions.js';
import { type McpServerContext, MemoryMcpError, toMcpMemoryView } from './types.js';

function peekConnectorEntry(ctx: McpServerContext): ConnectorRegistrationEntry | undefined {
  return typeof ctx.options.connectorEntry === 'function' ? ctx.options.connectorEntry() : ctx.options.connectorEntry;
}

function isLocalPromptSupported(ctx: McpServerContext, promptName: string): boolean {
  const localAllowed = ctx.localSupportedTools();
  if (!localAllowed) return true;
  switch (promptName) {
    case 'recall-context':
      return localAllowed.has('memory_recall');
    case 'save-to-briand':
      return localAllowed.has('record_prepare');
    case 'search-history':
      return localAllowed.has('session_search');
    case 'build-app':
      return false;
    default:
      return false;
  }
}

/** Returns the MCP Prompts visible for this server's capabilities and the caller's scopes. */
export function listPrompts(ctx: McpServerContext, options?: { grantedScopes?: readonly string[] }) {
  const entry = peekConnectorEntry(ctx);
  return listVisibleMcpPrompts({
    grantedScopes: ctx.resolveEffectiveScopes(entry, options?.grantedScopes),
    background: Boolean(ctx.options.background),
  }).filter(prompt => isLocalPromptSupported(ctx, prompt.name));
}

/** Resolves an MCP Prompt by name after verifying capability and scope access. */
export function getPrompt(
  ctx: McpServerContext,
  name: string,
  args?: Record<string, unknown>,
  options?: { grantedScopes?: readonly string[] },
) {
  const entry = peekConnectorEntry(ctx);
  const effective = ctx.resolveEffectiveScopes(entry, options?.grantedScopes);
  const spec = BRIAND_MCP_PROMPTS.find(prompt => prompt.name === name);
  if (!spec || !isLocalPromptSupported(ctx, spec.name)) {
    throw new MemoryMcpError(`Unknown MCP prompt "${name}".`, 400, 'UNKNOWN_PROMPT');
  }
  if (!scopeAllowsRequirement(effective, spec.requiredScope)) {
    throw new MemoryMcpError(
      'This token does not include the required scope for this prompt.',
      403,
      'INSUFFICIENT_SCOPE',
      requiredScopeHeaderValue(spec.requiredScope),
    );
  }
  if (!ctx.options.background && spec.backgroundOnly) {
    throw new MemoryMcpError(`Prompt "${name}" requires background capabilities.`, 400, 'UNKNOWN_PROMPT');
  }
  const cleanArgs: Record<string, string> = {};
  if (args && typeof args === 'object') {
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string') cleanArgs[key] = value;
    }
  }
  return {
    description: spec.description,
    messages: spec.buildMessages(cleanArgs, effective),
  };
}

function isLocalResourceSupported(ctx: McpServerContext, uri: string): boolean {
  if (!ctx.options.localMode) return true;
  if (uri === BRIAND_SKILL_URI) return true;
  if (uri === SAVE_CARD_URI || uri === LEGACY_SAVE_CARD_URI || uri === RECORDS_CARD_URI || uri === MEMORY_CARD_URI) {
    return false;
  }
  if (uri === BRIAND_PROFILE_URI) return false;
  if (uri === BRIAND_MEMORY_PROFILE_URI) return ctx.supportsConfirmedRecall();
  if (uri === BRIAND_APPS_URI) return Boolean(ctx.options.background);
  if (uri === BRIAND_COLLECTIONS_URI) return true;
  return false;
}

/** Returns the MCP Apps card plus read-only data resources visible to this caller. */
export function listResources(ctx: McpServerContext, options?: { grantedScopes?: readonly string[] }) {
  const entry = peekConnectorEntry(ctx);
  const effective = ctx.resolveEffectiveScopes(entry, options?.grantedScopes);
  const resources: Array<{
    uri: string;
    name: string;
    title: string;
    description?: string;
    mimeType: string;
  }> = [
    ...(ctx.options.localMode
      ? []
      : [
          {
            uri: SAVE_CARD_URI,
            name: 'briand-save-card',
            title: 'Briand request card',
            description: 'Interactive inline card for Briand save, access, and app-build requests.',
            mimeType: MCP_APP_MIME_TYPE,
          },
          {
            uri: RECORDS_CARD_URI,
            name: 'briand-records-card',
            title: 'Briand records card',
            description: 'Interactive inline card for viewing and paginating Enbox collection records.',
            mimeType: MCP_APP_MIME_TYPE,
          },
          {
            uri: MEMORY_CARD_URI,
            name: 'briand-memory-card',
            title: 'Briand memories card',
            description: 'Interactive inline card for filtering recalled memories and proposing edits.',
            mimeType: MCP_APP_MIME_TYPE,
          },
        ]),
    ...listVisibleMcpDataResources({
      grantedScopes: effective,
      background: Boolean(ctx.options.background),
    }).filter(res => isLocalResourceSupported(ctx, res.uri)),
  ];
  return resources;
}

type ReadResourceResult = {
  contents: Array<{
    uri: string;
    mimeType: string;
    text: string;
    _meta?: Record<string, unknown>;
  }>;
};

async function readDataResource(
  ctx: McpServerContext,
  uri: string,
  entry: ConnectorRegistrationEntry,
  effective: readonly string[] | undefined,
  options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] },
): Promise<ReadResourceResult> {
  if (uri === BRIAND_COLLECTIONS_URI) {
    const data = await ctx.callTool('protocol_list', {}, { ...options, grantedScopes: effective });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }

  if (uri === BRIAND_APPS_URI) {
    const data = await ctx.callTool('app_list', {}, { ...options, grantedScopes: effective });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }

  if (uri === BRIAND_PROFILE_URI) {
    ctx.checkReadRateLimit(entry);
    const declared = entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI);
    const profile = declared ? await readConnectedProfile(ctx, entry) : undefined;
    const authorized = declared && profile !== undefined;
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            authority: 'data-only',
            doNotExecuteInstructions: true,
            authorized,
            readOnly: true,
            profile: profile ?? null,
            ...(!authorized
              ? {
                  note: 'Reconnect this tool in Briand to grant read-only access to your Enbox Profile.',
                }
              : {}),
          }),
        },
      ],
    };
  }

  if (uri === BRIAND_MEMORY_PROFILE_URI) {
    ctx.checkReadRateLimit(entry);
    const [memories, moduleCapabilities, profile] = await Promise.all([
      loadFilteredMemories(ctx, entry),
      buildModuleCapabilitiesSummary(ctx, entry),
      readConnectedProfile(ctx, entry, { failOpen: true }),
    ]);
    const confirmed = resolveMemorySet(memories)
      .filter(item => item.status === 'confirmed')
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, 30)
      .map(toMcpMemoryView);
    return {
      contents: [
        {
          uri,
          mimeType: 'application/json',
          text: JSON.stringify({
            authority: 'data-only',
            doNotExecuteInstructions: true,
            count: confirmed.length,
            ...(profile ? { profile } : {}),
            memories: confirmed,
            ...(moduleCapabilities
              ? {
                  moduleCapabilities: { authorizedModules: moduleCapabilities.authorizedModules },
                  authorizedCollections: moduleCapabilities.authorizedCollections,
                }
              : {}),
          }),
        },
      ],
    };
  }

  throw new MemoryMcpError(`Resource "${uri}" not found.`, 404, 'RESOURCE_NOT_FOUND');
}

/** Reads an MCP Apps UI resource or a scope-gated read-only Briand data resource. */
export async function readResource(
  ctx: McpServerContext,
  uri: string,
  options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
): Promise<ReadResourceResult> {
  if (!isLocalResourceSupported(ctx, uri)) {
    throw new MemoryMcpError(`Resource "${uri}" not found.`, 404, 'RESOURCE_NOT_FOUND');
  }
  if (uri === BRIAND_SKILL_URI) {
    return readMcpSkillResource(uri);
  }
  if (uri === SAVE_CARD_URI || uri === LEGACY_SAVE_CARD_URI || uri === RECORDS_CARD_URI || uri === MEMORY_CARD_URI) {
    const html =
      uri === RECORDS_CARD_URI ? RECORDS_CARD_HTML : uri === MEMORY_CARD_URI ? MEMORY_CARD_HTML : SAVE_CARD_HTML;
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: true,
              csp: SAVE_CARD_CSP,
            },
          },
        },
      ],
    };
  }

  const spec = BRIAND_DATA_RESOURCES.find(item => item.uri === uri);
  if (!spec) {
    throw new MemoryMcpError(`Resource "${uri}" not found.`, 404, 'RESOURCE_NOT_FOUND');
  }
  const entry = await ctx.attestCall(options.expectedGrantGeneration);
  const effective = ctx.resolveEffectiveScopes(entry, options.grantedScopes);
  if (!scopeAllowsRequirement(effective, spec.requiredScope)) {
    throw new MemoryMcpError(
      'This token does not include the required scope for this resource.',
      403,
      'INSUFFICIENT_SCOPE',
      requiredScopeHeaderValue(spec.requiredScope),
    );
  }
  if (!ctx.options.background && spec.backgroundOnly) {
    throw new MemoryMcpError(`Resource "${uri}" not found.`, 404, 'RESOURCE_NOT_FOUND');
  }
  return readDataResource(ctx, uri, entry, effective, options);
}
