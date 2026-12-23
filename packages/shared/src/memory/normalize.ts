import type { ActorProvenance } from '../capability-contract.js';
import { detectCredentialLeak } from './credentials.js';
import {
  MEMORY_ARCHIVE_REASON_SET,
  MEMORY_KIND_SET,
  MEMORY_ORIGIN_CLASS_SET,
  MEMORY_STATUS_SET,
  type MemoryArchiveReason,
  type MemoryEvidence,
  type MemoryKind,
  type MemoryOriginClass,
  type MemoryRecord,
  type MemoryStatus,
  type NormalizedMemoryRecord,
} from './types.js';

export const normalizeMemoryText = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export const memoryDate = (record: MemoryRecord): string => {
  if (typeof record.updatedAt === 'string') return record.updatedAt;
  if (typeof record.createdAt === 'string') return record.createdAt;
  return '';
};

function sanitizeEvidence(raw: unknown, fallbackConversationId?: string, fallbackMessageId?: string): MemoryEvidence[] {
  const out: MemoryEvidence[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const cleaned: MemoryEvidence = {};
      if (typeof entry.conversationId === 'string' && entry.conversationId.trim()) {
        cleaned.conversationId = entry.conversationId.trim().slice(0, 200);
      }
      if (typeof entry.messageId === 'string' && entry.messageId.trim()) {
        cleaned.messageId = entry.messageId.trim().slice(0, 200);
      }
      if (typeof entry.recordId === 'string' && entry.recordId.trim()) {
        cleaned.recordId = entry.recordId.trim().slice(0, 200);
      }
      if (typeof entry.protocol === 'string' && entry.protocol.trim()) {
        cleaned.protocol = entry.protocol.trim().slice(0, 2048);
      }
      if (typeof entry.excerpt === 'string' && entry.excerpt.trim()) {
        cleaned.excerpt = entry.excerpt.trim().slice(0, 500);
      }
      if (Object.keys(cleaned).length > 0) {
        out.push(cleaned);
        if (out.length === 8) break;
      }
    }
  }
  if (out.length === 0 && (fallbackConversationId || fallbackMessageId)) {
    out.push({
      ...(fallbackConversationId ? { conversationId: fallbackConversationId.slice(0, 200) } : {}),
      ...(fallbackMessageId ? { messageId: fallbackMessageId.slice(0, 200) } : {}),
    });
  }
  return out;
}

export function normalizeSlotKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
    .replace(/-+$/, '');
  return cleaned.length >= 2 ? cleaned : undefined;
}

/** DWN content remains untrusted even when a record is owned by this wallet. */
export function isMemoryRecord(value: unknown): value is MemoryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    record.id.length <= 200 &&
    typeof record.content === 'string' &&
    record.content.length <= 2000
  );
}

function resolveKind(kind: unknown, category: unknown): MemoryKind {
  if (MEMORY_KIND_SET.has(kind as MemoryKind)) return kind as MemoryKind;
  if (category === 'preference') return 'preference';
  return 'fact';
}

function normalizeProvenance(raw: unknown): ActorProvenance | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const prov = raw as Partial<ActorProvenance>;
  const actorId = typeof prov.actorId === 'string' ? prov.actorId.trim() : '';
  return actorId && MEMORY_ORIGIN_CLASS_SET.has(prov.originClass as MemoryOriginClass)
    ? { ...prov, actorId, originClass: prov.originClass as MemoryOriginClass }
    : undefined;
}

export function sanitizeMemoryKeywords(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s:._-]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    if (cleaned.length < 2 || seen.has(cleaned) || detectCredentialLeak(cleaned).leaked) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 16) break;
  }
  return out.length ? out : undefined;
}

/** Normalizes legacy flat memory records seamlessly into confirmed user memories
 * while validating bitemporal, evidence, consolidation, and provenance fields. */
