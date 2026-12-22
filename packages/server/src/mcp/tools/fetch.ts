import { abbreviateDid } from '@briand/shared/profile-identity';
import { recordTitle, typeLabel } from '@briand/shared/record-display';
import { isRecord } from '@briand/shared/record-schema';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { conversationCitationUrl, memoryCitationUrl, recordCitationUrl } from '../presentation.js';
import { isCrdtDeltaPath } from '../record-cursor.js';
import { connectorModuleScopes, getConfirmedMemoryById, readConnectedProfile } from '../server/profile.js';
import {
  clipText,
  type McpServerContext,
  type McpToolCallContext,
  type McpToolHandler,
  MemoryMcpError,
  type SearchRecordHandleTarget,
  toMcpRecordDto,
} from '../server/types.js';
import { readBackgroundRecords } from './records-read.js';
import { type FetchedRecordData, type ParsedSearchItemId, parseSearchItemId } from './search-ids.js';
import { runSessionSearch } from './sessions.js';

function notFoundError(): MemoryMcpError {
  return new MemoryMcpError('Item not found.', 404, 'NOT_FOUND');
}

async function fetchProfileItem(
  ctx: McpServerContext,
  call: McpToolCallContext,
  rawId: string,
): Promise<Record<string, unknown>> {
  const { entry, effectiveScopes, localAllowed } = call;
  if (
    (effectiveScopes !== undefined &&
      !effectiveScopes.includes('memory:read') &&
      !effectiveScopes.includes('module:read')) ||
    (localAllowed && !localAllowed.has('memory_recall') && !localAllowed.has('record_search')) ||
    !entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)
  ) {
    throw notFoundError();
  }
  const profile = await readConnectedProfile(ctx, entry);
  if (!profile || !profile.exists) throw notFoundError();
  const titleName =
    profile.displayName && !profile.isPlaceholderDisplayName ? profile.displayName : abbreviateDid(profile.ownerDid);
  const lines: string[] = [];
  if (profile.displayName) {
    lines.push(
      `Display name: ${profile.displayName}${profile.isPlaceholderDisplayName ? ' (wallet placeholder — do not address the user by this name)' : ''}`,
    );
  }
  if (profile.pronouns) lines.push(`Pronouns: ${profile.pronouns}`);
  if (profile.tagline) lines.push(`Tagline: ${profile.tagline}`);
  if (profile.location) lines.push(`Location: ${profile.location}`);
  if (profile.website) lines.push(`Website: ${profile.website}`);
  if (profile.bio) lines.push(`Bio: ${profile.bio}`);
  if (profile.links?.length) {
    lines.push('Links:');
    for (const link of profile.links) lines.push(`- ${link.title}: ${link.url}`);
  }
  lines.push(`DID: ${profile.ownerDid}`);
  return {
    id: rawId,
    title: clipText(`Enbox Profile: ${titleName}`, 120),
    text: lines.join('\n'),
    url: `${ctx.site()}/?view=settings`,
    metadata: {
      authority: 'data-only',
      source: 'profile',
      ownerDid: profile.ownerDid,
      isPlaceholderDisplayName: profile.isPlaceholderDisplayName,
      ...(profile.updatedAt ? { updatedAt: profile.updatedAt } : {}),
    },
  };
}

async function fetchMemoryItem(
  ctx: McpServerContext,
  call: McpToolCallContext,
  rawId: string,
  memoryId: string,
): Promise<Record<string, unknown>> {
  const { entry, effectiveScopes, localAllowed } = call;
  if (
    (effectiveScopes !== undefined && !effectiveScopes.includes('memory:read')) ||
    (localAllowed && !localAllowed.has('memory_recall'))
  ) {
    throw notFoundError();
  }
  const memory = await getConfirmedMemoryById(ctx, entry, memoryId);
  if (!memory) throw notFoundError();
  return {
    id: rawId,
    title: clipText(memory.content, 120),
    text: memory.content,
    url: memoryCitationUrl(ctx.site(), memory.id, false),
    metadata: {
      authority: 'data-only',
      source: 'memory',
      memoryId: memory.id,
      kind: memory.kind ?? 'fact',
      category: memory.category ?? 'fact',
      ...(memory.slotKey ? { slotKey: memory.slotKey } : {}),
      ...(memory.updatedAt ? { updatedAt: memory.updatedAt } : {}),
    },
  };
}

async function lookupFetchRecord(
  ctx: McpServerContext,
  call: McpToolCallContext,
  target: SearchRecordHandleTarget,
): Promise<FetchedRecordData | undefined> {
  const { entry, effectiveScopes, signal } = call;
  if (ctx.options.background) {
    const authorized = await connectorModuleScopes(ctx, entry);
    if (!authorized.has(target.protocol)) throw notFoundError();
    try {
      const res = await readBackgroundRecords(
        ctx,
        entry,
        target.protocol,
        target.path,
        {
          recordId: target.recordId,
          ...(target.parentContextId ? { parentContextId: target.parentContextId } : {}),
        },
        true,
        effectiveScopes,
        signal,
      );
      return 'record' in res && res.record && isRecord(res.record) ? (res.record as FetchedRecordData) : undefined;
    } catch (err) {
      if (err instanceof MemoryMcpError && (err.status === 400 || err.status === 403 || err.status === 404)) {
        throw notFoundError();
      }
      throw err;
    }
  }
  if (!entry.allowedProtocols.includes(target.protocol)) throw notFoundError();
  const raw = ctx.options.store.getModuleRecord
    ? await ctx.options.store.getModuleRecord(target.protocol, target.path, target.recordId)
    : (ctx.options.store.listModuleRecords
        ? await ctx.options.store.listModuleRecords(target.protocol, target.path)
        : []
      ).find(r => r.id === target.recordId);
  if (!raw || isCrdtDeltaPath(target.protocol, raw.path)) return undefined;
  return ctx.attachRecordCitation(toMcpRecordDto(raw));
}

