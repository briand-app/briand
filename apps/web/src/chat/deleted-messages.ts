import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { Message } from '../api';

export const DELETED_REPLIES_PREFIX = 'briand:deleted-replies:v1:';
export const MAX_DELETED_REPLY_ENTRIES_PER_OWNER = 120;
export const DELETED_REPLY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DELETED_REPLY_PRUNE_GRACE_MS = 60_000;

export interface DeletedRepliesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

type DeletedReplyMap = Record<string, Record<string, number>>;

const memoryFallback = new Map<string, string>();

export function deletedRepliesStorageKey(owner: string): string {
  return `${DELETED_REPLIES_PREFIX}${owner}`;
}

function readRaw(key: string, storage?: DeletedRepliesStorage): string | null {
  if (storage) return storage.getItem(key);
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(key);
  } catch {
    /* Fall back to in-memory storage when localStorage is unavailable or blocked. */
  }
  return memoryFallback.get(key) ?? null;
}

function writeRaw(key: string, value: string | null, storage?: DeletedRepliesStorage): void {
  if (storage) {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
    return;
  }
  try {
    if (typeof localStorage !== 'undefined') {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
      memoryFallback.delete(key);
      return;
    }
  } catch {
    /* Fall back to in-memory storage when localStorage is unavailable or full. */
  }
  if (value === null) memoryFallback.delete(key);
  else memoryFallback.set(key, value);
}

function readMap(owner: string, storage?: DeletedRepliesStorage): DeletedReplyMap {
  if (!owner) return {};
  const raw = readRaw(deletedRepliesStorageKey(owner), storage);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const out: DeletedReplyMap = {};
    for (const [convId, bucket] of Object.entries(parsed)) {
      if (!convId || !isRecord(bucket)) continue;
      const entries: Record<string, number> = {};
      for (const [id, ts] of Object.entries(bucket)) {
        if (id && typeof ts === 'number' && Number.isFinite(ts)) entries[id] = ts;
      }
      if (Object.keys(entries).length) out[convId] = entries;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(owner: string, map: DeletedReplyMap, storage?: DeletedRepliesStorage): void {
  const key = deletedRepliesStorageKey(owner);
  const compacted: DeletedReplyMap = {};
  for (const [convId, bucket] of Object.entries(map)) {
    if (Object.keys(bucket).length) compacted[convId] = bucket;
  }
  writeRaw(key, Object.keys(compacted).length ? JSON.stringify(compacted) : null, storage);
}

function pruneEntries(
  map: DeletedReplyMap,
  now: number,
  shouldDrop?: (id: string, savedAtMs: number) => boolean,
): boolean {
  let changed = false;
  for (const [convId, bucket] of Object.entries(map)) {
    for (const [id, savedAtMs] of Object.entries(bucket)) {
      if (now - savedAtMs > DELETED_REPLY_MAX_AGE_MS || shouldDrop?.(id, savedAtMs)) {
        delete bucket[id];
        changed = true;
      }
    }
    if (!Object.keys(bucket).length) {
      delete map[convId];
      changed = true;
    }
  }
  return changed;
}

function enforceOwnerCap(map: DeletedReplyMap): void {
  const all: Array<{ convId: string; id: string; savedAtMs: number }> = [];
  for (const [convId, bucket] of Object.entries(map)) {
    for (const [id, savedAtMs] of Object.entries(bucket)) {
      all.push({ convId, id, savedAtMs });
    }
  }
  if (all.length <= MAX_DELETED_REPLY_ENTRIES_PER_OWNER) return;
  all.sort((a, b) => b.savedAtMs - a.savedAtMs);
  for (const entry of all.slice(MAX_DELETED_REPLY_ENTRIES_PER_OWNER)) {
    delete map[entry.convId]?.[entry.id];
  }
}

export function readDeletedReplyIds(
  owner: string,
  conversationId: string,
  now = Date.now(),
  storage?: DeletedRepliesStorage,
): string[] {
  if (!owner || !conversationId) return [];
  const bucket = readMap(owner, storage)[conversationId];
  if (!bucket) return [];
  return Object.entries(bucket)
    .filter(([, savedAtMs]) => now - savedAtMs <= DELETED_REPLY_MAX_AGE_MS)
    .map(([id]) => id);
}

export function recordDeletedReplyIds(
  owner: string,
  conversationId: string,
  items: ReadonlyArray<Pick<Message, 'id' | 'logicalId' | 'role'>>,
  now = Date.now(),
  storage?: DeletedRepliesStorage,
): boolean {
  if (!owner || !conversationId) return false;
  const ids = [
    ...new Set(
      items
        .filter(item => item.role === 'assistant')
        .flatMap(item => [item.id, item.logicalId])
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  if (!ids.length) return false;
  const map = readMap(owner, storage);
  const bucket = map[conversationId] ?? (map[conversationId] = {});
  for (const id of ids) bucket[id] = now;
  pruneEntries(map, now);
  enforceOwnerCap(map);
  writeMap(owner, map, storage);
  return true;
}

export function clearConversationDeletedReplyIds(
  owner: string,
  conversationId: string,
  storage?: DeletedRepliesStorage,
): void {
  if (!owner || !conversationId) return;
  const map = readMap(owner, storage);
  if (!(conversationId in map)) return;
  delete map[conversationId];
  writeMap(owner, map, storage);
}

export function pruneDeletedReplyIdsForJobs(
  owner: string,
  jobs: readonly BackgroundJob[],
  now = Date.now(),
  storage?: DeletedRepliesStorage,
): boolean {
  if (!owner) return false;
  const map = readMap(owner, storage);
  if (!Object.keys(map).length) return false;
  const supplyableIds = new Set<string>();
  for (const job of jobs) {
    if (job.status !== 'succeeded' || !isRecord(job.result) || !isRecord(job.result.assistantMessage)) continue;
    const reply = job.result.assistantMessage;
    if (typeof reply.id === 'string' && reply.id) supplyableIds.add(reply.id);
    if (typeof reply.logicalId === 'string' && reply.logicalId) supplyableIds.add(reply.logicalId);
  }
  const changed = pruneEntries(
    map,
    now,
    (id, savedAtMs) => !supplyableIds.has(id) && now - savedAtMs > DELETED_REPLY_PRUNE_GRACE_MS,
  );
  if (changed) writeMap(owner, map, storage);
  return changed;
}