export function normalizeMemoryRecord<T extends MemoryRecord>(record: T): NormalizedMemoryRecord<T> {
  const resolvedKind = resolveKind(record.kind, record.category);
  const resolvedStatus: MemoryStatus = MEMORY_STATUS_SET.has(record.status as MemoryStatus)
    ? (record.status as MemoryStatus)
    : 'confirmed';
  const validProvenance = normalizeProvenance(record.provenance);
  const resolvedOrigin: MemoryOriginClass = MEMORY_ORIGIN_CLASS_SET.has(record.originClass as MemoryOriginClass)
    ? (record.originClass as MemoryOriginClass)
    : (validProvenance?.originClass ?? 'user');

  const slotKey = normalizeSlotKey(record.slotKey);
  const evidence = sanitizeEvidence(
    record.evidence,
    typeof record.sourceConversationId === 'string' ? record.sourceConversationId : undefined,
    typeof record.sourceMessageId === 'string' ? record.sourceMessageId : undefined,
  );
  const keywords = sanitizeMemoryKeywords(record.keywords);
  const salience =
    typeof record.salience === 'number' && Number.isFinite(record.salience)
      ? Math.max(0, Math.min(1, Number(record.salience.toFixed(3))))
      : undefined;
  const archiveReason = MEMORY_ARCHIVE_REASON_SET.has(record.archiveReason as MemoryArchiveReason)
    ? (record.archiveReason as MemoryArchiveReason)
    : undefined;

  const normalized: NormalizedMemoryRecord<T> = {
    ...record,
    kind: resolvedKind,
    status: resolvedStatus,
    originClass: resolvedOrigin,
    ...(slotKey ? { slotKey } : { slotKey: undefined }),
    evidence,
    ...(keywords ? { keywords } : { keywords: undefined }),
    ...(salience !== undefined ? { salience } : { salience: undefined }),
    ...(archiveReason ? { archiveReason } : { archiveReason: undefined }),
    provenance: validProvenance,
  };
  if (!validProvenance) delete normalized.provenance;
  return normalized;
}

/** Promotes a memory's review status to `'confirmed'` without mutating its immutable `originClass`. */
export function confirmMemoryStatus<T extends MemoryRecord>(
  record: T,
  timestamp = new Date().toISOString(),
): NormalizedMemoryRecord<T> {
  const normalized = normalizeMemoryRecord(record);
  return {
    ...normalized,
    status: 'confirmed',
    originClass: normalized.originClass,
    updatedAt: timestamp,
  };
}

/** Resolves bitemporal supersession edges across a memory set, including offline
 * partial-sync states where a successor's `supersedesId` arrived before the predecessor's
 * own `status: 'superseded'` write synced. */
export function resolveMemorySet<T extends MemoryRecord>(records: readonly T[]): NormalizedMemoryRecord<T>[] {
  const normalized = records.filter(isMemoryRecord).map(record => normalizeMemoryRecord(record));
  const incomingSuperseder = new Map<string, NormalizedMemoryRecord<T>>();

  for (const item of normalized) {
    // Only effective (confirmed or already-superseded) records establish supersession edges.
    // Pending unreviewed proposals stay visible for review without superseding confirmed memories.
    if (item.status === 'hidden' || item.status === 'unreviewed') continue;
    if (typeof item.supersedesId === 'string' && item.supersedesId && item.supersedesId !== item.id) {
      const prev = incomingSuperseder.get(item.supersedesId);
      if (!prev || memoryDate(item).localeCompare(memoryDate(prev)) >= 0) {
        incomingSuperseder.set(item.supersedesId, item);
      }
    }
  }

  return normalized.map(item => {
    const successor = incomingSuperseder.get(item.id);
    if (!successor || item.status === 'hidden') return item;
    const effectiveUntil =
      (typeof item.effectiveUntil === 'string' && item.effectiveUntil) ||
      (typeof successor.validFrom === 'string' && successor.validFrom) ||
      (typeof successor.createdAt === 'string' && successor.createdAt) ||
      (typeof successor.updatedAt === 'string' && successor.updatedAt) ||
      undefined;
    return {
      ...item,
      status: 'superseded',
      supersededById: successor.id,
      ...(effectiveUntil ? { effectiveUntil } : {}),
    };
  });
}

export function isActiveMemory(record: MemoryRecord): boolean {
  const status = MEMORY_STATUS_SET.has(record.status as MemoryStatus) ? (record.status as MemoryStatus) : 'confirmed';
  return status !== 'superseded' && status !== 'hidden';
}

export function isTemporallyActive(record: MemoryRecord, nowIso?: string): boolean {
  if (!nowIso) return true;
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return true;
  for (const bound of [record.effectiveUntil, record.expiresAt]) {
    if (typeof bound === 'string' && bound.trim()) {
      const boundMs = Date.parse(bound);
      if (Number.isFinite(boundMs) && boundMs < nowMs) return false;
    }
  }
  if (typeof record.validFrom === 'string' && record.validFrom.trim()) {
    const startMs = Date.parse(record.validFrom);
    if (Number.isFinite(startMs) && startMs > nowMs) return false;
  }
  return true;
}
