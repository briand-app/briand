import { BACKGROUND_JOB_KINDS, type BackgroundJobKind, type BackgroundSchedule } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { computeNextRoutineRunMs, normalizeTimeZone, type RoutineCadence } from '@briand/shared/routines';
import { getRoutine } from './routines-briefings.js';
import { BackgroundJobError, boundedText, iso, type JobLedgerContext, type JobRow } from './types.js';

const WEEKDAY_NAMES: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localWeekdayOf(ms: number, timeZone: string): number {
  const short = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms));
  return WEEKDAY_NAMES[short] ?? 0;
}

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
  const anchorWeekday = localWeekdayOf(input.anchorMs, timeZone);
  let cursor = computeNextRoutineRunMs({
    cadence: 'daily',
    hourLocal: input.hourLocal,
    timeZone,
    nowMs: input.nowMs,
  });
  for (let i = 0; i < 7; i++) {
    if (localWeekdayOf(cursor, timeZone) === anchorWeekday) return cursor;
    cursor = computeNextRoutineRunMs({
      cadence: 'daily',
      hourLocal: input.hourLocal,
      timeZone,
      nowMs: cursor,
    });
  }
  return computeNextRoutineRunMs(input);
}

export function recordOwnerActivity(ctx: JobLedgerContext, owner: string, at = ctx.now()): void {
  const clean = boundedText(owner, 'owner', 2048);
  ctx.db
    .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
      ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
    .run(clean, at);
}

