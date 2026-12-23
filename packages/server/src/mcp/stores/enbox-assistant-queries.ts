import type { Enbox } from '@enbox/api';
import { DateSort } from '@enbox/dwn-sdk-js';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import {
  isPlaceholderDisplayName,
  normalizeSafeHttpUrl,
  type McpConnectedProfile,
  type McpProfileLink,
} from '@briand/shared/profile-identity';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { SessionSnapshot } from '@briand/shared/session-crdt';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { suppressedDigestsFromPurgeRows } from '../../memory.js';
import {
  MemoryMcpError,
  type McpSearchCoverage,
  type McpSessionMessage,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type McpSessionsPageState,
} from '../server/types.js';
import { isPermissionError, projectConversationForSearch, readSessionSnapshotsFromEnbox } from '../session-reader.js';

export interface NativeSessionMessage {
  id: string;
  logicalId?: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  replyTo?: string;
}

export interface RawConversationRow {
  id: string;
  title: string;
  summary: string;
  updatedAt: string;
  source?: McpSessionRecord['source'];
  externalId?: string;
}

const DEFAULT_CONVERSATIONS_PER_PAGE = 100;
const MAX_MESSAGES_PER_SESSION_QUERY = 10_000;

function cleanProfileString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trimEnd();
}

export function projectConnectedProfile(
  ownerDid: string,
  profileData: unknown,
  linkRows: ReadonlyArray<{ data: unknown; contextId?: string }>,
  options: { rootContextId?: string; updatedAt?: string } = {},
): McpConnectedProfile {
  if (!isRecord(profileData)) {
    return { ownerDid, exists: false, isPlaceholderDisplayName: true };
  }
  const displayName = cleanProfileString(profileData.displayName, 120);
  const bio = cleanProfileString(profileData.bio, 1000);
  const tagline = cleanProfileString(profileData.tagline, 240);
  const location = cleanProfileString(profileData.location, 160);
  const pronouns = cleanProfileString(profileData.pronouns, 80);
  const website = normalizeSafeHttpUrl(profileData.website, 500);
  const links: McpProfileLink[] = [];
  for (const row of linkRows) {
    if (options.rootContextId && row.contextId && !row.contextId.startsWith(options.rootContextId)) continue;
    if (!isRecord(row.data)) continue;
    const url = normalizeSafeHttpUrl(row.data.url, 500);
    const title = cleanProfileString(row.data.title, 120);
    if (!url || !title) continue;
    const icon = cleanProfileString(row.data.icon, 64);
    const sortOrder =
      typeof row.data.sortOrder === 'number' && Number.isFinite(row.data.sortOrder) ? row.data.sortOrder : undefined;
    links.push({
      title,
      url,
      ...(icon ? { icon } : {}),
      ...(sortOrder !== undefined ? { sortOrder } : {}),
    });
  }
  links.sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER));
  return {
    ownerDid,
    exists: true,
    ...(displayName ? { displayName } : {}),
    ...(bio ? { bio } : {}),
    ...(tagline ? { tagline } : {}),
    ...(location ? { location } : {}),
    ...(website ? { website } : {}),
    ...(pronouns ? { pronouns } : {}),
    ...(links.length > 0 ? { links } : {}),
    isPlaceholderDisplayName: isPlaceholderDisplayName(displayName),
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  };
}

export async function queryProfileFromEnbox(enbox: Enbox): Promise<McpConnectedProfile> {
  const page = await enbox.dwn.records.query({
    from: enbox.connectedDid,
    filter: {
      module: PROFILE_PROTOCOL_URI,
      modulePath: 'profile',
      schema: 'https://identity.foundation/schemas/profile/profile',
    },
    pagination: { limit: 1 },
  });
  if (page.status.code === 401 || page.status.code === 403) {
    throw Object.assign(new Error(page.status.detail || 'Unauthorized'), {
      status: { code: page.status.code },
    });
  }
  if (page.status.code >= 300) {
    throw new MemoryMcpError('The DWN could not confirm this profile read.', 503, 'DWN_UNAVAILABLE');
  }
  const rec = page.records?.[0];
  if (!rec) {
    return { ownerDid: enbox.connectedDid, exists: false, isPlaceholderDisplayName: true };
  }
  let raw: unknown;
  try {
    raw = await rec.data.json();
  } catch {
    return { ownerDid: enbox.connectedDid, exists: false, isPlaceholderDisplayName: true };
  }
  const linkRows: Array<{ data: unknown; contextId?: string }> = [];
  try {
    const linkPage = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: {
        module: PROFILE_PROTOCOL_URI,
        modulePath: 'profile/link',
        schema: 'https://identity.foundation/schemas/profile/link',
        ...(rec.contextId ? { contextId: rec.contextId } : {}),
      },
      pagination: { limit: 20 },
    });
    if (linkPage.status.code === 200 && Array.isArray(linkPage.records)) {
      for (const lr of linkPage.records) {
        try {
          linkRows.push({
            data: await lr.data.json(),
            ...(lr.contextId ? { contextId: lr.contextId } : {}),
          });
        } catch {
          // Skip malformed link record.
        }
      }
    }
  } catch {
    // External links are optional; return core profile fields even if link lookup fails.
  }
  return projectConnectedProfile(enbox.connectedDid, raw, linkRows, {
    rootContextId: rec.contextId,
    updatedAt: rec.timestamp || rec.dateCreated || undefined,
  });
}

