import type { Enbox } from '@enbox/browser';
import {
  BriandProtocol,
  type JsonData,
  type PurgeTombstoneRecord,
  type RecordType,
} from '@briand/shared/briand-protocol';
import {
  buildCoordinatorSpiffeId,
  ownerDidHash,
  type ActorOriginClass,
  type SpiffeActorProvenance,
} from '@briand/shared/capability-contract';
import {
  computeMemoryRevisionFingerprint,
  confirmMemoryStatus,
  normalizeMemoryRecord,
  resolveMemorySet,
} from '@briand/shared/memory';
import { filterPurgedMemories, purgeTargetDigest } from '@briand/shared/purge-plan';
import type { ModuleAccess } from '@briand/shared/record-schema';
import { iterateRecordPage } from '@briand/shared/typed-module';
import type { Memory } from '../api';
import { withBrowserLock } from '../browser-lock';
import { BrowserDataError, nowIso, type BrowserRecordEvent } from './types';

export interface MemoriesContext {
  localAccess: (expectedOwner?: string) => Promise<Enbox>;
  list: <T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string) => Promise<({ id: string } & T)[]>;
  update: <T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string) => Promise<T>;
  createDurable: <T>(type: RecordType, data: JsonData, owner: string) => Promise<T>;
  updateDurable: <T>(type: RecordType, id: string, changes: JsonData, owner: string) => Promise<T>;
  readLocalState: <T>(owner: string, key: string) => Promise<T | undefined>;
  writeLocalState: (owner: string, key: string, value: unknown) => Promise<void>;
  isAuthorized: (protocolUri: string, access?: ModuleAccess) => Promise<boolean>;
  changed: (event: BrowserRecordEvent) => void;
}

export async function buildBrowserProvenanceRecord(
  owner: string,
  originClass: ActorOriginClass = 'user',
  coordinatorId = 'browser-workspace',
): Promise<SpiffeActorProvenance> {
  const hash = await ownerDidHash(owner);
  return {
    spiffeId: buildCoordinatorSpiffeId(hash, coordinatorId),
    workloadKind: 'coordinator',
    originClass,
    recordedAt: nowIso(),
  };
}

async function patchMemoryRecord(ctx: MemoriesContext, id: string, changes: JsonData, owner: string): Promise<Memory> {
  const api = await ctx.localAccess(owner);
  const local = await api.using(BriandProtocol).records.read('memory', id);
  if (local) return ctx.updateDurable<Memory>('memory', id, changes, owner);
  return ctx.update<Memory>('memory', id, changes, owner);
}

async function markPredecessorSuperseded(
  ctx: MemoriesContext,
  owner: string,
  predecessor: Memory,
  supersededById: string,
  timestamp: string,
): Promise<Memory> {
  try {
    return await patchMemoryRecord(
      ctx,
      predecessor.id,
      { status: 'superseded', supersededById, effectiveUntil: timestamp, updatedAt: timestamp },
      owner,
    );
  } catch {
    // Offline remote-only predecessors still resolve as superseded via created/confirmed.supersedesId.
    const fallback: Memory = {
      ...predecessor,
      status: 'superseded',
      supersededById,
      effectiveUntil: timestamp,
      updatedAt: timestamp,
    };
    ctx.changed({
      owner,
      type: 'memory',
      id: predecessor.id,
      record: fallback as unknown as JsonData & { id: string },
    });
    return fallback;
  }
}

export async function readPurgedTargetDigests(ctx: MemoriesContext, expectedOwner?: string): Promise<Set<string>> {
  const api = await ctx.localAccess(expectedOwner);
  const owner = api.connectedDid;
  const digests = new Set<string>();
  const localList = (await ctx.readLocalState<string[]>(owner, 'purge-tombstones')) || [];
  for (const item of localList) if (typeof item === 'string' && item) digests.add(item);
  try {
    const page = await api.using(BriandProtocol).records.query('purge', { from: owner, pagination: { limit: 100 } });
    for await (const rec of iterateRecordPage<any>(page)) {
      const val = typeof rec.value === 'function' ? await rec.value() : rec;
      if (typeof val?.targetDigest === 'string' && val.targetDigest) digests.add(val.targetDigest);
      if (Array.isArray(val?.cascadedDigests))
        for (const d of val.cascadedDigests) if (typeof d === 'string' && d) digests.add(d);
    }
  } catch {
    /* Retain local tombstone set when remote BriandProtocol.purge is offline or pre-refresh. */
  }
  return digests;
}

export async function writePurgeTombstone(
  ctx: MemoriesContext,
  input: {
    targetType: 'memory' | 'conversation';
    targetId: string;
    cascadedMemoryIds?: string[];
    cascadedMessageIds?: string[];
    expectedOwner?: string;
  },
): Promise<PurgeTombstoneRecord> {
  const api = await ctx.localAccess(input.expectedOwner);
  const owner = api.connectedDid;
  const targetDigest = await purgeTargetDigest(input.targetType, input.targetId);
  const cascadedDigests = await Promise.all([
    ...(input.cascadedMemoryIds ?? [])
      .filter(memId => memId !== input.targetId)
      .map(memId => purgeTargetDigest('memory', memId)),
    ...(input.cascadedMessageIds ?? []).map(msgId => purgeTargetDigest('message', msgId)),
  ]);
  const prov = await buildBrowserProvenanceRecord(owner, 'user', 'browser-workspace');
  const tombstone: PurgeTombstoneRecord = {
    schemaVersion: 1,
    purgeId: crypto.randomUUID(),
    targetType: input.targetType,
    targetDigest,
    cascadedDigests: [...new Set(cascadedDigests)],
    createdAt: nowIso(),
    actorSpiffeId: prov.spiffeId,
  };
  await withBrowserLock(`enbox-purge-tombstones:${owner}`, async () => {
    const existingLocal = (await ctx.readLocalState<string[]>(owner, 'purge-tombstones')) || [];
    const merged = [...new Set([...existingLocal, targetDigest, ...tombstone.cascadedDigests])];
    await ctx.writeLocalState(owner, 'purge-tombstones', merged);
  });
  try {
    if (await ctx.isAuthorized(BriandProtocol.definition.module)) {
      await api
        .using(BriandProtocol)
        .records.create('purge', { from: owner, tags: { key: targetDigest }, data: tombstone });
    }
  } catch {
    /* Local tombstone state already protects offline sessions; DWN sync will catch up. */
  }
  return tombstone;
}

