import { isRecord } from './record-schema';

export type RecordSortOrder = 'recent' | 'oldest';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})T/;

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

/** Formats a local `YYYY-MM-DDTHH:MM[:SS]` datetime string with the host's numeric UTC offset. */
export function localOffsetIso(localDateTime: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(localDateTime.trim());
  if (!match) return localDateTime;
  const [, day, hm, sec] = match;
  const base = `${day}T${hm}:${sec ?? '00'}`;
  const parsed = new Date(base);
  if (Number.isNaN(parsed.getTime())) return localDateTime;
  const offsetMin = -parsed.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${base}${sign}${hh}:${mm}`;
}
const TEMPORAL_DATA_KEYS = [
  'startsAt',
  'startDate',
  'dueDate',
  'dueAt',
  'date',
  'occurredAt',
  'scheduledFor',
  'endsAt',
  'endDate',
  'publishedAt',
  'createdAt',
] as const;

export function parseTemporalBound(
  raw: unknown,
  edge: 'start' | 'end',
): { ok: true; ms?: number; normalized?: string } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Date bound must be an ISO-8601 date or timestamp string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (trimmed.length > 64) {
    return { ok: false, message: 'Date bound must be 64 characters or fewer.' };
  }
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, message: `Invalid calendar date "${trimmed}".` };
    }
    const iso = edge === 'start' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
    return { ok: true, ms: Date.parse(iso), normalized: trimmed };
  }
  const tsPrefix = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!tsPrefix) {
    return { ok: false, message: `Invalid date bound "${trimmed}". Use YYYY-MM-DD or an ISO-8601 timestamp.` };
  }
  if (!isValidCalendarDate(Number(tsPrefix[1]), Number(tsPrefix[2]), Number(tsPrefix[3]))) {
    return { ok: false, message: `Invalid calendar date "${trimmed}".` };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, message: `Invalid ISO-8601 timestamp "${trimmed}".` };
  }
  return { ok: true, ms, normalized: trimmed };
}

function parseValueToMs(val: unknown): number | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    if (!isValidCalendarDate(year, month, day)) {
      return undefined;
    }
    return Date.UTC(year, month - 1, day);
  }
  const tsPrefix = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (tsPrefix && !isValidCalendarDate(Number(tsPrefix[1]), Number(tsPrefix[2]), Number(tsPrefix[3]))) {
    return undefined;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

export function extractRecordTimestampMs(data: unknown, fallbackIso?: string): number | undefined {
  if (isRecord(data)) {
    for (const key of TEMPORAL_DATA_KEYS) {
      if (data[key] !== undefined) {
        const parsed = parseValueToMs(data[key]);
        if (parsed !== undefined) return parsed;
      }
    }
  }
  return parseValueToMs(fallbackIso);
}

export function matchesTemporalWindow(recordMs: number | undefined, sinceMs?: number, untilMs?: number): boolean {
  if (sinceMs === undefined && untilMs === undefined) return true;
  if (recordMs === undefined) return false;
  if (sinceMs !== undefined && recordMs < sinceMs) return false;
  if (untilMs !== undefined && recordMs > untilMs) return false;
  return true;
}

export function compareRecordsByTemporalSort(
  a: { id: string; data: unknown; updatedAt?: string },
  b: { id: string; data: unknown; updatedAt?: string },
  sort: RecordSortOrder,
): number {
  const aMs = extractRecordTimestampMs(a.data, a.updatedAt);
  const bMs = extractRecordTimestampMs(b.data, b.updatedAt);
  if (aMs === undefined && bMs === undefined) return a.id.localeCompare(b.id);
  if (aMs === undefined) return 1;
  if (bMs === undefined) return -1;
  const diff = sort === 'recent' ? bMs - aMs : aMs - bMs;
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}