export async function queryMemoriesWithCoverageFromEnbox(
  enbox: Enbox,
): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
  const collected: MemoryRecord[] = [];
  const page = await enbox
    .using(BriandProtocol)
    .records.query('memory', { from: enbox.connectedDid, pagination: { limit: 100 } });
  let complete = true;
  for await (const record of iterateRecordPage(page)) {
    if (collected.length >= 1000) {
      complete = false;
      break;
    }
    const val = (await record.value()) as Omit<MemoryRecord, 'id'>;
    collected.push(normalizeMemoryRecord({ ...val, id: record.id }));
  }
  return { memories: collected, complete };
}

export async function queryPurgedDigestsWithCoverageFromEnbox(
  enbox: Enbox,
): Promise<{ digests: string[]; complete: boolean }> {
  const rows: Array<{ data: Record<string, unknown> }> = [];
  const page = await enbox
    .using(BriandProtocol)
    .records.query('purge', { from: enbox.connectedDid, pagination: { limit: 100 } });
  let complete = true;
  for await (const record of iterateRecordPage(page)) {
    if (rows.length >= 5000) {
      complete = false;
      break;
    }
    const tombstone = await record.value();
    if (isRecord(tombstone)) rows.push({ data: tombstone as unknown as Record<string, unknown> });
  }
  return { digests: [...suppressedDigestsFromPurgeRows(rows)], complete };
}

export function toRawConversationRow(
  id: string,
  data: Record<string, unknown> | undefined,
  fallbackUpdatedAt: string,
): RawConversationRow {
  return {
    id,
    title: String(data?.title || 'Conversation'),
    summary: String(data?.summary || ''),
    updatedAt: String(data?.updatedAt || fallbackUpdatedAt),
    ...(typeof data?.source === 'string' && ['claude', 'chatgpt', 'mcp', 'enbox'].includes(data.source)
      ? { source: data.source as McpSessionRecord['source'] }
      : {}),
    ...(typeof data?.externalId === 'string' && data.externalId ? { externalId: data.externalId } : {}),
  };
}

export function appendNativeSessionMessage(
  byConv: Map<string, NativeSessionMessage[]>,
  targetIds: ReadonlySet<string>,
  id: string,
  data: Record<string, unknown> | undefined,
  fallbackCreatedAt: string,
): void {
  const convId = typeof data?.conversationId === 'string' ? data.conversationId : '';
  const role = data?.role === 'assistant' ? 'assistant' : data?.role === 'user' ? 'user' : undefined;
  const content = typeof data?.content === 'string' ? data.content.trim() : '';
  if (!convId || !targetIds.has(convId) || !role || !content) return;
  const list = byConv.get(convId) ?? [];
  list.push({
    id,
    ...(typeof data?.logicalId === 'string' && data.logicalId ? { logicalId: data.logicalId } : {}),
    conversationId: convId,
    role,
    content,
    createdAt: typeof data?.createdAt === 'string' ? data.createdAt : fallbackCreatedAt,
    ...(typeof data?.replyTo === 'string' && data.replyTo ? { replyTo: data.replyTo } : {}),
  });
  byConv.set(convId, list);
}

