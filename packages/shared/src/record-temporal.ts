import { isRecord } from './record-schema';

export type RecordSortOrder = 'recent' | 'oldest';

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?([Zz]|[+-](\d{2}):(\d{2}))?$/;

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function parseIsoDateTime(str: string) {
  const m = ISO_DATETIME_RE.exec(str);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0', m[8], m[9]].map(Number);
  return {
    m,
    dateOk: isValidCalendarDate(y, mo, d),
    timeOk: h <= 23 && mi <= 59 && s <= 59,
    offsetOk: m[8] === undefined || (oh <= 23 && om <= 59),
    hasTz: Boolean(m[7]),
  };
}

/** Formats a local `YYYY-MM-DDTHH:MM[:SS]` datetime string with the host's numeric UTC offset. */
export function localOffsetIso(localDateTime: string): string {
  const trimmed = localDateTime.trim();
  const p = parseIsoDateTime(trimmed);
  if (!p || !p.dateOk || !p.timeOk || p.hasTz || trimmed.includes('.')) return localDateTime;
  const base = `${p.m[1]}-${p.m[2]}-${p.m[3]}T${p.m[4]}:${p.m[5]}:${p.m[6] ?? '00'}`;
  const parsed = new Date(base);
  if (Number.isNaN(parsed.getTime())) return localDateTime;
  const offsetMin = -parsed.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${base}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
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
  if (typeof raw !== 'string')
    return { ok: false, message: 'Date bound must be an ISO-8601 date or timestamp string.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  if (trimmed.length > 64) return { ok: false, message: 'Date bound must be 64 characters or fewer.' };
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    if (!isValidCalendarDate(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])))
      return { ok: false, message: `Invalid calendar date "${trimmed}".` };
    const iso = edge === 'start' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
    return { ok: true, ms: Date.parse(iso), normalized: trimmed };
  }
  const p = parseIsoDateTime(trimmed);
  if (!p) return { ok: false, message: `Invalid date bound "${trimmed}". Use YYYY-MM-DD or an ISO-8601 timestamp.` };
  if (!p.dateOk) return { ok: false, message: `Invalid calendar date "${trimmed}".` };
  if (!p.timeOk) return { ok: false, message: `Invalid ISO-8601 timestamp "${trimmed}".` };
  if (!p.hasTz || !p.offsetOk)
    return {
      ok: false,
      message: `ISO-8601 timestamp "${trimmed}" must include a valid timezone offset (Z or ±HH:MM).`,
    };
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms)
    ? { ok: true, ms, normalized: trimmed }
    : { ok: false, message: `Invalid ISO-8601 timestamp "${trimmed}".` };
}

function parseValueToMs(val: unknown): number | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const [y, mo, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    return isValidCalendarDate(y, mo, d) ? Date.UTC(y, mo - 1, d) : undefined;
  }
  if (trimmed[10] === 'T' && DATE_ONLY_RE.test(trimmed.slice(0, 10))) {
    const p = parseIsoDateTime(trimmed);
    if (!p || !p.dateOk || !p.timeOk || !p.offsetOk) return undefined;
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
