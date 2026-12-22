import { randomBytes, randomUUID } from 'node:crypto';
import { type MemoryRecord, scrubSecretFields } from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  parseTemporalBound,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { isCrdtDeltaPath } from '../mcp/record-cursor.js';
import {
  computeSearchHandle,
  type McpModuleRecord,
  type McpModuleRecordPageResult,
  type McpModuleRecordPageState,
  type McpSessionMessage,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
  MemoryMcpError,
  normalizeSearchHandleTarget,
  type SearchRecordHandleTarget,
} from '../mcp/server/types.js';

function mergeSessionIntoList(sessions: McpSessionRecord[], incoming: McpSessionRecord): McpSessionRecord {
  const idx = sessions.findIndex(
    s => s.id === incoming.id || (Boolean(incoming.externalId) && s.externalId === incoming.externalId),
  );
  if (idx === -1) {
    const created = structuredClone(incoming);
    sessions.unshift(created);
    return created;
  }
  const existing = sessions[idx];
  const mergedMessages: McpSessionMessage[] = [...(existing.messages ?? [])];
  for (const msg of incoming.messages ?? []) {
    const cleanContent = msg.content.trim();
    if (!cleanContent) continue;
    const alreadyExists = mergedMessages.some(
      m => (msg.id && m.id === msg.id) || (m.role === msg.role && m.content.trim() === cleanContent),
    );
    if (!alreadyExists) {
      mergedMessages.push({
        ...(msg.id ? { id: msg.id } : {}),
        role: msg.role,
        content: msg.content,
        ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
      });
    }
  }
  const updated: McpSessionRecord = {
    ...existing,
    title: incoming.title || existing.title,
    summary: incoming.summary || existing.summary,
    updatedAt: incoming.updatedAt || new Date().toISOString(),
    ...(incoming.source ? { source: incoming.source } : {}),
    ...(incoming.externalId ? { externalId: incoming.externalId } : {}),
    ...(mergedMessages.length > 0 ? { messages: mergedMessages } : {}),
  };
  sessions[idx] = updated;
  return updated;
}

export class InMemoryMcpStore implements MemoryMcpDataStore {
  readonly memories: MemoryRecord[] = [];
  readonly purgedDigests = new Set<string>();
  readonly sessions: McpSessionRecord[] = [];
  readonly moduleRecords: McpModuleRecord[] = [];
  profile?: McpConnectedProfile;
  private readonly memoryByKey = new Map<
    string,
    { record: MemoryRecord; payloadDigest: string; grantGeneration: number }
  >();
  private readonly batchKeys = new Map<string, { payloadDigest: string; result?: Record<string, unknown> }>();
  private readonly searchHandles = new Map<string, SearchRecordHandleTarget>();
  private readonly handleSecret = randomBytes(32);

  constructor(initial?: {
    memories?: MemoryRecord[];
    purgedDigests?: Iterable<string>;
    sessions?: McpSessionRecord[];
    moduleRecords?: McpModuleRecord[];
    profile?: McpConnectedProfile;
  }) {
    if (initial?.memories) this.memories.push(...structuredClone(initial.memories));
    if (initial?.purgedDigests) {
      for (const d of initial.purgedDigests) this.purgedDigests.add(d);
    }
    if (initial?.sessions) this.sessions.push(...structuredClone(initial.sessions));
    if (initial?.moduleRecords) this.moduleRecords.push(...structuredClone(initial.moduleRecords));
    if (initial?.profile) this.profile = structuredClone(initial.profile);
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    return this.profile ? structuredClone(this.profile) : undefined;
  }

  async listMemories(): Promise<MemoryRecord[]> {
    return structuredClone(this.memories);
  }

  async createMemory(
    record: Omit<MemoryRecord, 'id'> & { id?: string },
    context?: { idempotencyKey?: string; actorSpiffeId?: string; grantGeneration?: number; payloadDigest?: string },
  ): Promise<MemoryRecord> {
    if (context?.idempotencyKey && context?.actorSpiffeId) {
      const generation = context.grantGeneration ?? 0;
      const key = `${context.actorSpiffeId}\0${generation}\0${context.idempotencyKey}`;
      const existing = this.memoryByKey.get(key);
      const digest = context.payloadDigest ?? '';
      if (existing) {
        if (!existing.payloadDigest || existing.payloadDigest !== digest) {
          throw new MemoryMcpError(
            'This idempotencyKey was already used for a different memory proposal.',
            409,
            'IDEMPOTENCY_CONFLICT',
          );
        }
        return structuredClone(existing.record);
      }
      const created: MemoryRecord = {
        ...structuredClone(record),
        id: record.id ?? `mem-${randomUUID()}`,
      };
      this.memories.push(created);
      this.memoryByKey.set(key, { record: created, payloadDigest: digest, grantGeneration: generation });
      return structuredClone(created);
    }
    const created: MemoryRecord = {
      ...structuredClone(record),
      id: record.id ?? `mem-${randomUUID()}`,
    };
    this.memories.push(created);
    return structuredClone(created);
  }

  findStagedMemoryByIdempotency(
    actorSpiffeId: string,
    idempotencyKey: string,
    expected?: { payloadDigest?: string; grantGeneration?: number },
  ): MemoryRecord | undefined {
    const generation = expected?.grantGeneration ?? 0;
    const existing = this.memoryByKey.get(`${actorSpiffeId}\0${generation}\0${idempotencyKey}`);
    if (!existing) return undefined;
    if (expected?.payloadDigest !== undefined) {
      if (!existing.payloadDigest || existing.payloadDigest !== expected.payloadDigest) {
        throw new MemoryMcpError(
          'This idempotencyKey was already used for a different memory proposal.',
          409,
          'IDEMPOTENCY_CONFLICT',
        );
      }
    }
    return structuredClone(existing.record);
  }

