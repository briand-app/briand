import { resolveSchema, type JsonSchema } from './json-schema.js';

/**
 * Plain-language presentation of module records and schemas. Module schemas are
 * written for machines (camelCase names, money as {amount, currency}, provenance,
 * record links), so every view that shows a record or a type goes through here.
 */

type Fields = Record<string, unknown>;
type SchemaObject = Exclude<JsonSchema, boolean>;
const isFields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

/** "dueOn" → "Due on", "partially-paid" → "Partially paid". */
// Abbreviations people write in capitals ("ETF", "ISIN"), wherever they fall in a label.
const ACRONYMS = new Set([
  'etf',
  'isin',
  'iban',
  'swift',
  'bic',
  'url',
  'uri',
  'id',
  'api',
  'pin',
  'vin',
  'ssn',
  'ein',
  'pdf',
  'cusip',
  'apr',
  'apy',
  'gpa',
  'sku',
  'upc',
  'isbn',
]);

export function humanize(key: string): string {
  const text = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  const words = text.split(' ').map(word => (ACRONYMS.has(word) ? word.toUpperCase() : word));
  const joined = words.join(' ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

const BLOCKED_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const splitPath = (path: string) => path.split('.').filter(Boolean);

/** Humanizes a dotted or slash field path, omitting a leading "fields." wrapper. */
export function formatFieldPath(path: string): string {
  const raw = splitPath(path.replace(/^\/+/, '').replaceAll('/', '.'));
  return (raw.length > 1 && raw[0] === 'fields' ? raw.slice(1) : raw).map(humanize).join(' › ');
}

/** Reads a value along a dotted path, guarding against prototype keys. */
export function getAtPath(obj: unknown, path: string): unknown {
  const segments = splitPath(path);
  let cur: unknown = segments.length ? obj : undefined;
  for (const key of segments) {
    if (BLOCKED_PATH_SEGMENTS.has(key) || !isFields(cur) || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** Immutably updates a dotted path, pruning empty parent plain objects when deleting leaves. */
export function setAtPath(obj: Fields, path: string, value: unknown): Fields {
  const segments = splitPath(path);
  if (!segments.length || segments.some(key => BLOCKED_PATH_SEGMENTS.has(key))) return { ...obj };
  const update = (cur: Fields, idx: number): Fields => {
    const key = segments[idx]!;
    if (idx === segments.length - 1) {
      const copy = { ...cur };
      if (value === undefined) delete copy[key];
      else copy[key] = value;
      return copy;
    }
    const existing = Object.hasOwn(cur, key) && isFields(cur[key]) ? cur[key] : undefined;
    if (value === undefined && !existing) return { ...cur };
    const next = update(existing ?? {}, idx + 1);
    const copy = { ...cur };
    if (value === undefined && !Object.keys(next).length) delete copy[key];
    else copy[key] = next;
    return copy;
  };
  return update(obj, 0);
}

/** Resolves the `$ref`-dereferenced JSON Schema at a dotted property path. */
export function resolvePathSchema(rootSchema: JsonSchema | undefined, path: string): JsonSchema | undefined {
  const segments = splitPath(path);
  if (!rootSchema || !segments.length) return undefined;
  let cur: JsonSchema = rootSchema;
  for (const key of segments) {
    const obj = BLOCKED_PATH_SEGMENTS.has(key) ? undefined : resolve(cur, rootSchema);
    const next =
      obj?.properties && Object.hasOwn(obj.properties, key)
        ? obj.properties[key]
        : typeof obj?.additionalProperties === 'object'
          ? obj.additionalProperties
          : undefined;
    if (next === undefined) return undefined;
    cur = resolveSchema(next, rootSchema);
  }
  return cur;
}

/** The record type a path names: "budget/allocation" → "Allocation". */
export const typeLabel = (path: string) => humanize(path.split('/').at(-1) ?? path);
export function plural(label: string): string {
  if (/(?:series|species|ies|data|information)$/i.test(label)) return label;
  if (/[^aeiou]y$/i.test(label)) return label.slice(0, -1) + 'ies';
  if (/(?:s|x|ch|sh)$/i.test(label)) return label + 'es';
  return label + 's';
}

// Fields that hold provenance or links to other records. They stay in the data but
// say nothing a person needs when scanning a record.
const HIDDEN_FIELDS = new Set([
  'source',
  'labels',
  'alerts',
  'id',
  'recordId',
  'contextId',
  'parentContextId',
  'tenantDid',
  'moduleUri',
  'modulePath',
  'schemaVersion',
  'logicalId',
  'conversationId',
  'messageId',
]);
// A ticker symbol names a security better than its company name, so it comes first.
const TITLE_FIELDS = [
  'title',
  'symbol',
  'name',
  'label',
  'displayName',
  'payee',
  'service',
  'merchant',
  'category',
  'headline',
  'summary',
  'description',
  'content',
  'text',
];

const resolve = (schema: JsonSchema | undefined, root: JsonSchema | undefined): SchemaObject | undefined => {
  if (!schema) return undefined;
  const resolved = root ? resolveSchema(schema, root) : schema;
  return typeof resolved === 'object' ? resolved : undefined;
};
const childSchema = (schema: SchemaObject | undefined, key: string) => schema?.properties?.[key];

const DECIMAL_AMOUNT_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const MAX_DECIMAL_EXPONENT = 1000;

/**
 * Normalizes a finite decimal amount using pure string manipulation (no float conversion for strings):
 * trims whitespace, strips leading `+`, leading integer zeros, and redundant trailing fractional zeros,
 * normalizes `-0` / `-0.00` to `'0'`, and preserves arbitrary precision (including 80+ char decimals).
 */
export function normalizeDecimalAmount(raw: string | number): string | undefined {
  let str: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined;
    if (raw === 0) return '0';
    str = String(raw);
  } else {
    str = raw.trim();
    if (!str) return undefined;
  }

  const match = DECIMAL_AMOUNT_RE.exec(str);
  if (!match) return undefined;

  const sign = match[1] === '-' ? '-' : '';
  let intPart = match[2] ?? '';
  let fracPart = match[3] ?? match[4] ?? '';
  const expStr = match[5];

  if (!/[1-9]/.test(intPart) && !/[1-9]/.test(fracPart)) return '0';

  if (expStr !== undefined) {
    const exp = Number.parseInt(expStr, 10);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) return undefined;
    const digits = intPart + fracPart;
    const point = intPart.length + exp;
    if (point <= 0) {
      intPart = '0';
      fracPart = '0'.repeat(-point) + digits;
    } else if (point >= digits.length) {
      intPart = digits + '0'.repeat(point - digits.length);
      fracPart = '';
    } else {
      intPart = digits.slice(0, point);
      fracPart = digits.slice(point);
    }
  }

  const normInt = intPart.replace(/^0+/, '') || '0';
  const normFrac = fracPart.replace(/0+$/, '');
  if (normInt === '0' && normFrac === '') return '0';
  return normFrac ? `${sign}${normInt}.${normFrac}` : `${sign}${normInt}`;
}

function padDecimalFraction(normalized: string, minFractionDigits: number): string {
  if (minFractionDigits <= 0) return normalized;
  const dot = normalized.indexOf('.');
  if (dot === -1) return `${normalized}.${'0'.repeat(minFractionDigits)}`;
  const fracLen = normalized.length - dot - 1;
  return fracLen < minFractionDigits ? `${normalized}${'0'.repeat(minFractionDigits - fracLen)}` : normalized;
}

/** Exact unrounded decimal amount with currency code, preserving all significant digits. */
export function formatExactMoney(value: { amount: string | number; currency: string }): string {
  const currency = value.currency.trim().toUpperCase();
  const normalized = normalizeDecimalAmount(value.amount);
  if (!normalized) {
    const raw = String(value.amount).trim();
    return currency ? `${currency} ${raw}`.trim() : raw;
  }
  let minFractionDigits = 0;
  if (currency) {
    try {
      minFractionDigits =
        new Intl.NumberFormat(undefined, { style: 'currency', currency }).resolvedOptions().minimumFractionDigits ?? 0;
    } catch {
      minFractionDigits = 0;
    }
  }
  const amountText = padDecimalFraction(normalized, minFractionDigits);
  return currency ? `${currency} ${amountText}` : amountText;
}

const isMoney = (value: unknown): value is { amount: string | number; currency: string } =>
  isFields(value) &&
  (typeof value.amount === 'string' || typeof value.amount === 'number') &&
  typeof value.currency === 'string';
function formatMoney(value: { amount: string | number; currency: string }): string {
  const currency = value.currency.trim().toUpperCase();
  const normalized = normalizeDecimalAmount(value.amount);
  if (!normalized || !currency) {
    const raw = String(value.amount).trim();
    return currency ? `${raw} ${currency}`.trim() : raw;
  }
  try {
    const base = new Intl.NumberFormat(undefined, { style: 'currency', currency });
    const { minimumFractionDigits = 0, maximumFractionDigits = 2 } = base.resolvedOptions();
    const dot = normalized.indexOf('.');
    const fracLen = dot === -1 ? 0 : normalized.length - dot - 1;
    if (fracLen <= maximumFractionDigits) {
      return base.format(normalized as Intl.StringNumericLiteral);
    }
    if (fracLen <= 20) {
      return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency,
        minimumFractionDigits,
        maximumFractionDigits: fracLen,
      }).format(normalized as Intl.StringNumericLiteral);
    }
    return `${currency} ${padDecimalFraction(normalized, minimumFractionDigits)}`;
  } catch {
    return `${currency} ${normalized}`;
  }
}

const WEEKDAY_LABELS: Record<string, string> = {
  MO: 'Mon',
  TU: 'Tue',
  WE: 'Wed',
  TH: 'Thu',
  FR: 'Fri',
  SA: 'Sat',
  SU: 'Sun',
};

const LINK_LABEL_FIELDS = ['label', 'title', 'name', 'displayName', 'filename'] as const;

function formatWeekdayToken(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined;
  const trimmed = token.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (WEEKDAY_LABELS[upper]) return WEEKDAY_LABELS[upper];
  // Preserve ordinal RFC 5545 weekday tokens like "2MO" or "-1FR" as written.
  if (/^[+-]?\d+[A-Z]{2}$/.test(upper)) return upper;
  return humanize(trimmed);
}

function formatWeekdays(raw: unknown): string | undefined {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const formatted = list.map(formatWeekdayToken).filter((day): day is string => Boolean(day));
  return formatted.length ? formatted.join(', ') : undefined;
}

function recurrenceText(
  value: Fields,
  schema?: SchemaObject,
  root?: JsonSchema,
  depth = 0,
  seen?: WeakSet<object>,
): string | undefined {
  if (typeof value.frequency !== 'string' || !value.frequency.trim()) return undefined;
  const freq = value.frequency.trim().toLowerCase();
  const rawInterval =
    typeof value.interval === 'number' || typeof value.interval === 'string' ? Number(value.interval) : 1;
  const every = Number.isFinite(rawInterval) && rawInterval > 1 ? rawInterval : 1;
  const unit = ({ daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as Record<string, string>)[freq];
  const base = !unit
    ? every === 1
      ? humanize(value.frequency)
      : `${humanize(value.frequency)} (every ${every})`
    : every === 1
      ? humanize(value.frequency)
      : `Every ${every} ${unit}s`;

  const handled = new Set<string>(['frequency', 'interval']);

  let weekdays: string | undefined;
  if ('weekdays' in value) {
    weekdays = formatWeekdays(value.weekdays);
    handled.add('weekdays');
  } else if ('byDay' in value) {
    weekdays = formatWeekdays(value.byDay);
    handled.add('byDay');
  }

  const headline = weekdays ? `${base} on ${weekdays}` : base;
  const parts: string[] = [headline];

  const untilKey = ['until', 'endDate', 'endsOn'].find(
    key => typeof value[key] === 'string' && value[key].trim().length > 0,
  );
  if (untilKey) {
    const rawUntil = String(value[untilKey]).trim();
    parts.push(`until ${formatDate(rawUntil, /T\d/.test(rawUntil))}`);
    handled.add(untilKey);
  }

  const rawCount =
    typeof value.count === 'number' || typeof value.count === 'string' ? Number(value.count) : Number.NaN;
  if (Number.isFinite(rawCount) && rawCount > 0) {
    parts.push(`${rawCount.toLocaleString()} ${rawCount === 1 ? 'time' : 'times'}`);
    handled.add('count');
  }

  const extraKeys = Object.keys(value)
    .filter(key => !handled.has(key) && !HIDDEN_FIELDS.has(key))
    .sort();
  if (extraKeys.length) {
    withVisit(value, seen, visited => {
      for (const key of extraKeys) {
        const text = displayValue(value[key], childSchema(schema, key), root, depth + 1, visited);
        if (text) parts.push(`${humanize(key)}: ${text}`);
      }
    });
  }

  return parts.join(' · ');
}

/** Human-readable label embedded on a record link object, never exposing its raw recordId. */
export function recordLinkLabel(value: Fields): string | undefined {
  if (typeof value.recordId !== 'string') return undefined;
  for (const field of LINK_LABEL_FIELDS) {
    const label = value[field];
    if (typeof label === 'string') {
      const trimmed = label.trim().split('\n')[0]?.slice(0, 90);
      if (trimmed && trimmed !== value.recordId) return trimmed;
    }
  }
  return undefined;
}

function recordLinkText(value: Fields): string | undefined {
  if (typeof value.recordId !== 'string') return undefined;
  const explicit = recordLinkLabel(value);
  if (explicit) return explicit;
  const path = typeof value.modulePath === 'string' ? value.modulePath.trim() : '';
  const segment = path ? path.split('/').filter(Boolean).at(-1) : undefined;
  if (segment) return `Linked ${humanize(segment).toLowerCase()}`;
  return 'Linked record';
}

/** Calendar dates are shown as written, never shifted by the viewer's timezone. */
function formatDate(value: string, withTime: boolean): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return withTime && !day
    ? date.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function withVisit<T>(obj: object, seen: WeakSet<object> | undefined, fn: (v: WeakSet<object>) => T): T | undefined {
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) return undefined;
  visited.add(obj);
  try {
    return fn(visited);
  } finally {
    visited.delete(obj);
  }
}

const ADDRESS_PART_KEYS = ['street', 'locality', 'region', 'postalCode', 'countryCode'] as const;
const ADDRESS_ALL_KEYS = new Set<string>(['formatted', ...ADDRESS_PART_KEYS]);

/** Formats structured address parts (`street`, `locality`, `region`, `postalCode`, `countryCode`) into one line. */
export function formatAddressParts(value: Fields): string | undefined {
  const part = (key: (typeof ADDRESS_PART_KEYS)[number]) => (typeof value[key] === 'string' ? value[key].trim() : '');
  const regionPostal = [part('region'), part('postalCode')].filter(Boolean).join(' ');
  const parts = [part('street'), part('locality'), regionPostal, part('countryCode')].filter(Boolean);
  return parts.length ? parts.join(', ') : undefined;
}

function formatAddress(value: Fields): string | undefined {
  const keys = Object.keys(value).filter(key => !HIDDEN_FIELDS.has(key));
  if (!keys.length || !keys.every(key => ADDRESS_ALL_KEYS.has(key)) || !keys.some(key => key !== 'region')) {
    return undefined;
  }
  if (typeof value.formatted === 'string' && value.formatted.trim()) return value.formatted.trim();
  return formatAddressParts(value);
}

const isAtomicFactObject = (value: Fields): boolean =>
  isMoney(value) ||
  (typeof value.frequency === 'string' && value.frequency.trim().length > 0) ||
  typeof value.recordId === 'string' ||
  formatAddress(value) !== undefined;

/** Plain text for one stored value, or undefined when there is nothing worth showing. */
export function displayValue(
  value: unknown,
  schema?: JsonSchema,
  root?: JsonSchema,
  depth = 0,
  seen?: WeakSet<object>,
): string | undefined {
  if (value === undefined || value === null || value === '' || depth > 8) return undefined;
  const s = resolve(schema, root);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return value.toLocaleString();
  if (typeof value === 'string') {
    if (s?.format === 'date' || (!s && /^\d{4}-\d{2}-\d{2}$/.test(value))) return formatDate(value, false);
    if (s?.format === 'date-time' || (!s && /^\d{4}-\d{2}-\d{2}T\d/.test(value))) return formatDate(value, true);
    return s?.enum ? humanize(value) : value;
  }
  if (Array.isArray(value)) {
    return withVisit(value, seen, visited => {
      const parts = value.map(item => displayValue(item, s?.items, root, depth + 1, visited)).filter(Boolean);
      return parts.length ? parts.join(', ') : undefined;
    });
  }
  if (!isFields(value)) return undefined;
  if (isMoney(value)) return formatMoney(value) || undefined;
  const recurrence = recurrenceText(value, s, root, depth, seen);
  if (recurrence) return recurrence;
  const link = recordLinkText(value);
  if (link) return link;
  const address = formatAddress(value);
  if (address) return address;
  return withVisit(value, seen, visited => {
    const parts = Object.entries(value)
      .filter(([key]) => !HIDDEN_FIELDS.has(key))
      .map(([key, child]) => {
        const text = displayValue(child, childSchema(s, key), root, depth + 1, visited);
        return text ? `${humanize(key)}: ${text}` : undefined;
      })
      .filter(Boolean);
    return parts.length ? parts.join(' · ') : undefined;
  });
}

/** A short name for a record, from the field people would call it by. */
export function recordTitle(data: unknown, depth = 0, seen?: WeakSet<object>): string | undefined {
  if (depth > 8) return undefined;
  if (typeof data === 'string') return data.split('\n')[0].slice(0, 90) || undefined;
  if (!isFields(data)) return undefined;
  return withVisit(data, seen, visited => {
    for (const field of TITLE_FIELDS) {
      const value = data[field];
      if (typeof value === 'string' && value.trim()) return value.trim().split('\n')[0].slice(0, 90);
    }
    // Nested identities, such as a watchlist instrument's symbol.
    for (const value of Object.values(data)) {
      const nested = isFields(value) ? recordTitle(value, depth + 1, visited) : undefined;
      if (nested) return nested;
    }
    return undefined;
  });
}

/** The exact top-level key used by recordTitle, or undefined when nested/non-object. */
export function recordTitleField(data: unknown): string | undefined {
  if (!isFields(data)) return undefined;
  for (const field of TITLE_FIELDS) {
    const value = data[field];
    if (typeof value === 'string' && value.trim()) return field;
  }
  return undefined;
}

interface RecordFact {
  key: string;
  label: string;
  value: string;
}
/**
 * The fields worth reading, in schema order. Summary mode drops the title field,
 * long free text and anything that doesn't fit on one line.
 */
export function recordFacts(data: unknown, schema?: JsonSchema, { summary = false, limit = 99 } = {}): RecordFact[] {
  if (!isFields(data))
    return typeof data === 'string' && !summary ? [{ key: 'value', label: 'Text', value: data }] : [];
  const title = recordTitle(data);
  const facts: RecordFact[] = [];
  const walk = (
    obj: Fields,
    currentSchema: SchemaObject | undefined,
    prefix: string,
    depth: number,
    seen?: WeakSet<object>,
  ): void => {
    withVisit(obj, seen, visited => {
      const order = [...Object.keys(currentSchema?.properties ?? {}), ...Object.keys(obj)];
      for (const key of new Set(order)) {
        if (facts.length >= limit) return;
        if (HIDDEN_FIELDS.has(key) || !Object.hasOwn(obj, key)) continue;
        const raw = obj[key];
        const fieldSchema = childSchema(currentSchema, key);
        const path = prefix ? `${prefix}.${key}` : key;
        if (isFields(raw) && !isAtomicFactObject(raw) && depth < 6) {
          walk(raw, resolve(fieldSchema, schema), path, depth + 1, visited);
          continue;
        }
        const value = displayValue(raw, fieldSchema, schema);
        if (!value) continue;
        if (summary && (value === title || value.length > 60 || /^(?:notes|description|content|body)$/i.test(key)))
          continue;
        facts.push({ key: path, label: formatFieldPath(path), value });
      }
    });
  };
  walk(data, resolve(schema, schema), '', 0);
  return facts;
}

/** Provenance, tags and links to other records: kept with the data, left out of forms and summaries. */
export const isTechnicalField = (key: string) => HIDDEN_FIELDS.has(key);

interface FieldShape {
  kind: string;
  choices?: string[];
  fields?: Array<{ name: string; schema: JsonSchema; required: boolean }>;
}
/** What a schema field holds, in words, with any nested fields to explore. */
export function fieldShape(schema: JsonSchema, root: JsonSchema): FieldShape {
  const s = resolve(schema, root);
  if (!s) return { kind: schema === false ? 'Not allowed' : 'Anything' };
  const props = s.properties ?? {};
  const fields = Object.entries(props).map(([name, child]) => ({
    name,
    schema: child,
    required: !!s.required?.includes(name),
  }));
  if ('amount' in props && 'currency' in props) return { kind: 'Amount and currency' };
  if ('frequency' in props) return { kind: 'Repeat schedule', fields };
  if ('recordId' in props) return { kind: 'Link to another record' };
  if (s.enum) return { kind: 'Choice', choices: s.enum.map(option => humanize(String(option))) };
  if ('const' in s) return { kind: `Always “${String(s.const)}”` };
  if ((s.oneOf || s.anyOf) && !s.properties) return { kind: 'One of several forms' };
  const type = Array.isArray(s.type) ? s.type.find(item => item !== 'null') : s.type;
  if (type === 'array' || s.items) {
    const item: FieldShape = s.items ? fieldShape(s.items, root) : { kind: 'Anything' };
    const kind =
      item.kind === 'Group of fields'
        ? 'List of entries'
        : item.kind === 'Choice'
          ? 'Several choices'
          : item.kind === 'Link to another record'
            ? 'List of links to other records'
            : `List of ${item.kind.charAt(0).toLowerCase()}${item.kind.slice(1)}`;
    return { ...item, kind };
  }
  if (type === 'object' || s.properties) return { kind: 'Group of fields', fields };
  if (type === 'boolean') return { kind: 'Yes or no' };
  if (type === 'integer') return { kind: 'Whole number' };
  if (type === 'number') return { kind: 'Number' };
  if (s.format === 'date') return { kind: 'Date' };
  if (s.format === 'date-time') return { kind: 'Date and time' };
  if (s.format === 'uri' || s.format === 'url') return { kind: 'Web address' };
  if (s.format === 'email') return { kind: 'Email address' };
  return { kind: (s.maxLength ?? 0) > 500 ? 'Long text' : 'Text' };
}
