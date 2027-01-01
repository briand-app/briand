import {
  cadenceIntervalMs,
  computeNextRoutineRunMs,
  normalizeTimeZone,
  type RoutineCadence,
} from '@briand/shared/routines';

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

/**
 * Computes the first normal cadence occurrence `>= targetMs` (and strictly after `nowMs`),
 * preserving cadence, IANA time zone, and weekly/interval anchor.
 */
export function computeFirstRoutineRunAtOrAfterMs(input: {
  cadence: RoutineCadence;
  hourLocal?: number;
  timeZone?: string;
  targetMs: number;
  nowMs: number;
  anchorMs?: number;
}): number {
  const floorMs = Math.max(input.targetMs, input.nowMs + 1_000);
  if (input.cadence === 'hourly' || input.cadence === 'every_6h') {
    const stepMs = cadenceIntervalMs(input.cadence);
    if (input.anchorMs && Number.isFinite(input.anchorMs)) {
      const steps = Math.max(0, Math.ceil((floorMs - input.anchorMs) / stepMs));
      const candidate = input.anchorMs + steps * stepMs;
      if (candidate >= floorMs) return candidate;
    }
    return floorMs;
  }
  // Subtract 31s so `computeNextRoutineRunMs`'s 30s lead guard admits an exact match at `floorMs`.
  let candidate = computeAnchoredRoutineRunMs({
    cadence: input.cadence,
    hourLocal: input.hourLocal,
    timeZone: input.timeZone,
    nowMs: floorMs - 31_000,
    anchorMs: input.anchorMs,
  });
  if (candidate < floorMs) {
    candidate = computeAnchoredRoutineRunMs({
      cadence: input.cadence,
      hourLocal: input.hourLocal,
      timeZone: input.timeZone,
      nowMs: candidate,
      anchorMs: input.anchorMs,
    });
  }
  return candidate;
}
