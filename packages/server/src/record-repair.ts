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

/**
 * A wall-clock time ("2026-11-23T09:00" or with seconds) as an RFC 3339 date-time in a zone
 * ("2026-11-23T09:00:00-08:00"). A model writing a calendar entry gives the time on the clock; collections
 * require the offset. Returns undefined for anything that is not a plain wall-clock time.
 */
export function wallClockInZone(value: string, zone: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(value.trim());
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second = '00'] = match;
  const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (!Number.isFinite(wall) || new Date(wall).getUTCDate() !== Number(day)) return undefined;
  // The offset in force at that wall-clock time: look once, then again at the instant that offset implies, which
  // settles the hours either side of a daylight-saving change.
  let offset = offsetMinutes(zone, wall);
  offset = offsetMinutes(zone, wall - offset * 60000);
  const sign = offset < 0 ? '-' : '+',
    size = Math.abs(offset);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${String(Math.floor(size / 60)).padStart(2, '0')}:${String(size % 60).padStart(2, '0')}`;
}

/**
 * Completes wall-clock times in a record's date-time fields with the offset of the record's own `timeZone`, or
 * failing that the owner's. Fields already carrying an offset, and records with no usable zone, are left as given.
 */
export function completeDateTimes(
  data: Record<string, unknown>,
  schema: JsonSchema | undefined,
  ownerZone?: string,
): Record<string, unknown> {
  const properties = (schema as { properties?: Record<string, { format?: string }> } | undefined)?.properties;
  if (!properties) return data;
  const zone = knownTimeZone(data.timeZone) ?? ownerZone;
  if (!zone) return data;
  let changed: Record<string, unknown> | undefined;
  for (const [field, value] of Object.entries(data)) {
    if (typeof value !== 'string' || properties[field]?.format !== 'date-time') continue;
    const complete = wallClockInZone(value, zone);
    if (complete) (changed ??= { ...data })[field] = complete;
  }
  // Say which zone the times were read in, where the collection has a place for it.
  if (changed && properties.timeZone && changed.timeZone === undefined) changed.timeZone = zone;
  return changed ?? data;
}
