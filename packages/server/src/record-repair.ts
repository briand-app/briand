import { resolveSchema, type JsonSchema } from '@briand/shared/json-schema';
import { isRecord } from '@briand/shared/record-schema';

/** An IANA zone the runtime knows, or undefined. Anything else from a browser or a model is dropped, not trusted. */
export function knownTimeZone(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > 64 ||
    !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(value)
  )
    return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

/** The offset, in minutes, that a zone has at an instant. */
function offsetMinutes(zone: string, instant: number): number {
  const m = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(instant))
      .map(p => [p.type, Number(p.value)]),
  );
  return Math.round((Date.UTC(m.year, m.month - 1, m.day, m.hour, m.minute, m.second) - instant) / 60000);
}

/**
 * A wall-clock time ("2026-11-23T09:00" or with seconds / fractional seconds) as an RFC 3339 date-time in a zone
 * ("2026-11-23T09:00:00-08:00"). Returns undefined for anything that is not a valid plain wall-clock time.
 */
export function wallClockInZone(value: string, zone: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(value.trim());
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second = '00', fraction = ''] = match;
  const nums = [year, month, day, hour, minute, second].map(Number);
  const wall = Date.UTC(nums[0], nums[1] - 1, nums[2], nums[3], nums[4], nums[5]);
  const c = new Date(wall);
  const actual = [
    c.getUTCFullYear(),
    c.getUTCMonth() + 1,
    c.getUTCDate(),
    c.getUTCHours(),
    c.getUTCMinutes(),
    c.getUTCSeconds(),
  ];
  if (!Number.isFinite(wall) || nums.some((n, i) => n !== actual[i])) return undefined;
  // Resolve twice to settle either side of a daylight-saving transition.
  let offset = offsetMinutes(zone, wall);
  offset = offsetMinutes(zone, wall - offset * 60000);
  const sign = offset < 0 ? '-' : '+';
  const size = Math.abs(offset);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}${sign}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`;
}

function nodeVariants(
  raw: unknown,
  root: JsonSchema,
  depth = 0,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (depth > 8 || !isRecord(raw)) return out;
  const node = resolveSchema(raw as JsonSchema, root);
  if (!isRecord(node)) return out;
  out.push(node);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(node[key])) for (const branch of node[key]) nodeVariants(branch, root, depth + 1, out);
  }
  return out;
}

function completeValue(value: unknown, rawNode: unknown, root: JsonSchema, zone: string, depth: number): unknown {
  if (depth > 12 || !isRecord(rawNode) || (typeof value !== 'string' && (!value || typeof value !== 'object')))
    return value;
  const variants = nodeVariants(rawNode, root);
  if (typeof value === 'string') {
    return variants.some(v => v.format === 'date-time') ? (wallClockInZone(value, zone) ?? value) : value;
  }
  const firstMatch = (val: unknown, schemas: readonly Record<string, unknown>[], z: string) => {
    for (const s of schemas) {
      const next = completeValue(val, s, root, z, depth + 1);
      if (next !== val) return next;
    }
    return val;
  };
  if (Array.isArray(value)) {
    const itemSchemas = variants.map(v => v.items).filter(isRecord);
    if (!itemSchemas.length) return value;
    const mapped = value.map(item => firstMatch(item, itemSchemas, zone));
    return mapped.some((v, i) => v !== value[i]) ? mapped : value;
  }
  if (isRecord(value)) {
    const extra = variants.map(v => v.additionalProperties).filter(isRecord);
    const localZone = knownTimeZone(value.timeZone) ?? zone;
    let changed: Record<string, unknown> | undefined;
    for (const [field, fieldVal] of Object.entries(value)) {
      const propSchemas = variants
        .map(v => (isRecord(v.properties) ? v.properties[field] : undefined))
        .filter(isRecord);
      const next = firstMatch(fieldVal, propSchemas.length ? propSchemas : extra, localZone);
      if (next !== fieldVal) (changed ??= { ...value })[field] = next;
    }
    return changed ?? value;
  }
  return value;
}

/**
 * Completes wall-clock times in a record's date-time fields (including `anyOf`/`oneOf`, local `$ref`
 * definitions, and nested objects/arrays) with the offset of the record's own `timeZone`, or
 * failing that the owner's. Fields already carrying an offset, and records with no usable zone, are left as given.
 */
export function completeDateTimes(
  data: Record<string, unknown>,
  schema: JsonSchema | undefined,
  ownerZone?: string,
): Record<string, unknown> {
  if (!isRecord(schema)) return data;
  const zone = knownTimeZone(data.timeZone) ?? ownerZone;
  if (!zone) return data;
  const completed = completeValue(data, schema, schema, zone, 0) as Record<string, unknown>;
  if (completed === data) return data;
  // Say which zone the times were read in, where the collection has a place for it.
  if (isRecord(schema.properties) && schema.properties.timeZone && completed.timeZone === undefined) {
    completed.timeZone = zone;
  }
  return completed;
}
