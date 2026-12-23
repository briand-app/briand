import { detectCredentialLeak } from './credentials.js';
import {
  isActiveMemory,
  isTemporallyActive,
  memoryDate,
  normalizeMemoryText,
  normalizeSlotKey,
  resolveMemorySet,
} from './normalize.js';
import type { MemoryRecord, MemorySlotConflict, NormalizedMemoryRecord, RecallMemoriesResult } from './types.js';

const stopWords = new Set(
  'a an and are as at be by can do for from how i in is it me my of on or that the this to was what when where which who with you your tell know remember about have'.split(
    ' ',
  ),
);

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .match(/[\p{L}\p{N}]{2,}/gu)
    ?.filter(word => !stopWords.has(word)) ?? [];

function stemWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length < 4) return lower;
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('ing') && lower.length > 5) return lower.slice(0, -3);
  if (lower.endsWith('ed') && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith('es') && lower.length > 4) return lower.slice(0, -2);
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 3) return lower.slice(0, -1);
  return lower;
}

/** Detects concurrent active single-slot heads (e.g. synced from two offline devices
 * without a superseding edge) so assistant and MCP clients abstain rather than guessing. */
export function detectSlotConflicts<T extends MemoryRecord>(
  records: readonly T[],
  filterSlotKey?: string,
  options?: { alreadyResolved?: boolean; nowIso?: string },
): MemorySlotConflict<T>[] {
  const resolved = options?.alreadyResolved
    ? (records as readonly NormalizedMemoryRecord<T>[])
    : resolveMemorySet(records);
  const targetSlot = filterSlotKey ? normalizeSlotKey(filterSlotKey) : undefined;
  const bySlot = new Map<string, NormalizedMemoryRecord<T>[]>();

  for (const item of resolved) {
    if (!isActiveMemory(item)) continue;
    if (!isTemporallyActive(item, options?.nowIso)) continue;
    if (item.status === 'unreviewed') continue;
    if (!item.slotKey) continue;
    if (targetSlot && item.slotKey !== targetSlot) continue;
    if (detectCredentialLeak(item.content).leaked) continue;
    let group = bySlot.get(item.slotKey);
    if (!group) bySlot.set(item.slotKey, (group = []));
    group.push(item);
  }

  const conflicts: MemorySlotConflict<T>[] = [];
  for (const [slotKey, group] of bySlot) {
    if (group.length < 2) continue;
    const distinctContents = new Set(group.map(item => normalizeMemoryText(item.content)));
    if (distinctContents.size < 2) continue;
    conflicts.push({
      conflict: true,
      slotKey,
      candidates: [...group].sort((a, b) => memoryDate(b).localeCompare(memoryDate(a)) || a.id.localeCompare(b.id)),
    });
  }
  return conflicts;
}

function surfaceWithRelevantConflicts<T extends MemoryRecord>(
  resolved: readonly NormalizedMemoryRecord<T>[],
  ranked: ReadonlyArray<{ memory: NormalizedMemoryRecord<T> }>,
  boundedLimit: number,
  allowedIds?: ReadonlyMap<string, NormalizedMemoryRecord<T>>,
  nowIso?: string,
): RecallMemoriesResult<T> {
  const eligible = allowedIds ? resolved.filter(item => allowedIds.has(item.id)) : resolved;
  const allConflicts = detectSlotConflicts(eligible, undefined, { alreadyResolved: true, nowIso });
  const matchedSlots = new Set(ranked.map(item => item.memory.slotKey).filter((s): s is string => !!s));
  const relevantConflicts = allConflicts.filter(conflict => matchedSlots.has(conflict.slotKey));

  const selected: T[] = [];
  const selectedIds = new Set<string>();

  // Ensure both candidates of any relevant conflicting slot are surfaced rather than silently picking one
  for (const conflict of relevantConflicts) {
    for (const candidate of conflict.candidates) {
      if (allowedIds && !allowedIds.has(candidate.id)) continue;
      if (!selectedIds.has(candidate.id) && selected.length < boundedLimit) {
        selected.push(candidate);
        selectedIds.add(candidate.id);
      }
    }
  }

  for (const item of ranked) {
    if (selected.length >= boundedLimit) break;
    if (!selectedIds.has(item.memory.id)) {
      selected.push(item.memory);
      selectedIds.add(item.memory.id);
    }
  }

  return {
    memories: selected,
    conflict: relevantConflicts.length > 0,
    conflicts: relevantConflicts,
  };
}

