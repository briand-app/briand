import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { MemoryRecord } from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { canonicalJson } from '@briand/shared/record-schema';
import {
  computeSearchHandle,
  type McpModuleRecord,
  type McpSessionMessage,
  type McpSessionRecord,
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
  readonly preparedDrafts: Array<{
    draftId: string;
    protocol: string;
    path: string;
    data: Record<string, unknown>;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
  }> = [];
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

  async listSessions(): Promise<McpSessionRecord[]> {
    return structuredClone(this.sessions);
  }

  async upsertSession(session: McpSessionRecord): Promise<McpSessionRecord> {
    const merged = mergeSessionIntoList(this.sessions, session);
    return structuredClone(merged);
  }

  async listModuleRecords(protocol: string, path: string): Promise<McpModuleRecord[]> {
    return structuredClone(
      this.moduleRecords.filter(
        r => r.protocol === protocol && (path === '*' ? !r.path.includes('/') : r.path === path),
      ),
    );
  }

  async getModuleRecord(protocol: string, path: string, recordId: string): Promise<McpModuleRecord | undefined> {
    const found = this.moduleRecords.find(
      r => r.protocol === protocol && (path === '*' || r.path === path) && r.id === recordId,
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

  async stagePreparedRecord(input: {
    protocol: string;
    path: string;
    data: Record<string, unknown>;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
  }): Promise<{ draftId: string }> {
    const digest =
      input.payloadDigest ??
      createHash('sha256')
        .update(canonicalJson({ protocol: input.protocol, path: input.path, data: input.data }))
        .digest('hex');
    const existing = this.preparedDrafts.find(
      d => d.actorSpiffeId === input.actorSpiffeId && d.idempotencyKey === input.idempotencyKey,
    );
    if (existing) {
      if (
        !existing.payloadDigest ||
        existing.payloadDigest !== digest ||
        (input.grantGeneration && existing.grantGeneration && existing.grantGeneration !== input.grantGeneration)
      ) {
        throw new MemoryMcpError(
          'This idempotencyKey was already used for a different record draft.',
          409,
          'IDEMPOTENCY_CONFLICT',
        );
      }
      return { draftId: existing.draftId };
    }
    const draftId = `draft-${randomUUID()}`;
    this.preparedDrafts.push({ ...structuredClone(input), payloadDigest: digest, draftId });
    return { draftId };
  }
}