export function recordDreamCompleted(ctx: JobLedgerContext, owner: string, at = ctx.now()): void {
  const clean = boundedText(owner, 'owner', 2048);
  ctx.db
    .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,?)
      ON CONFLICT(owner_did) DO UPDATE SET last_dream_at=MAX(background_owner_activity.last_dream_at,excluded.last_dream_at)`)
    .run(clean, at, at);
}

export function getOwnerActivity(
  ctx: JobLedgerContext,
  owner: string,
): { lastActivityAt: number; lastDreamAt: number } {
  const row = ctx.db
    .prepare('SELECT last_activity_at,last_dream_at FROM background_owner_activity WHERE owner_did=?')
    .get(owner) as { last_activity_at?: number; last_dream_at?: number } | undefined;
  return { lastActivityAt: Number(row?.last_activity_at ?? 0), lastDreamAt: Number(row?.last_dream_at ?? 0) };
}

export function listSchedules(ctx: JobLedgerContext, owner: string): BackgroundSchedule[] {
  const rows = ctx.db
    .prepare('SELECT * FROM background_schedules WHERE owner_did=? ORDER BY created_at,id')
    .all(owner) as JobRow[];
  return rows.map(row => ({
    id: row.id,
    kind: row.kind,
    title: ctx.unseal(owner, row.id, 'schedule', row.payload).title,
    intervalMs: row.interval_ms,
    enabled: Boolean(row.enabled),
    nextRunAt: iso(row.next_run_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }));
}

export function upsertSchedule(
  ctx: JobLedgerContext,
  input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
    nextRunAt?: number;
  },
): BackgroundSchedule {
  boundedText(input.ownerDid, 'owner', 2048);
  boundedText(input.id, 'schedule ID', 160);
  boundedText(input.title, 'schedule title', 160);
  if (
    !input.ownerDid.startsWith('did:') ||
    !BACKGROUND_JOB_KINDS.includes(input.kind) ||
    !Number.isSafeInteger(input.intervalMs) ||
    input.intervalMs < 60_000 ||
    input.intervalMs > 31 * 86400_000
  )
    throw new BackgroundJobError('Invalid refresh schedule.', 'INVALID_SCHEDULE');
  return ctx.transaction(() => {
    const existing = ctx.db.prepare('SELECT * FROM background_schedules WHERE id=?').get(input.id) as
      | JobRow
      | undefined;
    if (existing && existing.owner_did !== input.ownerDid)
      throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
    const now = ctx.now();
    const nextRunAt =
      typeof input.nextRunAt === 'number' && Number.isFinite(input.nextRunAt) && input.nextRunAt > 0
        ? Math.floor(input.nextRunAt)
        : now + input.intervalMs;
    ctx.db
      .prepare(`INSERT INTO background_schedules(id,owner_did,kind,payload,interval_ms,enabled,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,interval_ms=excluded.interval_ms,enabled=excluded.enabled,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`)
      .run(
        input.id,
        input.ownerDid,
        input.kind,
        ctx.seal(input.ownerDid, input.id, 'schedule', { title: input.title, input: input.input }),
        input.intervalMs,
        input.enabled ? 1 : 0,
        nextRunAt,
        existing?.created_at ?? now,
        now,
      );
    return listSchedules(ctx, input.ownerDid).find(schedule => schedule.id === input.id)!;
  });
}

export function ensureSchedule(
  ctx: JobLedgerContext,
  input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
  },
): BackgroundSchedule {
  const existing = ctx.db.prepare('SELECT owner_did FROM background_schedules WHERE id=?').get(input.id) as
    | { owner_did?: string }
    | undefined;
  if (existing) {
    if (existing.owner_did !== input.ownerDid)
      throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
    return listSchedules(ctx, input.ownerDid).find(schedule => schedule.id === input.id)!;
  }
  return upsertSchedule(ctx, input);
}

export function getScheduleInput(ctx: JobLedgerContext, owner: string, id: string): unknown {
  const row = ctx.db.prepare('SELECT * FROM background_schedules WHERE owner_did=? AND id=?').get(owner, id) as
    | JobRow
    | undefined;
  if (!row) return undefined;
  return ctx.unseal(owner, row.id, 'schedule', row.payload).input;
}

export function deleteSchedule(ctx: JobLedgerContext, owner: string, id: string): void {
  ctx.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, id);
}

export function disableSchedules(ctx: JobLedgerContext, owner: string): void {
  ctx.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE owner_did=?').run(ctx.now(), owner);
}

export function enqueueDueSchedules(ctx: JobLedgerContext): number {
  return ctx.transaction(() => {
    const now = ctx.now();
    const due = ctx.db
      .prepare('SELECT * FROM background_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 25')
      .all(now) as JobRow[];
    let enqueued = 0;
    for (const row of due) {
      try {
        const payload = ctx.unseal(row.owner_did, row.id, 'schedule', row.payload);
        ctx.insert({
          ownerDid: row.owner_did,
          kind: row.kind,
          title: payload.title,
          input: payload.input,
          idempotencyKey: `schedule:${row.id}:${row.next_run_at}`,
        });
        // Coalesce missed refreshes into one occurrence, preserving the cadence and weekly/local anchor.
        let next = row.next_run_at + (Math.floor((now - row.next_run_at) / row.interval_ms) + 1) * row.interval_ms;
        if (row.kind === 'routine.run' && isRecord(payload.input) && typeof payload.input.routineId === 'string') {
          const routine = getRoutine(ctx, row.owner_did, payload.input.routineId);
          if (
            routine &&
            (routine.cadence === 'daily' || routine.cadence === 'weekdays' || routine.cadence === 'weekly')
          ) {
            next = computeAnchoredRoutineRunMs({
              cadence: routine.cadence,
              hourLocal: routine.hourLocal,
              timeZone: routine.timeZone,
              nowMs: now,
              anchorMs: row.next_run_at,
            });
          }
        }
        ctx.db.prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?').run(next, now, row.id);
        enqueued++;
      } catch (error) {
        if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
          ctx.db
            .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
            .run(now + 5_000, now, row.id);
          continue;
        }
        // Isolate poison/corrupt schedule rows so other owners' schedules still fire.
        ctx.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE id=?').run(now, row.id);
        console.warn(
          JSON.stringify({
            event: 'job_schedule_disabled',
            id: row.id,
            code: error instanceof BackgroundJobError ? error.code : 'CORRUPT_SCHEDULE_ROW',
          }),
        );
      }
    }
    return enqueued;
  });
}
