import { Temporal } from '@js-temporal/polyfill';
import { RRule } from 'rrule/dist/esm/index.js';
import { isRecord } from '@briand/shared/record-schema';

type Fields = Record<string, unknown>;
export type Occurrence = { start: Date; end?: Date; allDay: boolean; location?: string };
const frequencies = new Map([
  ['daily', RRule.DAILY],
  ['weekly', RRule.WEEKLY],
  ['monthly', RRule.MONTHLY],
  ['yearly', RRule.YEARLY],
]);
const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const str = (v: unknown) => (typeof v === 'string' ? v : '');

function midnight(value: string) {
  const d = Temporal.PlainDate.from(value);
  return new Date(d.year, d.month - 1, d.day);
}
function instant(value: string) {
  return new Date(Temporal.Instant.from(value).epochMilliseconds);
}
function wallTime(time: Date, zone: string) {
  const d = Temporal.Instant.fromEpochMilliseconds(time.getTime()).toZonedDateTimeISO(zone);
  return new Date(Date.UTC(d.year, d.month - 1, d.day, d.hour, d.minute, d.second, d.millisecond));
}
function inZone(wall: Date, zone: string) {
  const d = Temporal.PlainDateTime.from(wall.toISOString().slice(0, -1)).toZonedDateTime(zone);
  return new Date(d.epochMilliseconds);
}

/** Expand in calendar (wall-clock) time, then apply exceptions by original instant or local date. */
export function occurrences(event: Fields, exceptions: Fields[], from: Date, until: Date): Occurrence[] {
  if (!isRecord(event.recurrence) || event.state === 'cancelled' || event.state === 'completed') return [];
  const rule = event.recurrence;
  const freq = frequencies.get(str(rule.frequency));
  if (freq === undefined) return [];
  const timed = str(event.startsAt);
  const zone = timed ? str(event.timeZone) || timed.match(/[+-]\d\d:\d\d$/)?.[0] || 'UTC' : 'UTC';
  const first = timed ? instant(timed) : midnight(str(event.startsOn));
  const origin = timed ? wallTime(first, zone) : new Date(str(event.startsOn) + 'T00:00:00Z');
  const duration = timed && event.endsAt ? Math.max(0, instant(str(event.endsAt)).getTime() - first.getTime()) : 0;
  // Date-only end fields include the last calendar day. Internally, use the
  // exclusive midnight after it so DST never shortens or extends that date.
  const span = !timed && event.endsOn ? Temporal.PlainDate.from(str(event.startsOn)).until(str(event.endsOn)).days : 0;
  const weekdays = Array.isArray(rule.weekdays) ? rule.weekdays.map(day => days.indexOf(day)).filter(i => i >= 0) : [];
  const schedule = new RRule({
    dtstart: origin,
    freq,
    interval:
      typeof rule.interval === 'number' && Number.isInteger(rule.interval) && rule.interval >= 1 ? rule.interval : 1,
    ...(weekdays.length ? { byweekday: weekdays } : {}),
    ...(typeof rule.count === 'number' ? { count: rule.count } : {}),
    ...(rule.until ? { until: new Date(str(rule.until) + 'T23:59:59.999Z') } : {}),
  });
  const key = (d: Date) => (timed ? inZone(d, zone).toISOString() : d.toISOString().slice(0, 10));
  const changes = new Map<string, Fields>();
  for (const edit of exceptions) {
    const id = timed ? str(edit.originalStart) : str(edit.originalDate);
    if (id) changes.set(timed ? instant(id).toISOString() : id, edit);
  }
  const results: Occurrence[] = [];
  function add(d: Date, edit?: Fields) {
    if (edit?.cancelled) return;
    const allDay = !!edit?.newStartsOn || (!timed && !edit?.newStartsAt);
    const date = str(edit?.newStartsOn) || d.toISOString().slice(0, 10);
    const start = edit?.newStartsAt ? instant(str(edit.newStartsAt)) : allDay ? midnight(date) : inZone(d, zone);
    const end = edit?.newEndsAt
      ? instant(str(edit.newEndsAt))
      : edit?.newEndsOn
        ? midnight(Temporal.PlainDate.from(str(edit.newEndsOn)).add({ days: 1 }).toString())
        : allDay
          ? midnight(
              Temporal.PlainDate.from(date)
                .add({ days: Math.max(0, span) + 1 })
                .toString(),
            )
          : duration
            ? new Date(start.getTime() + duration)
            : undefined;
    if (start >= until || (end ? end <= from : start < from)) return;
    results.push({ start, end, allDay, location: str(edit?.location) || str(event.location) || undefined });
  }
  // Pad for date-only local offsets and events that began before this window.
  const lower = new Date(from.getTime() - duration - (Math.max(0, span) + 2) * 86400000);
  const upper = new Date(until.getTime() + 2 * 86400000);
  for (const d of schedule.between(lower, upper, true)) {
    const id = key(d);
    add(d, changes.get(id));
    changes.delete(id);
  }
  // A rescheduled occurrence can move into view from outside the original range.
  for (const [id, edit] of changes) {
    if (!edit.newStartsOn && !edit.newStartsAt) continue;
    const original = timed ? wallTime(instant(id), zone) : new Date(id + 'T00:00:00Z');
    if (schedule.between(original, original, true).length) add(original, edit);
  }
  return results.sort((a, b) => a.start.getTime() - b.start.getTime());
}