function drainSessionOverflow(
  state: McpSessionsPageState | undefined,
  maxConversations: number,
  seenCursors: ReadonlySet<string>,
): McpSessionsPageResult | undefined {
  if (!state?.overflow?.length) return undefined;
  const taken = state.overflow.slice(0, maxConversations);
  const rest = state.overflow.slice(taken.length);
  const hasMore = rest.length > 0 || state.providerCursor !== undefined;
  return {
    sessions: taken,
    hasMore,
    coverage: hasMore ? 'partial' : 'complete',
    ...(hasMore
      ? {
          nextState: {
            ...(state.providerCursor !== undefined ? { providerCursor: state.providerCursor } : {}),
            overflow: rest,
            seenProviderCursors: [...seenCursors],
          },
        }
      : {}),
  };
}

function projectSessionsFromRows(input: {
  conversations: readonly RawConversationRow[];
  messagesByConv: ReadonlyMap<string, readonly NativeSessionMessage[]>;
  snapshots: Readonly<Record<string, SessionSnapshot>>;
  metadataOnly: boolean;
  messagesTruncated: boolean;
  hasMoreConversations: boolean;
  nextProviderCursor: unknown;
  seenCursors: ReadonlySet<string>;
}): McpSessionsPageResult {
  const {
    conversations,
    messagesByConv,
    snapshots,
    metadataOnly,
    messagesTruncated,
    hasMoreConversations,
    nextProviderCursor,
    seenCursors,
  } = input;

  const sessions: McpSessionRecord[] = [];
  for (const conv of conversations) {
    const snapshot = snapshots[conv.id];
    if (metadataOnly) {
      if (snapshot?.deleted) continue;
      sessions.push({
        id: conv.id,
        title: snapshot?.hasExplicitTitle && snapshot.title ? snapshot.title : conv.title,
        summary: conv.summary,
        updatedAt: conv.updatedAt,
        ...(conv.source ? { source: conv.source } : {}),
        ...(conv.externalId ? { externalId: conv.externalId } : {}),
      });
      continue;
    }
    const projected = projectConversationForSearch(conv, messagesByConv.get(conv.id) ?? [], snapshot);
    if (projected.deleted) continue;
    const msgs: McpSessionMessage[] = projected.messages.map(m => ({
      id: m.id,
      ...(m.logicalId ? { logicalId: m.logicalId } : {}),
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    }));
    sessions.push({
      id: conv.id,
      title: projected.title,
      summary: conv.summary,
      ...(msgs.length ? { messages: msgs } : {}),
      ...(projected.crdtBacked ? { crdtBacked: true } : {}),
      ...(conv.source ? { source: conv.source } : {}),
      ...(conv.externalId ? { externalId: conv.externalId } : {}),
      updatedAt: conv.updatedAt,
    });
  }

  const coverage: McpSearchCoverage = metadataOnly
    ? 'metadata_only'
    : hasMoreConversations || messagesTruncated
      ? 'partial'
      : 'complete';

  return {
    sessions,
    hasMore: hasMoreConversations,
    coverage,
    ...(hasMoreConversations
      ? { nextState: { providerCursor: nextProviderCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
      : {}),
  };
}

export async function collectPaginatedConversations(
  initialCursor: unknown,
  maxConversations: number,
  seenCursors: Set<string>,
  fetchPage: (limit: number, cursor: unknown) => Promise<{ rows: RawConversationRow[]; cursor?: unknown }>,
  signal?: AbortSignal,
): Promise<{ rawConvs: RawConversationRow[]; hasMoreConversations: boolean; nextProviderCursor: unknown }> {
  const rawConvs: RawConversationRow[] = [];
  let cursor: unknown = initialCursor;
  let pages = 0;
  let abortedBeforeFirstPage = false;
  do {
    if (signal?.aborted) {
      if (pages === 0) abortedBeforeFirstPage = true;
      break;
    }
    const page = await fetchPage(Math.min(50, maxConversations - rawConvs.length), cursor);
    rawConvs.push(...page.rows);
    cursor = page.cursor;
    pages++;
    if (cursor) {
      const key = canonicalJson(cursor);
      if (seenCursors.has(key)) {
        cursor = undefined;
        break;
      }
      seenCursors.add(key);
    }
  } while (cursor && rawConvs.length < maxConversations && pages < 5);

  return {
    rawConvs,
    hasMoreConversations: abortedBeforeFirstPage || Boolean(cursor),
    nextProviderCursor: cursor,
  };
}

export async function collectPaginatedSessionMessages(
  targetIds: ReadonlySet<string>,
  fetchPage: (cursor: unknown) => Promise<
    | { metadataOnly: true }
    | {
        metadataOnly?: false;
        records: Array<{ id: string; data: Record<string, unknown> | undefined; fallbackCreatedAt: string }>;
        cursor?: unknown;
      }
  >,
  signal?: AbortSignal,
): Promise<{ byConv: Map<string, NativeSessionMessage[]>; metadataOnly: boolean; messagesTruncated: boolean }> {
  const byConv = new Map<string, NativeSessionMessage[]>();
  let metadataOnly = false;
  let messagesTruncated = false;

  // Hydrate full message bodies (never truncating at 600 chars, 300 messages, or 12 messages/thread).
  // Distinguish permission denials (metadata_only) from transient provider errors (503 DWN_UNAVAILABLE).
  try {
    let msgCursor: unknown;
    const seenMsgCursors = new Set<string>();
    let totalMsgs = 0;
    do {
      if (signal?.aborted) {
        messagesTruncated = true;
        break;
      }
      const page = await fetchPage(msgCursor);
      if (page.metadataOnly) {
        metadataOnly = true;
        break;
      }
      for (const rec of page.records) {
        appendNativeSessionMessage(byConv, targetIds, rec.id, rec.data, rec.fallbackCreatedAt);
        if (++totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) {
          messagesTruncated = Boolean(page.cursor);
          break;
        }
      }
      if (totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) break;
      msgCursor = page.cursor;
      if (msgCursor) {
        const key = canonicalJson(msgCursor);
        if (seenMsgCursors.has(key)) {
          messagesTruncated = true;
          break;
        }
        seenMsgCursors.add(key);
      }
    } while (msgCursor);
  } catch (error) {
    if (isPermissionError(error)) {
      metadataOnly = true;
    } else if (error instanceof MemoryMcpError) {
      throw error;
    } else {
      throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
    }
  }

  return { byConv, metadataOnly, messagesTruncated };
}

async function fetchConversationsPageFromEnbox(
  enbox: Enbox,
  options: { conversationId?: string; state?: McpSessionsPageState; signal?: AbortSignal },
  maxConversations: number,
  seenCursors: Set<string>,
): Promise<{ rawConvs: RawConversationRow[]; hasMoreConversations: boolean; nextProviderCursor: unknown }> {
  if (options.conversationId) {
    const readRes = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: {
        recordId: options.conversationId,
        module: BRIAND_PROTOCOL_URI,
        modulePath: 'conversation',
      },
    });
    if (readRes.status.code === 401 || readRes.status.code === 403) {
      throw Object.assign(new Error(readRes.status.detail || 'Unauthorized'), {
        status: { code: readRes.status.code },
      });
    }
    if (readRes.status.code !== 404 && readRes.status.code !== 200) {
      throw new MemoryMcpError('The DWN could not confirm this conversation read.', 503, 'DWN_UNAVAILABLE');
    }
    const rawConvs: RawConversationRow[] = [];
    if (readRes.status.code === 200 && readRes.record && readRes.record.rawMessage?.descriptor?.method === 'Write') {
      const val = (await readRes.record.data.json()) as Record<string, unknown>;
      rawConvs.push(toRawConversationRow(readRes.record.id, val, readRes.record.timestamp || new Date().toISOString()));
    }
    return { rawConvs, hasMoreConversations: false, nextProviderCursor: undefined };
  }

  return collectPaginatedConversations(
    options.state?.providerCursor,
    maxConversations,
    seenCursors,
    async (limit, cursor) => {
      const page = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: { module: BRIAND_PROTOCOL_URI, modulePath: 'conversation' },
        dateSort: DateSort.CreatedDescending,
        pagination: { limit, ...(cursor ? { cursor: cursor as any } : {}) },
      });
      if (page.status.code >= 300) {
        if (page.status.code === 401 || page.status.code === 403) {
          throw Object.assign(new Error(page.status.detail || 'Unauthorized'), { status: { code: page.status.code } });
        }
        throw new MemoryMcpError('The DWN could not confirm this conversation read.', 503, 'DWN_UNAVAILABLE');
      }
      const rows: RawConversationRow[] = [];
      for (const record of page.records ?? []) {
        const val = (await record.data.json()) as Record<string, unknown>;
        rows.push(toRawConversationRow(record.id, val, record.timestamp || new Date().toISOString()));
      }
      return { rows, cursor: page.cursor };
    },
    options.signal,
  );
}