async function fetchRecordItem(
  ctx: McpServerContext,
  call: McpToolCallContext,
  rawId: string,
  parsed: Extract<ParsedSearchItemId, { type: 'record' | 'record_handle' }>,
): Promise<Record<string, unknown>> {
  const { entry, effectiveScopes, localAllowed } = call;
  if (
    (effectiveScopes !== undefined && !effectiveScopes.includes('module:read')) ||
    (localAllowed && !localAllowed.has('record_search'))
  ) {
    throw notFoundError();
  }
  const resolvedTarget =
    parsed.type === 'record_handle'
      ? ctx.options.store.getSearchHandle?.({
          ownerDid: entry.ownerDid,
          connectorEntryId: entry.entryId,
          handle: parsed.handle,
        })
      : parsed;
  if (!resolvedTarget || isCrdtDeltaPath(resolvedTarget.protocol, resolvedTarget.path)) {
    throw notFoundError();
  }
  const foundRecord = await lookupFetchRecord(ctx, call, resolvedTarget);
  if (!foundRecord) throw notFoundError();
  const bundleLabel =
    ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === foundRecord.protocol)?.label ??
    typeLabel(foundRecord.path);
  const title = recordTitle(foundRecord.data) || `${typeLabel(foundRecord.path)} (${bundleLabel})`;
  const url =
    foundRecord.citationUrl ||
    recordCitationUrl(ctx.site(), foundRecord.protocol, foundRecord.id, {
      path: foundRecord.path,
      parentContextId: foundRecord.parentContextId,
    });
  return {
    id: rawId,
    title: clipText(title, 120),
    text: `${title} (${bundleLabel})\n${JSON.stringify(foundRecord.data, null, 2)}`,
    url,
    metadata: {
      authority: 'data-only',
      source: 'record',
      protocol: foundRecord.protocol,
      path: foundRecord.path,
      recordId: foundRecord.id,
      ...(foundRecord.contextId ? { contextId: foundRecord.contextId } : {}),
      ...(foundRecord.parentContextId ? { parentContextId: foundRecord.parentContextId } : {}),
      ...(foundRecord.updatedAt ? { updatedAt: foundRecord.updatedAt } : {}),
    },
  };
}

async function fetchSessionItem(
  ctx: McpServerContext,
  call: McpToolCallContext,
  rawId: string,
  parsed: Extract<ParsedSearchItemId, { type: 'session' }>,
): Promise<Record<string, unknown>> {
  const { entry, effectiveScopes, localAllowed, signal } = call;
  if (
    (effectiveScopes !== undefined && !effectiveScopes.includes('session:read')) ||
    (!entry.allowedMemoryScopes.includes('*') && !entry.allowedMemoryScopes.includes('session')) ||
    (localAllowed && !localAllowed.has('session_search'))
  ) {
    throw notFoundError();
  }
  const sessionRes = await runSessionSearch(
    ctx,
    entry,
    {
      conversationId: parsed.conversationId,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      limit: 1,
    },
    signal,
    {
      fullMatchMaxChars: 16_000,
      ...(parsed.matchOffset !== undefined ? { matchOffset: parsed.matchOffset } : {}),
    },
  );
  const session = sessionRes.sessions.find(s => s.id === parsed.conversationId);
  if (!session) throw notFoundError();
  const textLines = [session.title];
  if (session.summary) textLines.push(session.summary);
  if (session.contextMessages?.length) {
    for (const msg of session.contextMessages) {
      textLines.push(`${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`);
    }
  }
  return {
    id: rawId,
    title: clipText(session.title || 'Conversation', 120),
    text: textLines.join('\n\n'),
    url: session.citationUrl || conversationCitationUrl(ctx.site(), session.id, session.matchedMessageId),
    metadata: {
      authority: 'data-only',
      source: 'session',
      conversationId: session.id,
      ...(session.matchedMessageId ? { messageId: session.matchedMessageId } : {}),
      ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}),
      ...(session.messageCount !== undefined ? { messageCount: session.messageCount } : {}),
    },
  };
}

export const handleFetch: McpToolHandler = async (ctx, call, args) => {
  ctx.checkReadRateLimit(call.entry);
  const rawId = String(args.id || '').trim();
  const parsed = parseSearchItemId(rawId);
  if (!parsed) throw notFoundError();
  if (parsed.type === 'profile') return fetchProfileItem(ctx, call, rawId);
  if (parsed.type === 'memory') return fetchMemoryItem(ctx, call, rawId, parsed.memoryId);
  if (parsed.type === 'record' || parsed.type === 'record_handle') {
    return fetchRecordItem(ctx, call, rawId, parsed);
  }
  return fetchSessionItem(ctx, call, rawId, parsed);
};
