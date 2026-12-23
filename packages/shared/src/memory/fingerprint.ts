import { sha256Hex } from '../capability-contract.js';
import { resolveMemorySet } from './normalize.js';
import type { MemoryRecord } from './types.js';

/**
 * Computes a deterministic, cycle-safe SHA-256 revision fingerprint for a target memory
 * covering its own row, bounded lineage edges (including multi-predecessor Dream merges
 * via `mergedFromIds` and `supersededById` back-references), and all active/superseded rows
 * occupying its `slotKey`. Any Dream merge, restore, archive, Forget, edit, or concurrent
 * slot head alters this fingerprint even when the memory's text is unchanged.
 */
export async function computeMemoryRevisionFingerprint(
  targetId: string,
  allMemories: readonly MemoryRecord[],
  options: { maxDepth?: number } = {},
): Promise<{ fingerprint: string; bounded: boolean } | undefined> {
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 64, 256));
  const resolved = resolveMemorySet(allMemories);
  const byId = new Map(resolved.map(m => [m.id, m]));
  const target = byId.get(targetId);
  if (!target) return undefined;

  const visited = new Set<string>([target.id]);
  const queue: Array<{ id: string; depth: number }> = [{ id: target.id, depth: 0 }];
  let truncated = false;

  const enqueue = (id: string | undefined, depth: number) => {
    if (!id || visited.has(id) || !byId.has(id)) return;
    if (depth > maxDepth) {
      truncated = true;
      return;
    }
    visited.add(id);
    queue.push({ id, depth });
  };

  // Pre-index reverse supersession and Dream merge edges (e.g., multiple predecessors pointing to `keepId`).
  const incomingByTarget = new Map<string, string[]>();
  const addIncoming = (targetIdKey: string, sourceId: string) => {
    const list = incomingByTarget.get(targetIdKey) ?? [];
    list.push(sourceId);
    incomingByTarget.set(targetIdKey, list);
  };
  for (const item of resolved) {
    if (item.supersededById) addIncoming(item.supersededById, item.id);
    if (item.supersedesId) addIncoming(item.supersedesId, item.id);
    for (const mergedId of item.mergedFromIds ?? []) {
      addIncoming(mergedId, item.id);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()!;
    const item = byId.get(current.id);
    if (!item) continue;
    enqueue(item.supersedesId, current.depth + 1);
    enqueue(item.supersededById, current.depth + 1);
    for (const mergedId of item.mergedFromIds ?? []) {
      enqueue(mergedId, current.depth + 1);
    }
    for (const incomingId of incomingByTarget.get(item.id) ?? []) {
      enqueue(incomingId, current.depth + 1);
    }
  }

  const slotKey = target.slotKey ?? '';
  const slotRows = slotKey
    ? resolved
        .filter(item => item.slotKey === slotKey && item.status !== 'hidden')
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(item => ({
          id: item.id,
          status: item.status,
          kind: item.kind,
          supersedesId: item.supersedesId ?? null,
          supersededById: item.supersededById ?? null,
          archiveReason: item.archiveReason ?? null,
          consolidationId: item.consolidationId ?? null,
          effectiveUntil: item.effectiveUntil ?? null,
          updatedAt: item.updatedAt ?? null,
        }))
    : [];

  const lineageNodes = [...visited].sort().map(id => {
    const item = byId.get(id)!;
    return {
      id: item.id,
      content: item.content,
      category: item.category ?? null,
      kind: item.kind,
      status: item.status,
      slotKey: item.slotKey ?? null,
      supersedesId: item.supersedesId ?? null,
      supersededById: item.supersededById ?? null,
      mergedFromIds: item.mergedFromIds ? [...item.mergedFromIds].sort() : [],
      archiveReason: item.archiveReason ?? null,
      consolidationId: item.consolidationId ?? null,
      lastConsolidatedAt: item.lastConsolidatedAt ?? null,
      effectiveUntil: item.effectiveUntil ?? null,
      updatedAt: item.updatedAt ?? null,
    };
  });

  const digest = await sha256Hex(
    JSON.stringify({
      v: 1,
      targetId: target.id,
      slotKey,
      lineage: lineageNodes,
      slotRows,
    }),
  );
  return { fingerprint: digest.slice(0, 32), bounded: !truncated };
}