export async function listResolvedMemories(ctx: MemoriesContext, owner?: string): Promise<Memory[]> {
  const api = await ctx.localAccess(owner);
  const expected = api.connectedDid;
  const [raw, suppressed] = await Promise.all([ctx.list('memory', expected), readPurgedTargetDigests(ctx, expected)]);
  const filtered = await filterPurgedMemories(raw as unknown as Memory[], suppressed);
  return resolveMemorySet(filtered);
}

export async function supersedeMemoryRecord(
  ctx: MemoriesContext,
  predecessorId: string,
  nextData: JsonData,
  expectedOwner?: string,
): Promise<{ created: Memory; superseded?: Memory }> {
  const api = await ctx.localAccess(expectedOwner);
  const owner = api.connectedDid;
  return withBrowserLock('enbox-memory:' + owner + ':' + predecessorId, async () => {
    const all = await listResolvedMemories(ctx, owner);
    const predecessor = all.find(item => item.id === predecessorId);
    const timestamp = nowIso();
    const provenance = nextData.provenance ?? (await buildBrowserProvenanceRecord(owner, 'user'));
    const created = await ctx.createDurable<Memory>(
      'memory',
      {
        ...(predecessor
          ? {
              category: predecessor.category,
              kind: predecessor.kind,
              slotKey: predecessor.slotKey,
              sourceConversationId: predecessor.sourceConversationId,
              sourceMessageId: predecessor.sourceMessageId,
              evidence: predecessor.evidence,
            }
          : {}),
        ...nextData,
        status: (nextData.status as string | undefined) ?? 'confirmed',
        originClass: (nextData.originClass as string | undefined) ?? 'user',
        supersedesId: predecessorId,
        validFrom: (nextData.validFrom as string | undefined) ?? timestamp,
        provenance,
        createdAt: (nextData.createdAt as string | undefined) ?? timestamp,
        updatedAt: timestamp,
      },
      owner,
    );
    const superseded = predecessor
      ? await markPredecessorSuperseded(ctx, owner, predecessor, created.id, timestamp)
      : undefined;
    return {
      created: normalizeMemoryRecord(created),
      superseded: superseded ? normalizeMemoryRecord(superseded) : undefined,
    };
  });
}

export async function confirmMemoryRecord(ctx: MemoriesContext, id: string, expectedOwner?: string): Promise<Memory> {
  const api = await ctx.localAccess(expectedOwner);
  const owner = api.connectedDid;
  return withBrowserLock('enbox-memory:' + owner + ':' + id, async () => {
    const all = await listResolvedMemories(ctx, owner);
    const existing = all.find(item => item.id === id);
    if (!existing) throw new BrowserDataError('Memory not found in your data store.', 404);
    const predecessorId =
      typeof existing.supersedesId === 'string' && existing.supersedesId !== id ? existing.supersedesId : undefined;
    const predecessor = predecessorId ? all.find(item => item.id === predecessorId) : undefined;
    if (predecessorId) {
      if (!predecessor || predecessor.status !== 'confirmed') {
        throw new BrowserDataError(
          'The memory this correction updates has changed, been superseded, or is no longer active. Review the current memory before confirming.',
          409,
        );
      }
      if (existing.reviewedPredecessorVersion) {
        const computed = await computeMemoryRevisionFingerprint(predecessor.id, all);
        if (!computed || !computed.bounded || computed.fingerprint !== existing.reviewedPredecessorVersion) {
          throw new BrowserDataError(
            'The memory this correction updates changed since it was proposed (for example after a merge, edit, or restore). Review the current memory before confirming.',
            409,
          );
        }
      }
    }
    const timestamp = nowIso();
    const confirmed = confirmMemoryStatus(existing, timestamp);
    const updated = normalizeMemoryRecord(
      await patchMemoryRecord(
        ctx,
        id,
        { status: 'confirmed', originClass: confirmed.originClass, updatedAt: confirmed.updatedAt },
        owner,
      ),
    );
    if (predecessor && predecessor.status !== 'hidden') {
      await markPredecessorSuperseded(ctx, owner, predecessor, id, timestamp);
    }
    return updated;
  });
}

export async function hideMemoryRecord(ctx: MemoriesContext, id: string, expectedOwner?: string): Promise<Memory> {
  const api = await ctx.localAccess(expectedOwner);
  const owner = api.connectedDid;
  return withBrowserLock('enbox-memory:' + owner + ':' + id, async () => {
    const all = await listResolvedMemories(ctx, owner);
    const existing = all.find(item => item.id === id);
    if (!existing) throw new BrowserDataError('Memory not found in your data store.', 404);
    const normalized = normalizeMemoryRecord(existing);
    return normalizeMemoryRecord(
      await patchMemoryRecord(
        ctx,
        id,
        { status: 'hidden', originClass: normalized.originClass, updatedAt: nowIso() },
        owner,
      ),
    );
  });
}
