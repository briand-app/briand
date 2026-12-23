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

/** The record type a path names: "budget/allocation" → "Allocation". */
export const typeLabel = (path: string) => humanize(path.split('/').at(-1) ?? path);
export function plural(label: string): string {
  if (/(?:series|species|ies|data|information)$/i.test(label)) return label;
  if (/[^aeiou]y$/i.test(label)) return label.slice(0, -1) + 'ies';
  if (/(?:s|x|ch|sh)$/i.test(label)) return label + 'es';
  return label + 's';
}

/** Generated schemas describe themselves as "Bills: bill record."; that tells a person nothing. */
export function usefulDescription(schema: JsonSchema | undefined): string | undefined {
  const text = typeof schema === 'object' && typeof schema.description === 'string' ? schema.description.trim() : '';
  return text && !/^[^:]{1,80}:\s*[\w\s/-]{1,80} record\.?$/i.test(text) ? text : undefined;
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

const isMoney = (value: unknown): value is { amount: string | number; currency: string } =>
  isFields(value) &&
  (typeof value.amount === 'string' || typeof value.amount === 'number') &&
  typeof value.currency === 'string';
function formatMoney(value: { amount: string | number; currency: string }): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: value.currency }).format(
      Number(value.amount),
    );
  } catch {
    return `${value.amount} ${value.currency}`;
  }
}

function recurrenceText(value: Fields): string | undefined {
  if (typeof value.frequency !== 'string') return undefined;
  const every = Number(value.interval) > 1 ? Number(value.interval) : 1;
  const unit = ({ daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as Record<string, string>)[
    value.frequency
  ];
  return !unit || every === 1 ? humanize(value.frequency) : `Every ${every} ${unit}s`;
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
    const visited = seen ?? new WeakSet<object>();
    if (visited.has(value)) return undefined;
    visited.add(value);
    try {
      const parts = value.map(item => displayValue(item, s?.items, root, depth + 1, visited)).filter(Boolean);
      return parts.length ? parts.join(', ') : undefined;
    } finally {
      visited.delete(value);
    }
  }
  if (!isFields(value)) return undefined;
  if (isMoney(value)) return formatMoney(value);
  const recurrence = recurrenceText(value);
  if (recurrence) return recurrence;
  if (typeof value.recordId === 'string') return 'Linked record';
  if (depth > 1) return undefined;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(value)) return undefined;
  visited.add(value);
  try {
    const parts = Object.entries(value)
      .filter(([key]) => !HIDDEN_FIELDS.has(key))
      .map(([key, child]) => {
        const text = displayValue(child, childSchema(s, key), root, depth + 1, visited);
        return text ? `${humanize(key)}: ${text}` : undefined;
      })
      .filter(Boolean);
    return parts.length ? parts.join(' · ') : undefined;
  } finally {
    visited.delete(value);
  }
}

/** A short name for a record, from the field people would call it by. */
export function recordTitle(data: unknown, depth = 0, seen?: WeakSet<object>): string | undefined {
  if (depth > 8) return undefined;
  if (typeof data === 'string') return data.split('\n')[0].slice(0, 90) || undefined;
  if (!isFields(data)) return undefined;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(data)) return undefined;
  visited.add(data);
  try {
    for (const field of TITLE_FIELDS) {
      const value = data[field];
      if (typeof value === 'string' && value.trim()) return value.trim().split('\n')[0].slice(0, 90);
    }
    // Nested identities, such as a watchlist instrument's symbol.
    for (const value of Object.values(data)) {
      if (isFields(value)) {
        const nested = recordTitle(value, depth + 1, visited);
        if (nested) return nested;
      }
    }
    return undefined;
  } finally {
    visited.delete(data);
  }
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
  const s = resolve(schema, schema);
  const title = recordTitle(data);
  const order = [...Object.keys(s?.properties ?? {}), ...Object.keys(data)];
  const facts: RecordFact[] = [];
  for (const key of new Set(order)) {
    if (HIDDEN_FIELDS.has(key) || !(key in data)) continue;
    const raw = data[key],
      fieldSchema = childSchema(s, key);
    // A group such as an instrument reads as its values ("Alphabet · NASDAQ"), minus the title.
    const group = summary && isFields(raw) && !isMoney(raw) && !recurrenceText(raw) && typeof raw.recordId !== 'string';
    const value = group
      ? Object.entries(raw)
          .filter(([field]) => !HIDDEN_FIELDS.has(field))
          .map(([field, child]) => displayValue(child, childSchema(resolve(fieldSchema, schema), field), schema, 1))
          .filter((text): text is string => !!text && text !== title)
          .join(' · ') || undefined
      : displayValue(raw, fieldSchema, schema);
    if (!value) continue;
    if (summary && (value === title || value.length > 60 || /^(?:notes|description|content|body)$/i.test(key)))
      continue;
    facts.push({ key, label: humanize(key), value });
    if (facts.length >= limit) break;
  }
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
