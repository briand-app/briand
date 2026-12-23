import { computeNextRoutineRunMs, normalizeTimeZone, type RoutineCadence } from '@briand/shared/routines';

/**
 * Computes the next strictly-future epoch ms for a routine schedule while preserving the
 * original local weekday anchor on `weekly` schedules across late runs, edits, and DST changes.
 */
export function computeAnchoredRoutineRunMs(input: {
  cadence: RoutineCadence;
  hourLocal?: number;
  timeZone?: string;
  nowMs: number;
  anchorMs?: number;
}): number {
  if (input.cadence !== 'weekly' || !input.anchorMs || !Number.isFinite(input.anchorMs)) {
    return computeNextRoutineRunMs(input);
  }
  const timeZone = normalizeTimeZone(input.timeZone);
  const weekdayFmt = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' });
  const anchorDay = weekdayFmt.format(new Date(input.anchorMs));
  let cursor = input.nowMs;
  for (let i = 0; i < 7; i++) {
    cursor = computeNextRoutineRunMs({ cadence: 'daily', hourLocal: input.hourLocal, timeZone, nowMs: cursor });
    if (weekdayFmt.format(new Date(cursor)) === anchorDay) return cursor;
  }
  return computeNextRoutineRunMs(input);
}