/** Lexical + stemmed + status/kind weighted recall with temporal filtering and conflict-abstention diagnostics. */
export function recallMemoriesDetailed<T extends MemoryRecord>(
  query: string,
  memories: readonly T[],
  limit = 8,
  options?: { alreadyResolved?: boolean; confirmedOnly?: boolean; nowIso?: string },
): RecallMemoriesResult<T> {
  const boundedLimit = Math.max(0, Math.min(limit, 20));
  if (boundedLimit === 0) {
    return { memories: [], conflict: false, conflicts: [] };
  }
  // Resolve full supersession chains BEFORE filtering to confirmedOnly so intermediate
  // superseded nodes in multi-hop chains (A(stale confirmed) <- B(superseded) <- C(confirmed))
  // are never dropped and stale A is never resurrected.
  const resolvedBase = options?.alreadyResolved
    ? (memories as readonly NormalizedMemoryRecord<T>[])
    : resolveMemorySet(memories);
  const resolved = options?.confirmedOnly ? resolvedBase.filter(memory => memory.status === 'confirmed') : resolvedBase;
  const allowedIds = new Map<string, NormalizedMemoryRecord<T>>();
  for (const memory of resolved) {
    if (
      isActiveMemory(memory) &&
      isTemporallyActive(memory, options?.nowIso) &&
      (!options?.confirmedOnly || memory.status === 'confirmed') &&
      !detectCredentialLeak(memory.content).leaked
    ) {
      allowedIds.set(memory.id, memory);
    }
  }
  const terms = new Set(words(query));
  const termStems = new Set([...terms].map(stemWord));
  const generalRecall = /\b(remember|know)\b.{0,30}\b(me|myself|about me)\b/i.test(query);
  const nowMs = options?.nowIso ? Date.parse(options.nowIso) : NaN;
  const hasNowMs = Number.isFinite(nowMs);

  const scored = resolved
    .map((memory, index) => {
      if (!allowedIds.has(memory.id)) {
        return { memory, score: 0, index };
      }
      const tokens = new Set(words(memory.content));
      const slotTokens = memory.slotKey ? words(memory.slotKey.replace(/[:._-]+/g, ' ')) : [];
      for (const token of slotTokens) tokens.add(token);
      const tokenStems = new Set([...tokens].map(stemWord));
      const keywordTokens = new Set<string>();
      const keywordStems = new Set<string>();
      if (Array.isArray(memory.keywords)) {
        for (const kw of memory.keywords) {
          for (const token of words(kw.replace(/[:._-]+/g, ' '))) {
            keywordTokens.add(token);
            keywordStems.add(stemWord(token));
          }
        }
      }

      let baseScore = 0;
      for (const term of terms) {
        const stem = stemWord(term);
        if (tokens.has(term)) {
          baseScore += 3;
        } else if (tokenStems.has(stem) || keywordTokens.has(term) || keywordStems.has(stem)) {
          baseScore += 2;
        }
      }
      // Also catch stemmed collisions when query carries unique stems not already counted.
      if (baseScore === 0) {
        for (const stem of termStems) {
          if (tokenStems.has(stem) || keywordStems.has(stem)) {
            baseScore += 2;
          }
        }
      }
      if (memory.category === 'profile' || memory.category === 'preference') baseScore += 1;
      if (generalRecall) baseScore += 1;

      if (baseScore <= 0) return { memory, score: 0, index };

      let score = baseScore;
      if (memory.status === 'confirmed') score += 2;
      if (memory.kind === 'decision' || memory.kind === 'constraint') score += 2;
      if (hasNowMs) {
        const recMs = Date.parse(memoryDate(memory));
        if (Number.isFinite(recMs) && recMs <= nowMs) {
          const ageDays = Math.max(0, (nowMs - recMs) / 86_400_000);
          score += 0.5 * Math.max(0, 1 - ageDays / 365);
        }
      }
      return { memory, score, index };
    })
    .filter(item => item.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.memory.salience ?? 0.5) - (a.memory.salience ?? 0.5) ||
        memoryDate(b.memory).localeCompare(memoryDate(a.memory)) ||
        a.index - b.index,
    );

  return surfaceWithRelevantConflicts(resolved, scored, boundedLimit, allowedIds, options?.nowIso);
}

