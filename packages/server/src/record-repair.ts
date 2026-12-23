import type { JsonSchema } from '@briand/shared/record-schema';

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
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const part = (type: string) => Number(parts.find(item => item.type === type)!.value);
  return Math.round(
    (Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - instant) /
      60000,
  );
}

const BLOCKED_POINTER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * A wall-clock time ("2026-11-23T09:00" or with seconds / fractional seconds) as an RFC 3339 date-time in a zone
 * ("2026-11-23T09:00:00-08:00"). A model writing a calendar entry gives the time on the clock; collections
 * require the offset. Returns undefined for anything that is not a valid plain wall-clock time.
 */
export function wallClockInZone(value: string, zone: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(value.trim());
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second = '00', fraction = ''] = match;
  const y = Number(year);
  const mo = Number(month);
  const d = Number(day);
  const h = Number(hour);
  const mi = Number(minute);
  const s = Number(second);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (!Number.isFinite(wall)) return undefined;
  const check = new Date(wall);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  ) {
    return undefined;
  }
  // The offset in force at that wall-clock time: look once, then again at the instant that offset implies, which
  // settles the hours either side of a daylight-saving change.
  let offset = offsetMinutes(zone, wall);
  offset = offsetMinutes(zone, wall - offset * 60000);
  const sign = offset < 0 ? '-' : '+',
    size = Math.abs(offset);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}${sign}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function resolveLocalRef(node: Record<string, unknown>, root: Record<string, unknown>): Record<string, unknown> {
  let current = node;
  const seen = new Set<string>();
  while (typeof current.$ref === 'string' && current.$ref.startsWith('#/')) {
    if (seen.has(current.$ref) || seen.size > 16) break;
    seen.add(current.$ref);
    const parts = current.$ref
      .slice(2)
      .split('/')
      .map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let target: unknown = root;
    for (const part of parts) {
      if (BLOCKED_POINTER_KEYS.has(part) || !isPlainObject(target)) {
        target = undefined;
        break;
      }
      target = target[part];
    }
    if (!isPlainObject(target)) break;
    current = target;
  }
  return current;
}

function isDateTimeSchema(rawNode: unknown, root: Record<string, unknown>, depth = 0): boolean {
  if (depth > 12 || !isPlainObject(rawNode)) return false;
  const node = resolveLocalRef(rawNode, root);
  if (node.format === 'date-time') return true;
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.some(branch => isDateTimeSchema(branch, root, depth + 1))) {
      return true;
    }
  }
  return false;
}

function collectNodeVariants(
  rawNode: unknown,
  root: Record<string, unknown>,
  depth = 0,
  out: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (depth > 8 || !isPlainObject(rawNode)) return out;
  const node = resolveLocalRef(rawNode, root);
  out.push(node);
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      for (const branch of branches) collectNodeVariants(branch, root, depth + 1, out);
    }
  }
  return out;
}

function completeValue(
  value: unknown,
  rawNode: unknown,
  root: Record<string, unknown>,
  zone: string,
  depth: number,
): unknown {
  if (depth > 12 || !isPlainObject(rawNode)) return value;
  if (typeof value === 'string') {
    if (!isDateTimeSchema(rawNode, root)) return value;
    return wallClockInZone(value, zone) ?? value;
  }
  if (Array.isArray(value)) {
    const itemSchemas = collectNodeVariants(rawNode, root)
      .map(variant => variant.items)
      .filter(isPlainObject);
    if (!itemSchemas.length) return value;
    let changed: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      let next = value[i];
      for (const itemSchema of itemSchemas) {
        const candidate = completeValue(next, itemSchema, root, zone, depth + 1);
        if (candidate !== next) {
          next = candidate;
          break;
        }
      }
      if (next !== value[i]) {
        changed ??= [...value];
        changed[i] = next;
      }
    }
    return changed ?? value;
  }
  if (isPlainObject(value)) {
    const variants = collectNodeVariants(rawNode, root);
    const propSchemasByKey = new Map<string, Record<string, unknown>[]>();
    const extraSchemas: Record<string, unknown>[] = [];
    for (const variant of variants) {
      if (isPlainObject(variant.properties)) {
        for (const [k, prop] of Object.entries(variant.properties)) {
          if (!isPlainObject(prop)) continue;
          const list = propSchemasByKey.get(k);
          if (list) list.push(prop);
          else propSchemasByKey.set(k, [prop]);
        }
      }
      if (isPlainObject(variant.additionalProperties)) {
        extraSchemas.push(variant.additionalProperties);
      }
    }
    if (!propSchemasByKey.size && !extraSchemas.length) return value;
    const localZone = knownTimeZone(value.timeZone) ?? zone;
    let changed: Record<string, unknown> | undefined;
    for (const [field, fieldVal] of Object.entries(value)) {
      const candidates = propSchemasByKey.get(field) ?? extraSchemas;
      if (!candidates.length) continue;
      let next = fieldVal;
      for (const propSchema of candidates) {
        const candidate = completeValue(next, propSchema, root, localZone, depth + 1);
        if (candidate !== next) {
          next = candidate;
          break;
        }
      }
      if (next !== fieldVal) {
        changed ??= { ...value };
        changed[field] = next;
      }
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
  if (!isPlainObject(schema)) return data;
  const zone = knownTimeZone(data.timeZone) ?? ownerZone;
  if (!zone) return data;
  const completed = completeValue(data, schema, schema, zone, 0) as Record<string, unknown>;
  if (completed === data) return data;
  const rootProps = isPlainObject(schema.properties) ? schema.properties : undefined;
  // Say which zone the times were read in, where the collection has a place for it.
  if (rootProps?.timeZone && completed.timeZone === undefined) completed.timeZone = zone;
  return completed;
}