function fetchMessagesForConversationsFromEnbox(
  enbox: Enbox,
  targetIds: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ byConv: Map<string, NativeSessionMessage[]>; metadataOnly: boolean; messagesTruncated: boolean }> {
  return collectPaginatedSessionMessages(
    targetIds,
    async msgCursor => {
      const msgPage = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: { module: BRIAND_PROTOCOL_URI, modulePath: 'message' },
        dateSort: DateSort.CreatedAscending,
        pagination: { limit: 100, ...(msgCursor ? { cursor: msgCursor as any } : {}) },
      });
      if (msgPage.status.code >= 300) {
        if (msgPage.status.code === 401 || msgPage.status.code === 403) return { metadataOnly: true };
        throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
      }
      const records: Array<{ id: string; data: Record<string, unknown> | undefined; fallbackCreatedAt: string }> = [];
      for (const rec of msgPage.records ?? []) {
        records.push({
          id: rec.id,
          data: (await rec.data.json()) as Record<string, unknown>,
          fallbackCreatedAt: rec.dateCreated || rec.timestamp || new Date().toISOString(),
        });
      }
      return { records, cursor: msgPage.cursor };
    },
    signal,
  );
}

export async function runSessionsPageQuery(
  input: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  },
  deps: {
    fetchConversations: (
      maxConversations: number,
      seenCursors: Set<string>,
    ) => Promise<{ rawConvs: RawConversationRow[]; hasMoreConversations: boolean; nextProviderCursor: unknown }>;
    fetchMessages: (
      targetIds: ReadonlySet<string>,
    ) => Promise<{ byConv: Map<string, NativeSessionMessage[]>; metadataOnly: boolean; messagesTruncated: boolean }>;
    fetchSnapshots?: (targetIds: readonly string[]) => Promise<Record<string, SessionSnapshot>>;
  },
): Promise<McpSessionsPageResult> {
  const maxConversations = Math.max(1, Math.min(input.maxConversations ?? DEFAULT_CONVERSATIONS_PER_PAGE, 200));
  const seenCursors = new Set<string>(input.state?.seenProviderCursors ?? []);

  const drained = drainSessionOverflow(input.state, maxConversations, seenCursors);
  if (drained) return drained;

  const { rawConvs, hasMoreConversations, nextProviderCursor } = await deps.fetchConversations(
    maxConversations,
    seenCursors,
  );

  if (!rawConvs.length) {
    return {
      sessions: [],
      hasMore: hasMoreConversations,
      coverage: hasMoreConversations ? 'partial' : 'complete',
      ...(hasMoreConversations
        ? {
            nextState: {
              ...(nextProviderCursor !== undefined ? { providerCursor: nextProviderCursor } : {}),
              overflow: [],
              seenProviderCursors: [...seenCursors],
            },
          }
        : {}),
    };
  }

  const targetIds = new Set(rawConvs.map(c => c.id));
  const { byConv, metadataOnly, messagesTruncated } = await deps.fetchMessages(targetIds);

  let snapshots: Record<string, SessionSnapshot> = {};
  if (!metadataOnly && deps.fetchSnapshots) {
    try {
      snapshots = await deps.fetchSnapshots([...targetIds]);
    } catch (error) {
      if (!isPermissionError(error)) {
        throw new MemoryMcpError('The DWN could not confirm session history.', 503, 'DWN_UNAVAILABLE');
      }
    }
  }

  return projectSessionsFromRows({
    conversations: rawConvs,
    messagesByConv: byConv,
    snapshots,
    metadataOnly,
    messagesTruncated,
    hasMoreConversations,
    nextProviderCursor,
    seenCursors,
  });
}

export async function querySessionsPageFromEnbox(
  enbox: Enbox,
  options: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  } = {},
): Promise<McpSessionsPageResult> {
  return runSessionsPageQuery(options, {
    fetchConversations: (maxConversations, seenCursors) =>
      fetchConversationsPageFromEnbox(enbox, options, maxConversations, seenCursors),
    fetchMessages: targetIds => fetchMessagesForConversationsFromEnbox(enbox, targetIds, options.signal),
    // Read durable Session CRDT snapshots when available (same anchor validation + SessionDocument replay as browser).
    fetchSnapshots: async targetIds => (await readSessionSnapshotsFromEnbox(enbox, targetIds)).snapshots,
  });
}
