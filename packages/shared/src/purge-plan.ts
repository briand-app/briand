import { sha256Hex } from './capability-contract';
import { normalizeMemoryRecord, type MemoryRecord } from './memory';

export const PURGE_PLAN_ALGORITHM = 'inverse-dependency/v1';

export type PurgeTargetType = 'memory' | 'conversation' | 'message';

export interface PurgePreviewInput {
  target: {
    type: 'memory' | 'conversation';
    id: string;
    label?: string;
  };
  memories: readonly MemoryRecord[];
  messages?: readonly { id: string; conversationId?: string }[];
  runs?: readonly { id: string; conversationId?: string; recalledMemoryIds?: string[] }[];
  indexChunkCountByRecordId?: ReadonlyMap<string, number>;
}

export interface PurgePreviewPlan {
  algorithm: typeof PURGE_PLAN_ALGORITHM;
  target: {
    type: 'memory' | 'conversation';
    id: string;
    label?: string;
  };
  primaryMemoryIds: string[];
  derivedMemoryIds: string[];
  allMemoryIds: string[];
  messageIds: string[];
  runIds: string[];
  indexSourceIds: string[];
  estimatedIndexPassages: number;
  summaryText: string;
}

/** Computes a domain-separated SHA-256 hex digest for a purge target so suppression
 * tombstones never retain plaintext excerpts or raw record IDs. */
export async function purgeTargetDigest(targetType: PurgeTargetType, targetId: string): Promise<string> {
  return sha256Hex(`enbox:purge-target:v1\0${targetType}\0${targetId}`);
}

/** Filters out memories whose record ID, source conversation/message, or supporting evidence
 * matches a hashed purge tombstone in `suppressedDigests`. Fast-paths when `suppressedDigests.size === 0`.
 * Never traverses `supersedesId` so independently supported corrections remain visible. */
export async function filterPurgedMemories<
  T extends {
    id: string;
    sourceConversationId?: string;
    sourceMessageId?: string;
    evidence?: ReadonlyArray<{ conversationId?: string; messageId?: string; recordId?: string }>;
  },
>(memories: readonly T[], suppressedDigests: ReadonlySet<string>): Promise<T[]> {
  if (suppressedDigests.size === 0 || memories.length === 0) {
    return [...memories];
  }
  const digestCache = new Map<string, Promise<string>>();
  const getDigest = (type: PurgeTargetType, id: string) => {
    const key = `${type}\0${id}`;
    let pending = digestCache.get(key);
    if (!pending) {
      pending = purgeTargetDigest(type, id);
      digestCache.set(key, pending);
    }
    return pending;
  };
  const isSuppressed = async (type: PurgeTargetType, id?: string): Promise<boolean> => {
    if (!id) return false;
    return suppressedDigests.has(await getDigest(type, id));
  };
  const keepFlags = await Promise.all(
    memories.map(async item => {
      if (await isSuppressed('memory', item.id)) return false;
      if (await isSuppressed('conversation', item.sourceConversationId)) return false;
      if (await isSuppressed('message', item.sourceMessageId)) return false;
      if (Array.isArray(item.evidence)) {
        for (const ev of item.evidence) {
          if (!ev || typeof ev !== 'object') continue;
          if (await isSuppressed('conversation', ev.conversationId)) return false;
          if (await isSuppressed('message', ev.messageId)) return false;
          if (await isSuppressed('memory', ev.recordId)) return false;
          if (await isSuppressed('message', ev.recordId)) return false;
        }
      }
      return true;
    }),
  );
  return memories.filter((_, index) => keepFlags[index]);
}

/** Computes the `inverse-dependency/v1` purge closure across DWN memories,
 * messages, and search index chunks.
 *
 * Crucial invariant:
 * Traverses ONLY supporting `evidence` citation edges (`recordId`, `messageId`,
 * `conversationId`). NEVER traverses `supersedesId` or `supersededById` edges so
 * purging an old wrong memory never deletes a newer owner correction. */