/** Selects a compact, deduplicated core brief of durable profile, constraint, and preference memories. */
export function selectCoreMemories<T extends MemoryRecord>(
  memories: readonly T[],
  excludeIds: ReadonlySet<string>,
  limit = 5,
  options?: { alreadyResolved?: boolean; confirmedOnly?: boolean; nowIso?: string },
): T[] {
  const boundedLimit = Math.max(0, Math.min(Math.floor(limit), 10));
  if (boundedLimit === 0) return [];
  const resolved = options?.alreadyResolved
    ? (memories as readonly NormalizedMemoryRecord<T>[])
    : resolveMemorySet(memories);

  const priorityOf = (m: NormalizedMemoryRecord<T>): number => {
    if (m.kind === 'constraint' || (typeof m.slotKey === 'string' && m.slotKey.startsWith('profile:'))) return 3;
    if (m.category === 'profile') return 2;
    if (m.kind === 'preference') return 1;
    return 0;
  };

  return resolved
    .filter(m => {
      if (excludeIds.has(m.id)) return false;
      if (!isActiveMemory(m) || !isTemporallyActive(m, options?.nowIso)) return false;
      if (options?.confirmedOnly && m.status !== 'confirmed') return false;
      if (detectCredentialLeak(m.content).leaked) return false;
      return priorityOf(m) > 0;
    })
    .sort(
      (a, b) =>
        priorityOf(b) - priorityOf(a) ||
        (b.salience ?? 0.5) - (a.salience ?? 0.5) ||
        memoryDate(b).localeCompare(memoryDate(a)) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, boundedLimit);
}

/** Computes Reciprocal Rank Fusion (`1 / (k + rank)`) scores blending lexical and semantic rankings over allowed IDs. */
export function computeRrfScores(
  lexicalIds: readonly string[],
  semanticRanked: ReadonlyArray<{ id: string; score: number }>,
  allowedIds: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  k = 60,
): Map<string, number> {
  const scores = new Map<string, number>();
  lexicalIds.forEach((id, idx) => {
    if (!allowedIds.has(id)) return;
    scores.set(id, (scores.get(id) ?? 0) + 1 / (k + idx + 1));
  });
  const sortedSemantic = [...semanticRanked]
    .filter(item => allowedIds.has(item.id) && Number.isFinite(item.score))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  sortedSemantic.forEach((item, idx) => {
    scores.set(item.id, (scores.get(item.id) ?? 0) + 1 / (k + idx + 1));
  });
  return scores;
}

/** Blends lexical and semantic rankings using Reciprocal Rank Fusion while preserving conflict abstention. */
export function fuseRecallRankings<T extends MemoryRecord>(
  lexical: readonly T[],
  semanticRanked: ReadonlyArray<{ id: string; score: number }>,
  allCandidates: readonly T[],
  limit = 8,
  options?: { alreadyResolved?: boolean; nowIso?: string; k?: number },
): RecallMemoriesResult<T> {
  const boundedLimit = Math.max(0, Math.min(limit, 20));
  if (boundedLimit === 0) return { memories: [], conflict: false, conflicts: [] };
  const k = options?.k ?? 60;
  const resolved = options?.alreadyResolved
    ? (allCandidates as readonly NormalizedMemoryRecord<T>[])
    : resolveMemorySet(allCandidates);
  const byId = new Map<string, NormalizedMemoryRecord<T>>();
  for (const m of resolved) {
    if (isActiveMemory(m) && isTemporallyActive(m, options?.nowIso) && !detectCredentialLeak(m.content).leaked) {
      byId.set(m.id, m);
    }
  }

  const rrfScores = computeRrfScores(
    lexical.map(m => m.id),
    semanticRanked,
    byId,
    k,
  );

  const ranked = [...rrfScores.entries()]
    .map(([id, score]) => ({ memory: byId.get(id)!, score }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (b.memory.salience ?? 0.5) - (a.memory.salience ?? 0.5) ||
        memoryDate(b.memory).localeCompare(memoryDate(a.memory)) ||
        a.memory.id.localeCompare(b.memory.id),
    );

  return surfaceWithRelevantConflicts(resolved, ranked, boundedLimit, byId, options?.nowIso);
}

/** Lexical recall keeps the source records, rather than creating unsupported summaries. */
export function recallMemories<T extends MemoryRecord>(
  query: string,
  memories: T[],
  limit = 8,
  options?: { alreadyResolved?: boolean; confirmedOnly?: boolean; nowIso?: string },
): T[] {
  return recallMemoriesDetailed(query, memories, limit, options).memories;
}
