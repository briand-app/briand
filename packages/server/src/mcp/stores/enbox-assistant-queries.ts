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

export function isPermissionError(error: unknown): boolean {
  const err = error as
    | { status?: { code?: number } | number | string; statusCode?: number; code?: string; name?: string }
    | undefined;
  if (err?.status === 'waiting_permission') return true;
  const numericStatus =
    typeof err?.status === 'number'
      ? err.status
      : typeof err?.status === 'object' && typeof err?.status?.code === 'number'
        ? err.status.code
        : typeof err?.statusCode === 'number'
          ? err.statusCode
          : undefined;
  if (numericStatus === 401 || numericStatus === 403) return true;
  if (err?.name === 'PermissionGrantNotFoundError') return true;
  if (
    ['REVOKED', 'NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'FORBIDDEN_SCOPE'].includes(err?.code ?? '')
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\b(401|403|unauthorized|forbidden|permission\s*grant|revoked)\b/i.test(msg);
}

interface NativeSessionMessage {
  id: string;
  logicalId?: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  replyTo?: string;
}

interface RawConversationRow {
  id: string;
  title: string;
  summary: string;
  updatedAt: string;
  source?: McpSessionRecord['source'];
  externalId?: string;
}

const DEFAULT_CONVERSATIONS_PER_PAGE = 100;
const MAX_MESSAGES_PER_SESSION_QUERY = 10_000;

function assertDwnReadStatus(status: { code: number; detail?: string }, fallbackMsg: string): void {
  if (status.code === 401 || status.code === 403) {
    throw Object.assign(new Error(status.detail || 'Unauthorized'), { status: { code: status.code } });
  }
  if (status.code >= 300) throw new MemoryMcpError(fallbackMsg, 503, 'DWN_UNAVAILABLE');
}

function cleanProfileString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trimEnd();
}

function projectConnectedProfile(
  ownerDid: string,
  profileData: unknown,
  linkRows: ReadonlyArray<{ data: unknown; contextId?: string }>,
  options: { rootContextId?: string; updatedAt?: string } = {},
): McpConnectedProfile {
  if (!isRecord(profileData)) return { ownerDid, exists: false, isPlaceholderDisplayName: true };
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
    links.push({ title, url, ...(icon ? { icon } : {}), ...(sortOrder !== undefined ? { sortOrder } : {}) });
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
  assertDwnReadStatus(page.status, 'The DWN could not confirm this profile read.');
  const rec = page.records?.[0];
  if (!rec) return { ownerDid: enbox.connectedDid, exists: false, isPlaceholderDisplayName: true };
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
          linkRows.push({ data: await lr.data.json(), ...(lr.contextId ? { contextId: lr.contextId } : {}) });
        } catch {
          /* skip malformed link */
        }
      }
    }
  } catch {
    /* external links are optional */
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

function toRawConversationRow(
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

export async function querySessionsPageFromEnbox(
  enbox: Enbox,
  options: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  } = {},
): Promise<McpSessionsPageResult> {
  const maxConversations = Math.max(1, Math.min(options.maxConversations ?? DEFAULT_CONVERSATIONS_PER_PAGE, 200));
  const seenCursors = new Set<string>(options.state?.seenProviderCursors ?? []);

  if (options.state?.overflow?.length) {
    const taken = options.state.overflow.slice(0, maxConversations);
    const rest = options.state.overflow.slice(taken.length);
    const hasMore = rest.length > 0 || options.state.providerCursor !== undefined;
    return {
      sessions: taken,
      hasMore,
      coverage: hasMore ? 'partial' : 'complete',
      ...(hasMore
        ? {
            nextState: {
              ...(options.state.providerCursor !== undefined ? { providerCursor: options.state.providerCursor } : {}),
              overflow: rest,
              seenProviderCursors: [...seenCursors],
            },
          }
        : {}),
    };
  }

  const rawConvs: RawConversationRow[] = [];
  let nextCursor: unknown = options.state?.providerCursor;
  let hasMoreConversations = false;

  if (options.conversationId) {
    const readRes = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId: options.conversationId, module: BRIAND_PROTOCOL_URI, modulePath: 'conversation' },
    });
    if (readRes.status.code !== 404) {
      assertDwnReadStatus(readRes.status, 'The DWN could not confirm this conversation read.');
      if (readRes.record?.rawMessage?.descriptor?.method === 'Write') {
        const val = (await readRes.record.data.json()) as Record<string, unknown>;
        rawConvs.push(
          toRawConversationRow(readRes.record.id, val, readRes.record.timestamp || new Date().toISOString()),
        );
      }
    }
  } else {
    let pages = 0;
    do {
      if (options.signal?.aborted) {
        hasMoreConversations = pages === 0 || Boolean(nextCursor);
        break;
      }
      const page = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: { module: BRIAND_PROTOCOL_URI, modulePath: 'conversation' },
        dateSort: DateSort.CreatedDescending,
        pagination: {
          limit: Math.min(50, maxConversations - rawConvs.length),
          ...(nextCursor ? { cursor: nextCursor as any } : {}),
        },
      });
      assertDwnReadStatus(page.status, 'The DWN could not confirm this conversation read.');
      for (const record of page.records ?? []) {
        const val = (await record.data.json()) as Record<string, unknown>;
        rawConvs.push(toRawConversationRow(record.id, val, record.timestamp || new Date().toISOString()));
      }
      nextCursor = page.cursor;
      pages++;
      if (nextCursor) {
        const key = canonicalJson(nextCursor);
        if (seenCursors.has(key)) {
          nextCursor = undefined;
          break;
        }
        seenCursors.add(key);
      }
    } while (nextCursor && rawConvs.length < maxConversations && pages < 5);
    if (!options.signal?.aborted) hasMoreConversations = Boolean(nextCursor);
  }

  if (!rawConvs.length) {
    return {
      sessions: [],
      hasMore: hasMoreConversations,
      coverage: hasMoreConversations ? 'partial' : 'complete',
      ...(hasMoreConversations
        ? {
            nextState: {
              ...(nextCursor !== undefined ? { providerCursor: nextCursor } : {}),
              overflow: [],
              seenProviderCursors: [...seenCursors],
            },
          }
        : {}),
    };
  }

  const targetIds = new Set(rawConvs.map(c => c.id));
  const messagesByConv = new Map<string, NativeSessionMessage[]>();
  let metadataOnly = false;
  let messagesTruncated = false;
  try {
    let msgCursor: unknown;
    const seenMsgCursors = new Set<string>();
    let totalMsgs = 0;
    do {
      if (options.signal?.aborted) {
        messagesTruncated = true;
        break;
      }
      const msgPage = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: { module: BRIAND_PROTOCOL_URI, modulePath: 'message' },
        dateSort: DateSort.CreatedAscending,
        pagination: { limit: 100, ...(msgCursor ? { cursor: msgCursor as any } : {}) },
      });
      if (msgPage.status.code === 401 || msgPage.status.code === 403) {
        metadataOnly = true;
        break;
      }
      if (msgPage.status.code >= 300) {
        throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
      }
      for (const rec of msgPage.records ?? []) {
        const data = (await rec.data.json()) as Record<string, unknown> | undefined;
        const convId = typeof data?.conversationId === 'string' ? data.conversationId : '';
        const role = data?.role === 'assistant' ? 'assistant' : data?.role === 'user' ? 'user' : undefined;
        const content = typeof data?.content === 'string' ? data.content.trim() : '';
        if (convId && targetIds.has(convId) && role && content) {
          const list = messagesByConv.get(convId) ?? [];
          list.push({
            id: rec.id,
            ...(typeof data?.logicalId === 'string' && data.logicalId ? { logicalId: data.logicalId } : {}),
            conversationId: convId,
            role,
            content,
            createdAt:
              typeof data?.createdAt === 'string'
                ? data.createdAt
                : rec.dateCreated || rec.timestamp || new Date().toISOString(),
            ...(typeof data?.replyTo === 'string' && data.replyTo ? { replyTo: data.replyTo } : {}),
          });
          messagesByConv.set(convId, list);
        }
        if (++totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) {
          messagesTruncated = Boolean(msgPage.cursor);
          break;
        }
      }
      if (totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) break;
      msgCursor = msgPage.cursor;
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
    if (isPermissionError(error)) metadataOnly = true;
    else if (error instanceof MemoryMcpError) throw error;
    else throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
  }

  const sessions: McpSessionRecord[] = [];
  for (const conv of rawConvs) {
    if (metadataOnly) {
      sessions.push({
        id: conv.id,
        title: conv.title,
        summary: conv.summary,
        updatedAt: conv.updatedAt,
        ...(conv.source ? { source: conv.source } : {}),
        ...(conv.externalId ? { externalId: conv.externalId } : {}),
      });
      continue;
    }
    const msgs: McpSessionMessage[] = (messagesByConv.get(conv.id) ?? [])
      .slice()
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id))
      .map(m => ({
        id: m.id,
        ...(m.logicalId ? { logicalId: m.logicalId } : {}),
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      }));
    sessions.push({
      id: conv.id,
      title: conv.title,
      summary: conv.summary,
      ...(msgs.length ? { messages: msgs } : {}),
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
      ? { nextState: { providerCursor: nextCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
      : {}),
  };
}
