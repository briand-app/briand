import { MAX_BRIEFINGS_PER_OWNER, type RoutineBriefing, type RoutineDefinition } from '@briand/shared/routines';
import { BackgroundJobError, boundedText, iso, type JobLedgerContext, type JobRow } from './types.js';

export function listRoutines(ctx: JobLedgerContext, owner: string): RoutineDefinition[] {
  const rows = ctx.db
    .prepare('SELECT * FROM background_routines WHERE owner_did=? ORDER BY created_at, id')
    .all(owner) as JobRow[];
  return rows.map(row => ctx.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition);
}

export function getRoutine(ctx: JobLedgerContext, owner: string, id: string): RoutineDefinition | undefined {
  const row = ctx.db.prepare('SELECT * FROM background_routines WHERE owner_did=? AND id=?').get(owner, id) as
    | JobRow
    | undefined;
  return row ? (ctx.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition) : undefined;
}

export function upsertRoutine(ctx: JobLedgerContext, owner: string, routine: RoutineDefinition): RoutineDefinition {
  boundedText(owner, 'owner', 2048);
  boundedText(routine.id, 'routine ID', 160);
  return ctx.transaction(() => {
    const existing = ctx.db
      .prepare('SELECT owner_did, created_at FROM background_routines WHERE id=?')
      .get(routine.id) as { owner_did?: string; created_at?: number } | undefined;
    if (existing && existing.owner_did !== owner) {
      throw new BackgroundJobError('Routine not found.', 'ROUTINE_NOT_FOUND', 404);
    }
    const now = ctx.now();
    const createdMs = existing?.created_at ?? (Date.parse(routine.createdAt) || now);
    const stored: RoutineDefinition = { ...routine, createdAt: iso(createdMs), updatedAt: iso(now) };
    ctx.db
      .prepare(
        `INSERT INTO background_routines(id, owner_did, enabled, payload, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(routine.id, owner, stored.enabled ? 1 : 0, ctx.seal(owner, routine.id, 'routine', stored), createdMs, now);
    return stored;
  });
}

export function deleteRoutine(ctx: JobLedgerContext, owner: string, id: string, scheduleId?: string): boolean {
  return ctx.transaction(() => {
    const res = ctx.db.prepare('DELETE FROM background_routines WHERE owner_did=? AND id=?').run(owner, id);
    if (scheduleId) {
      ctx.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, scheduleId);
    }
    return Number(res.changes ?? 0) > 0;
  });
}

export function listBriefings(
  ctx: JobLedgerContext,
  owner: string,
  limit = MAX_BRIEFINGS_PER_OWNER,
): RoutineBriefing[] {
  const capped = Math.max(1, Math.min(MAX_BRIEFINGS_PER_OWNER, Math.floor(limit)));
  const rows = ctx.db
    .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(owner, capped) as JobRow[];
  return rows.map(row => {
    const data = ctx.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
    return row.read_at ? { ...data, readAt: iso(Number(row.read_at)) } : data;
  });
}

export function saveBriefing(ctx: JobLedgerContext, owner: string, briefing: RoutineBriefing): RoutineBriefing {
  boundedText(owner, 'owner', 2048);
  boundedText(briefing.id, 'briefing ID', 160);
  return ctx.transaction(() => {
    const createdMs = Date.parse(briefing.createdAt) || ctx.now();
    const stored: RoutineBriefing = { ...briefing, createdAt: iso(createdMs) };
    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO background_routine_briefings(id, owner_did, routine_id, payload, read_at, created_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(
        stored.id,
        owner,
        stored.routineId,
        ctx.seal(owner, stored.id, 'briefing', stored),
        stored.readAt ? Date.parse(stored.readAt) || null : null,
        createdMs,
      );
    const stale = ctx.db
      .prepare(
        `SELECT id FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?`,
      )
      .all(owner, MAX_BRIEFINGS_PER_OWNER) as Array<{ id: string }>;
    for (const row of stale) {
      ctx.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, row.id);
    }
    return stored;
  });
}

export function markBriefingRead(ctx: JobLedgerContext, owner: string, id: string): RoutineBriefing | undefined {
  return ctx.transaction(() => {
    const row = ctx.db
      .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? AND id=?')
      .get(owner, id) as JobRow | undefined;
    if (!row) return undefined;
    const now = row.read_at ? Number(row.read_at) : ctx.now();
    if (!row.read_at) {
      ctx.db
        .prepare('UPDATE background_routine_briefings SET read_at=? WHERE owner_did=? AND id=?')
        .run(now, owner, id);
    }
    const data = ctx.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
    return { ...data, readAt: iso(now) };
  });
}

export function deleteBriefing(ctx: JobLedgerContext, owner: string, id: string): boolean {
  const res = ctx.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, id);
  return Number(res.changes ?? 0) > 0;
}