export function computePurgePreview(input: PurgePreviewInput): PurgePreviewPlan {
  const normalizedMemories = input.memories.map(item => normalizeMemoryRecord(item));
  const messages = input.messages ?? [];
  const runs = input.runs ?? [];

  const purgedConversationIds = new Set<string>();
  const purgedMessageIds = new Set<string>();
  const purgedRunIds = new Set<string>();
  const primaryMemoryIds = new Set<string>();
  const derivedMemoryIds = new Set<string>();

  if (input.target.type === 'conversation') {
    purgedConversationIds.add(input.target.id);
    for (const msg of messages) {
      if (msg.conversationId === input.target.id) {
        purgedMessageIds.add(msg.id);
      }
    }
    for (const run of runs) {
      if (run.conversationId === input.target.id) {
        purgedRunIds.add(run.id);
      }
    }
    for (const mem of normalizedMemories) {
      const citesConv =
        mem.sourceConversationId === input.target.id ||
        (mem.sourceMessageId && purgedMessageIds.has(mem.sourceMessageId)) ||
        mem.evidence.some(
          ev =>
            ev.conversationId === input.target.id ||
            (ev.messageId && purgedMessageIds.has(ev.messageId)) ||
            (ev.recordId && purgedMessageIds.has(ev.recordId)),
        );
      if (citesConv) {
        derivedMemoryIds.add(mem.id);
      }
    }
  } else {
    primaryMemoryIds.add(input.target.id);
    if (messages.some(msg => msg.id === input.target.id)) {
      purgedMessageIds.add(input.target.id);
    }
  }

  const allPurgedMemoryIds = new Set<string>([...primaryMemoryIds, ...derivedMemoryIds]);

  // Fixed-point traversal strictly over supporting `evidence` citation edges (NEVER `supersedesId`)
  let changed = true;
  while (changed) {
    changed = false;
    for (const mem of normalizedMemories) {
      if (allPurgedMemoryIds.has(mem.id)) continue;
      const citesPurgedEvidence =
        (mem.sourceMessageId !== undefined &&
          (purgedMessageIds.has(mem.sourceMessageId) || allPurgedMemoryIds.has(mem.sourceMessageId))) ||
        mem.evidence.some(
          ev =>
            (ev.recordId !== undefined && (allPurgedMemoryIds.has(ev.recordId) || purgedMessageIds.has(ev.recordId))) ||
            (ev.messageId !== undefined &&
              (purgedMessageIds.has(ev.messageId) || allPurgedMemoryIds.has(ev.messageId))) ||
            (ev.conversationId !== undefined && purgedConversationIds.has(ev.conversationId)),
        );
      if (citesPurgedEvidence) {
        derivedMemoryIds.add(mem.id);
        allPurgedMemoryIds.add(mem.id);
        changed = true;
      }
    }
  }

  const allPurgedRecordIds = new Set<string>([...allPurgedMemoryIds, ...purgedMessageIds, ...purgedConversationIds]);

  const indexSourceIds = [...allPurgedRecordIds];
  let estimatedIndexPassages = 0;
  for (const sourceId of indexSourceIds) {
    const count = input.indexChunkCountByRecordId?.get(sourceId);
    if (count !== undefined) {
      estimatedIndexPassages += count;
    } else if (allPurgedMemoryIds.has(sourceId) || purgedMessageIds.has(sourceId)) {
      estimatedIndexPassages += 1;
    }
  }

  const parts: string[] = [];
  if (derivedMemoryIds.size > 0) {
    parts.push(`${derivedMemoryIds.size} derived ${derivedMemoryIds.size === 1 ? 'memory' : 'memories'}`);
  }
  if (estimatedIndexPassages > 0) {
    parts.push(`${estimatedIndexPassages} local search ${estimatedIndexPassages === 1 ? 'passage' : 'passages'}`);
  }

  const summaryText = parts.length
    ? `This will remove ${parts.join(', ')}.`
    : 'This will remove this item from your personal data store and local search index.';

  return {
    algorithm: PURGE_PLAN_ALGORITHM,
    target: input.target,
    primaryMemoryIds: [...primaryMemoryIds],
    derivedMemoryIds: [...derivedMemoryIds],
    allMemoryIds: [...allPurgedMemoryIds],
    messageIds: [...purgedMessageIds],
    runIds: [...purgedRunIds],
    indexSourceIds,
    estimatedIndexPassages,
    summaryText,
  };
}