  checkIdempotencyBatch(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    const key = `${input.actorSpiffeId}\0${input.grantGeneration}\0${input.operation}\0${input.idempotencyKey}`;
    const existing = this.batchKeys.get(key);
    if (existing) {
      if (existing.payloadDigest !== input.payloadDigest) return { conflict: true };
      return { conflict: false, ...(existing.result ? { existingResult: structuredClone(existing.result) } : {}) };
    }
    if (input.result !== undefined) {
      this.batchKeys.set(key, { payloadDigest: input.payloadDigest, result: structuredClone(input.result) });
    }
    return { conflict: false };
  }

  async listPurgedDigests(): Promise<ReadonlySet<string>> {
    return new Set(this.purgedDigests);
  }

  async querySessionsPage(
    input: {
      conversationId?: string;
      state?: McpSessionsPageState;
      maxConversations?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<McpSessionsPageResult> {
    if (input.conversationId) {
      const found = this.sessions.find(s => s.id === input.conversationId);
      return {
        sessions: found ? [structuredClone(found)] : [],
        hasMore: false,
        coverage: 'complete',
      };
    }
    const max = Math.max(1, Math.min(input.maxConversations ?? 100, 200));
    const overflow = input.state?.overflow ?? [];
    if (overflow.length > 0) {
      const taken = overflow.slice(0, max);
      const rest = overflow.slice(taken.length);
      const hasMore = rest.length > 0 || input.state?.providerCursor !== undefined;
      return {
        sessions: structuredClone(taken),
        hasMore,
        coverage: hasMore ? 'partial' : 'complete',
        ...(hasMore
          ? {
              nextState: {
                ...(input.state?.providerCursor !== undefined ? { providerCursor: input.state.providerCursor } : {}),
                overflow: structuredClone(rest),
              },
            }
          : {}),
      };
    }
    const offset = typeof input.state?.providerCursor === 'number' ? input.state.providerCursor : 0;
    const slice = this.sessions.slice(offset, offset + max);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < this.sessions.length;
    return {
      sessions: structuredClone(slice),
      hasMore,
      coverage: hasMore ? 'partial' : 'complete',
      ...(hasMore ? { nextState: { providerCursor: nextOffset, overflow: [] } } : {}),
    };
  }

  async upsertSession(session: McpSessionRecord): Promise<McpSessionRecord> {
    const merged = mergeSessionIntoList(this.sessions, session);
    return structuredClone(merged);
  }

  async queryLiveModuleRecordsPage(input: {
    protocol: string;
    path: string;
    parentContextId?: string;
    query?: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    limit: number;
    state?: McpModuleRecordPageState;
    maxScanRows?: number;
    signal?: AbortSignal;
  }): Promise<McpModuleRecordPageResult> {
    const limit = Math.max(1, Math.min(50, Math.floor(input.limit || 25)));
    const allAtPath = this.moduleRecords.filter(
      r =>
        r.protocol === input.protocol &&
        !isCrdtDeltaPath(input.protocol, r.path) &&
        (input.path === '*'
          ? !r.path.includes('/')
          : r.path === input.path || r.path === input.path.replace(/s$/i, '')) &&
        (!input.parentContextId || r.parentContextId === input.parentContextId),
    );
    const sinceBound = parseTemporalBound(input.since, 'start');
    const untilBound = parseTemporalBound(input.until, 'end');
    const sinceMs = sinceBound.ok ? sinceBound.ms : undefined;
    const untilMs = untilBound.ok ? untilBound.ms : undefined;
    const normalizedQuery = input.query && input.query !== '*' ? input.query.trim().toLowerCase() : '';
    const matched = allAtPath.filter(r => {
      const scrubbed = scrubSecretFields(r.data);
      if (normalizedQuery && !matchesSearchQuery(normalizedQuery, [r.path, JSON.stringify(scrubbed)])) {
        return false;
      }
      return matchesTemporalWindow(extractRecordTimestampMs(scrubbed, r.updatedAt), sinceMs, untilMs);
    });
    if (input.sort === 'recent' || input.sort === 'oldest') {
      matched.sort((a, b) => compareRecordsByTemporalSort(a, b, input.sort!));
    }
    const offset = typeof input.state?.providerCursor === 'number' ? input.state.providerCursor : 0;
    const slice = matched.slice(offset, offset + limit);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < matched.length;
    return {
      records: structuredClone(slice),
      hasMore,
      coverage: hasMore ? 'partial' : 'complete',
      scannedCount: allAtPath.length,
      ...(hasMore ? { nextState: { pathIndex: 0, providerCursor: nextOffset, overflow: [] } } : {}),
    };
  }

  async getLiveModuleRecord(
    protocol: string,
    path: string,
    recordId: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord | undefined> {
    const found = this.moduleRecords.find(
      r =>
        r.protocol === protocol &&
        !isCrdtDeltaPath(protocol, r.path) &&
        (path === '*' || r.path === path || r.path === path.replace(/s$/i, '')) &&
        r.id === recordId &&
        (!parentContextId || r.parentContextId === parentContextId),
    );
    return found ? structuredClone(found) : undefined;
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    const normalized = normalizeSearchHandleTarget(input.target);
    if (!normalized) throw new Error('Invalid search handle target.');
    const handle = computeSearchHandle(this.handleSecret, input.ownerDid, input.connectorEntryId, normalized);
    this.searchHandles.set(`${input.ownerDid}\0${input.connectorEntryId}\0${handle}`, normalized);
    return handle;
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    const hit = this.searchHandles.get(`${input.ownerDid}\0${input.connectorEntryId}\0${input.handle.trim()}`);
    return hit ? structuredClone(hit) : undefined;
  }
}
