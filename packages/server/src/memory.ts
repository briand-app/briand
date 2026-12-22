import type { MemorySemanticIndex } from './memory-embeddings.js';
import { filterPurgedMemories } from '@briand/shared/purge-plan';
import {
  detectCredentialLeak,
  fuseRecallRankings,
  isActiveMemory,
  isTemporallyActive,
  recallMemoriesDetailed,
  resolveMemorySet,
  selectCoreMemories,
  type MemoryRecord,
  type NormalizedMemoryRecord,
  type RecallMemoriesResult,
} from '@briand/shared/memory';
export {
  confirmMemoryStatus,
  detectCredentialLeak,
  detectSlotConflicts,
  isActiveMemory,
  isMemoryRecord,
  normalizeMemoryRecord,
  normalizeSlotKey,
  parseMemoryCandidates,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
} from '@briand/shared/memory';
export type {
  CredentialLeakKind,
  MemoryCandidate,
  MemoryCategory,
  MemoryEvidence,
  MemoryKind,
  MemoryOriginClass,
  MemoryRecord,
  MemorySlotConflict,
  MemoryStatus,
  NormalizedMemoryRecord,
  RecallMemoriesResult,
} from '@briand/shared/memory';

/** Collects primary and cascaded purge digests from `purge` records. */
export function suppressedDigestsFromPurgeRows(
  purgeRows: ReadonlyArray<{ data: Record<string, unknown> }>,
): Set<string> {
  return new Set(
    purgeRows
      .flatMap(record => [
        record.data.targetDigest,
        ...(Array.isArray(record.data.cascadedDigests) ? record.data.cascadedDigests : []),
      ])
      .filter((value): value is string => typeof value === 'string'),
  );
}

/** Filters purged, superseded, and in-flight forgotten memories before recall or embedding. */
export async function filterActiveOwnerMemories(
  rows: readonly MemoryRecord[],
  options?: { suppressedDigests?: ReadonlySet<string>; isForgotten?: (id: string) => boolean },
): Promise<NormalizedMemoryRecord[]> {
  const nonPurged = await filterPurgedMemories([...rows], options?.suppressedDigests ?? new Set());
  const resolved = resolveMemorySet(nonPurged);
  const isForgotten = options?.isForgotten;
  if (!isForgotten) return resolved;
  const hidden = (id?: string) => Boolean(id && isForgotten(id));
  return resolved.filter(
    item =>
      !(
        hidden(item.id) ||
        hidden(item.sourceConversationId) ||
        item.evidence?.some(evidence => hidden(evidence.conversationId) || hidden(evidence.messageId))
      ),
  );
}

/** Shared hybrid lexical + semantic RRF memory recall with optional core memory selection. */
export async function hybridRecallMemories(options: {
  ownerDid: string;
  query: string;
  memories: readonly MemoryRecord[];
  limit: number;
  confirmedOnly?: boolean;
  alreadyResolved?: boolean;
  nowIso: string;
  semanticIndex?: MemorySemanticIndex;
  semanticLimit?: number;
  semanticTimeoutMs?: number;
  coreLimit?: number;
  signal?: AbortSignal;
}): Promise<{
  detailed: RecallMemoriesResult<MemoryRecord>;
  core: MemoryRecord[];
  lexicalIds: Set<string>;
  semanticIds: Set<string>;
}> {
  const lexical = recallMemoriesDetailed(options.query, [...options.memories], options.limit, {
    confirmedOnly: options.confirmedOnly,
    alreadyResolved: options.alreadyResolved,
    nowIso: options.nowIso,
  });
  const lexicalIds = new Set(lexical.memories.map(m => m.id));
  let detailed = lexical;
  const semanticIds = new Set<string>();
  const wildcard = options.query === '*' || options.query.toLowerCase() === 'all';
  if (options.semanticIndex && !wildcard && !options.signal?.aborted) {
    const candidates = options.memories.filter(
      m =>
        (!options.confirmedOnly || m.status === 'confirmed') &&
        isActiveMemory(m) &&
        isTemporallyActive(m, options.nowIso) &&
        !detectCredentialLeak(m.content).leaked,
    );
    const semHits = await options.semanticIndex.rankMemories({
      ownerDid: options.ownerDid,
      query: options.query,
      memories: candidates,
      limit: options.semanticLimit ?? Math.max(options.limit, 12),
      ...(options.semanticTimeoutMs !== undefined ? { timeoutMs: options.semanticTimeoutMs } : {}),
      signal: options.signal,
    });
    if (semHits.length > 0) {
      for (const hit of semHits) semanticIds.add(hit.id);
      detailed = fuseRecallRankings(lexical.memories, semHits, [...options.memories], options.limit, {
        alreadyResolved: options.alreadyResolved,
        nowIso: options.nowIso,
      });
    }
  }
  const core =
    options.coreLimit && options.coreLimit > 0
      ? selectCoreMemories([...options.memories], new Set(detailed.memories.map(m => m.id)), options.coreLimit, {
          confirmedOnly: true,
          alreadyResolved: options.alreadyResolved,
          nowIso: options.nowIso,
        })
      : [];
  return { detailed, core, lexicalIds, semanticIds };
}
