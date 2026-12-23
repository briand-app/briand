import { computeRrfScores, detectCredentialLeak, isSecretFieldKey } from './memory';
import { recordTitle } from './record-display';
import { isRecord } from './record-schema';

const MAX_SUMMARY_CHARS = 1_200;
const MAX_FIELD_VALUE_CHARS = 280;
const MAX_FIELDS = 28;
const SKIP_KEY_RE =
  /^(?:id|recordId|contentRecordId|contextId|parentContextId|dataCid|sha256|moduleUri|modulePath|schemaVersion|etag)$/i;
const DATA_URL_RE = /^data:[^;,]+[;,]/i;
const LONG_BLOB_RE = /^[A-Za-z0-9+/=_-]{96,}$/;

function cleanScalar(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.replace(/\s+/g, ' ').trim();
    if (!trimmed || trimmed.length > 2_000) return undefined;
    if (DATA_URL_RE.test(trimmed) || LONG_BLOB_RE.test(trimmed)) return undefined;
    return trimmed.slice(0, MAX_FIELD_VALUE_CHARS);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
}

function filterSecretKeys(obj: Record<string, unknown>, depth = 0, seen?: WeakSet<object>): Record<string, unknown> {
  if (depth > 8) return {};
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) return {};
  visited.add(obj);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (isSecretFieldKey(key) || SKIP_KEY_RE.test(key)) continue;
      if (isRecord(value)) {
        out[key] = filterSecretKeys(value, depth + 1, visited);
      } else {
        out[key] = value;
      }
    }
    return out;
  } finally {
    visited.delete(obj);
  }
}

/**
 * Builds a compact, secret-scrubbed plaintext summary of a structured record or
 * `files/v1` metadata object for ephemeral in-memory semantic embeddings.
 * Returns `''` if the record contains credential-like text or no readable fields.
 */
export function summarizeRecordForEmbedding(
  record: { protocol?: string; path: string; data: Record<string, unknown> },
  bundleLabel?: string,
): string {
  if (!isRecord(record.data)) return '';
  const parts: string[] = [];
  const label = typeof bundleLabel === 'string' ? bundleLabel.trim() : '';
  const safeForTitle = filterSecretKeys(record.data);
  const title = (recordTitle(safeForTitle) ?? '').trim();
  if (label) parts.push(label);
  if (record.path && record.path !== '*') parts.push(record.path);
  if (title) parts.push(title);

  let fieldCount = 0;
  let totalLen = parts.join(' ').length;

  const pushPart = (line: string) => {
    if (fieldCount >= MAX_FIELDS || totalLen >= MAX_SUMMARY_CHARS) return;
    if (title && line === title) return;
    parts.push(line);
    fieldCount += 1;
    totalLen += line.length + 1;
  };

  const prioritizedKeys = new Set<string>();
  const visit = (obj: Record<string, unknown>, prefix: string, depth: number) => {
    if (depth > 2 || fieldCount >= MAX_FIELDS || totalLen >= MAX_SUMMARY_CHARS) return;
    for (const [key, raw] of Object.entries(obj)) {
      if (fieldCount >= MAX_FIELDS || totalLen >= MAX_SUMMARY_CHARS) return;
      if (depth === 0 && prioritizedKeys.has(key)) continue;
      if (isSecretFieldKey(key) || SKIP_KEY_RE.test(key)) continue;
      const fieldName = prefix ? `${prefix}.${key}` : key;
      const scalar = cleanScalar(raw);
      if (scalar !== undefined) {
        if (key === 'title' || key === 'name') {
          if (scalar === title) continue;
        }
        pushPart(`${fieldName}: ${scalar}`);
        continue;
      }
      if (Array.isArray(raw)) {
        const vals: string[] = [];
        for (const item of raw.slice(0, 12)) {
          const itemScalar = cleanScalar(item);
          if (itemScalar !== undefined) vals.push(itemScalar);
        }
        if (vals.length > 0) pushPart(`${fieldName}: ${vals.join(', ')}`);
        continue;
      }
      if (isRecord(raw) && depth < 2) {
        // Avoid dragging full RecordReference link objects into embeddings beyond readable names.
        if (Object.hasOwn(raw, 'recordId') && Object.hasOwn(raw, 'moduleUri')) {
          const refName = cleanScalar(raw.name ?? raw.label ?? raw.title);
          if (refName) pushPart(`${fieldName}: ${refName}`);
          continue;
        }
        visit(raw, fieldName, depth + 1);
      }
    }
  };

  // Prioritize common `files/v1` metadata fields cleanly before recursing.
  if (record.path === 'file' || record.protocol === 'https://enbox.id/modules/files/v1') {
    for (const key of ['name', 'mediaType', 'description', 'notes', 'summary', 'category']) {
      const val = cleanScalar(record.data[key]);
      if (val !== undefined) {
        prioritizedKeys.add(key);
        if (val !== title) pushPart(`${key}: ${val}`);
      }
    }
  }
  visit(record.data, '', 0);

  const summary = parts.join(' | ').replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY_CHARS);
  if (!summary || detectCredentialLeak(summary).leaked) return '';
  return summary;
}

/**
 * Blends lexical and semantic record rankings using Reciprocal Rank Fusion (`k = 60`).
 */
export function fuseRecordRankings<T extends { id: string }>(
  lexical: readonly T[],
  semanticRanked: ReadonlyArray<{ id: string; score: number }>,
  allCandidates: readonly T[],
  limit: number,
  options?: { k?: number },
): T[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  if (boundedLimit === 0) return [];
  const k = options?.k ?? 60;
  const byId = new Map<string, { item: T; originalIndex: number }>();
  allCandidates.forEach((item, idx) => {
    if (!byId.has(item.id)) byId.set(item.id, { item, originalIndex: idx });
  });

  const scores = computeRrfScores(
    lexical.map(item => item.id),
    semanticRanked,
    byId,
    k,
  );

  return [...scores.entries()]
    .map(([id, score]) => ({ ...byId.get(id)!, score }))
    .sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex || a.item.id.localeCompare(b.item.id))
    .slice(0, boundedLimit)
    .map(entry => entry.item);
}
