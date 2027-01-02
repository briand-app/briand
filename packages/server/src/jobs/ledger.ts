import { createHmac } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { BACKGROUND_JOB_KINDS, type BackgroundJobKind, type BackgroundSchedule } from '@briand/shared/background-jobs';
import type { MemoryDreamManualRun } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  MAX_BRIEFINGS_PER_OWNER,
  MAX_PUSH_SUBSCRIPTIONS_PER_OWNER,
  type NotificationPreferences,
  type PushSubscriptionPublic,
  type RoutineBriefing,
  type RoutineDefinition,
} from '@briand/shared/routines';
import { BackgroundJobDecisions } from './decisions.js';
import { computeAnchoredRoutineRunMs } from './schedules.js';
import {
  BackgroundJobError,
  boundedText,
  iso,
  MANUAL_DREAM_MAX_RUNS_PER_24H,
  MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
  normalizeRecentManualDreamRuns,
  type DreamRunMeta,
  type JobRow,
  type StoredPushSubscription,
} from './types.js';

interface ScheduleInput {
  ownerDid: string;
  id: string;
  kind: BackgroundJobKind;
  title: string;
  input: unknown;
  intervalMs: number;
  enabled: boolean;
  nextRunAt?: number;
}

const NOTIFICATION_PREF_KEYS = Object.keys(DEFAULT_NOTIFICATION_PREFERENCES) as Array<keyof NotificationPreferences>;

const toPublicPushSub = (sub: StoredPushSubscription): PushSubscriptionPublic => ({
  id: sub.id,
  label: sub.label,
  endpointHost: sub.endpointHost,
  createdAt: sub.createdAt,
  ...(sub.lastDeliveredAt ? { lastDeliveredAt: sub.lastDeliveredAt } : {}),
  ...(sub.lastError ? { lastError: sub.lastError } : {}),
});

/** Single-authority durable job ledger: inherits queue & decision operations and adds
 * schedules, owner activity / dream state, routines, briefings, push subscriptions, and
 * notification preferences in the same encrypted-at-rest SQLite store. */
export class BackgroundJobLedger extends BackgroundJobDecisions {
  private unsealRows<T>(owner: string, field: string, sql: string, ...params: SQLInputValue[]): T[] {
    return (this.db.prepare(sql).all(...params) as JobRow[]).map(r => this.unseal(owner, r.id, field, r.payload) as T);
  }

  private unsealOne<T>(owner: string, field: string, table: string, id: string): T | undefined {
    const row = this.db.prepare(`SELECT id, payload FROM ${table} WHERE owner_did=? AND id=?`).get(owner, id) as
      | JobRow
      | undefined;
    return row ? (this.unseal(owner, row.id, field, row.payload) as T) : undefined;
  }

  private deleteOwnedRow(table: string, owner: string, id: string): boolean {
    return Number(this.db.prepare(`DELETE FROM ${table} WHERE owner_did=? AND id=?`).run(owner, id).changes ?? 0) > 0;
  }

  private checkRowOwner(
    table: string,
    id: string,
    owner: string,
    label: string,
    code: string,
  ): { created_at: number } | undefined {
    const existing = this.db.prepare(`SELECT owner_did, created_at FROM ${table} WHERE id=?`).get(id) as
      | { owner_did: string; created_at: number }
      | undefined;
    if (existing && existing.owner_did !== owner) throw new BackgroundJobError(`${label} not found.`, code, 404);
    return existing;
  }

  private normalizePrefs(
    raw: Partial<NotificationPreferences> | undefined,
    fallback: NotificationPreferences,
  ): NotificationPreferences {
    const out = { ...fallback };
    for (const key of NOTIFICATION_PREF_KEYS) {
      if (typeof raw?.[key] === 'boolean') out[key] = raw[key];
    }
    return out;
  }

  recordOwnerActivity(owner: string, at = this.now()): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
        ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
      .run(clean, at);
    this.emitStateChange(clean, 'dream', { activityOnly: true });
  }

  recordDreamCompleted(owner: string, at = this.now(), dreamMeta?: DreamRunMeta): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.tx(() => {
      const existingMeta = this.getOwnerActivity(clean).dreamMeta;
      const pruneNow = Math.max(at, this.now());
      const recentManualRuns = normalizeRecentManualDreamRuns(
        dreamMeta?.recentManualRuns !== undefined ? dreamMeta.recentManualRuns : existingMeta?.recentManualRuns,
        pruneNow,
      );
      let nextMeta: DreamRunMeta | undefined;
      if (dreamMeta) {
        nextMeta = { ...dreamMeta };
        if (recentManualRuns.length > 0) nextMeta.recentManualRuns = recentManualRuns;
        else delete nextMeta.recentManualRuns;
      } else if (existingMeta) {
        nextMeta = { ...existingMeta };
        if (recentManualRuns.length > 0) nextMeta.recentManualRuns = recentManualRuns;
        else delete nextMeta.recentManualRuns;
      }
      const sealed =
        nextMeta && Object.keys(nextMeta).length > 0 ? this.seal(clean, 'dream-state', 'dream-state', nextMeta) : null;
      this.db
        .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at,dream_state) VALUES(?,?,?,?)
          ON CONFLICT(owner_did) DO UPDATE SET
            last_dream_at=MAX(background_owner_activity.last_dream_at,excluded.last_dream_at),
            dream_state=COALESCE(excluded.dream_state,background_owner_activity.dream_state)`)
        .run(clean, at, at, sealed);
    });
    this.emitStateChange(clean, 'dream');
  }

  /** Restores exact persisted activity & dream timestamps without forcing `lastActivityAt >= lastDreamAt`. */
  restoreOwnerActivity(
    owner: string,
    state: { lastActivityAt: number; lastDreamAt: number; dreamMeta?: DreamRunMeta },
  ): void {
    const clean = boundedText(owner, 'owner', 2048);
    const lastActivityAt =
      typeof state.lastActivityAt === 'number' && Number.isFinite(state.lastActivityAt) && state.lastActivityAt > 0
        ? Math.floor(state.lastActivityAt)
        : 0;
    const lastDreamAt =
      typeof state.lastDreamAt === 'number' && Number.isFinite(state.lastDreamAt) && state.lastDreamAt > 0
        ? Math.floor(state.lastDreamAt)
        : 0;
    let normalizedMeta: DreamRunMeta | undefined;
    if (state.dreamMeta) {
      normalizedMeta = { ...state.dreamMeta };
      if (state.dreamMeta.recentManualRuns !== undefined) {
        const pruned = normalizeRecentManualDreamRuns(state.dreamMeta.recentManualRuns, this.now());
        if (pruned.length > 0) normalizedMeta.recentManualRuns = pruned;
        else delete normalizedMeta.recentManualRuns;
      }
      if (Object.keys(normalizedMeta).length === 0) normalizedMeta = undefined;
    }
    const sealed = normalizedMeta ? this.seal(clean, 'dream-state', 'dream-state', normalizedMeta) : null;
    this.db
      .prepare(
        `INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at,dream_state) VALUES(?,?,?,?)
         ON CONFLICT(owner_did) DO UPDATE SET
           last_activity_at=excluded.last_activity_at,
           last_dream_at=excluded.last_dream_at,
           dream_state=excluded.dream_state`,
      )
      .run(clean, lastActivityAt, lastDreamAt, sealed);
  }

  getOwnerActivity(owner: string): { lastActivityAt: number; lastDreamAt: number; dreamMeta?: DreamRunMeta } {
    const row = this.db
      .prepare('SELECT last_activity_at,last_dream_at,dream_state FROM background_owner_activity WHERE owner_did=?')
      .get(owner) as { last_activity_at?: number; last_dream_at?: number; dream_state?: string | null } | undefined;
    const dreamMeta = row?.dream_state
      ? (this.unseal(owner, 'dream-state', 'dream-state', row.dream_state) as DreamRunMeta)
      : undefined;
    return {
      lastActivityAt: Number(row?.last_activity_at ?? 0),
      lastDreamAt: Number(row?.last_dream_at ?? 0),
      ...(dreamMeta ? { dreamMeta } : {}),
    };
  }

  /**
   * Returns manual `memory.dream` admission entries for `owner` within the rolling `windowMs`
   * ending at `nowMs` from the synchronized `dream_state` record (survives `forget` and VM replacement).
   */
  getRecentManualDreamRuns(
    owner: string,
    windowMs = MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
    nowMs = this.now(),
    maxEntries = MANUAL_DREAM_MAX_RUNS_PER_24H,
  ): MemoryDreamManualRun[] {
    return normalizeRecentManualDreamRuns(
      this.getOwnerActivity(owner).dreamMeta?.recentManualRuns,
      nowMs,
      windowMs,
      maxEntries,
    );
  }

  /**
   * Records a manual `memory.dream` admission inside `background_owner_activity.dream_state`
   * (pruned to rolling `windowMs`, capped at `maxEntries`, idempotent per `requestId`) and emits
   * a `'dream'` state change so DWN sync persists it across worker replacements.
   */
  recordManualDreamRun(
    owner: string,
    requestId: string,
    at = this.now(),
    windowMs = MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
    maxEntries = MANUAL_DREAM_MAX_RUNS_PER_24H,
  ): MemoryDreamManualRun[] {
    const clean = boundedText(owner, 'owner', 2048);
    const cleanRequestId = boundedText(requestId, 'request ID', 160);
    let changed = false;
    const result = this.tx(() => {
      const existingMeta = this.getOwnerActivity(clean).dreamMeta;
      const existingPruned = normalizeRecentManualDreamRuns(existingMeta?.recentManualRuns, at, windowMs, maxEntries);
      if (existingPruned.some(entry => entry.requestId === cleanRequestId)) {
        return existingPruned;
      }
      const nextRuns = normalizeRecentManualDreamRuns(
        [...existingPruned, { requestId: cleanRequestId, admittedAt: iso(at) }],
        at,
        windowMs,
        maxEntries,
      );
      const nextMeta: DreamRunMeta = {
        ...(existingMeta ?? {}),
        recentManualRuns: nextRuns,
      };
      this.db
        .prepare(
          `INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at,dream_state) VALUES(?,0,0,?)
           ON CONFLICT(owner_did) DO UPDATE SET dream_state=excluded.dream_state`,
        )
        .run(clean, this.seal(clean, 'dream-state', 'dream-state', nextMeta));
      changed = true;
      return nextRuns;
    });
    if (changed) {
      this.emitStateChange(clean, 'dream');
    }
    return result;
  }

  listSchedules(owner: string): BackgroundSchedule[] {
    const rows = this.db
      .prepare('SELECT * FROM background_schedules WHERE owner_did=? ORDER BY created_at,id')
      .all(owner) as JobRow[];
    return rows.map(row => ({
      id: row.id,
      kind: row.kind,
      title: this.unseal(owner, row.id, 'schedule', row.payload).title,
      intervalMs: row.interval_ms,
      enabled: Boolean(row.enabled),
      nextRunAt: iso(row.next_run_at),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    }));
  }

  upsertSchedule(input: ScheduleInput): BackgroundSchedule {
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
    return this.tx(() => {
      const existing = this.checkRowOwner(
        'background_schedules',
        input.id,
        input.ownerDid,
        'Schedule',
        'SCHEDULE_NOT_FOUND',
      );
      const now = this.now();
      const nextRunAt =
        typeof input.nextRunAt === 'number' && Number.isFinite(input.nextRunAt) && input.nextRunAt > 0
          ? Math.floor(input.nextRunAt)
          : now + input.intervalMs;
      this.db
        .prepare(`INSERT INTO background_schedules(id,owner_did,kind,payload,interval_ms,enabled,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,interval_ms=excluded.interval_ms,enabled=excluded.enabled,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at`)
        .run(
          input.id,
          input.ownerDid,
          input.kind,
          this.seal(input.ownerDid, input.id, 'schedule', { title: input.title, input: input.input }),
          input.intervalMs,
          input.enabled ? 1 : 0,
          nextRunAt,
          existing?.created_at ?? now,
          now,
        );
      if (input.kind === 'routine.run') this.emitStateChange(input.ownerDid, 'routines');
      else if (input.kind === 'memory.dream') this.emitStateChange(input.ownerDid, 'dream');
      return this.listSchedules(input.ownerDid).find(s => s.id === input.id)!;
    });
  }

  ensureSchedule(input: Omit<ScheduleInput, 'nextRunAt'>): BackgroundSchedule {
    if (this.checkRowOwner('background_schedules', input.id, input.ownerDid, 'Schedule', 'SCHEDULE_NOT_FOUND')) {
      return this.listSchedules(input.ownerDid).find(s => s.id === input.id)!;
    }
    return this.upsertSchedule(input);
  }

  getScheduleInput(owner: string, id: string): unknown {
    return this.unsealOne<{ input?: unknown }>(owner, 'schedule', 'background_schedules', id)?.input;
  }

  deleteSchedule(owner: string, id: string): boolean {
    return this.tx(() => {
      const deleted = this.deleteOwnedRow('background_schedules', owner, id);
      if (deleted) this.emitStateChange(owner, 'routines');
      return deleted;
    });
  }

  disableSchedules(owner: string): void {
    this.tx(() => {
      const rows = this.db
        .prepare('SELECT DISTINCT kind FROM background_schedules WHERE owner_did=? AND enabled=1')
        .all(owner) as Array<{ kind: BackgroundJobKind }>;
      this.db
        .prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE owner_did=?')
        .run(this.now(), owner);
      if (rows.some(r => r.kind === 'routine.run')) this.emitStateChange(owner, 'routines');
      if (rows.some(r => r.kind === 'memory.dream')) this.emitStateChange(owner, 'dream');
    });
  }

  enqueueDueSchedules(): number {
    return this.tx(() => {
      const now = this.now();
      const due = this.db
        .prepare('SELECT * FROM background_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 25')
        .all(now) as JobRow[];
      let enqueued = 0;
      const emitScheduleDomain = (ownerDid: string, kind: BackgroundJobKind) => {
        if (kind === 'routine.run') this.emitStateChange(ownerDid, 'routines');
        else if (kind === 'memory.dream') this.emitStateChange(ownerDid, 'dream');
      };
      for (const row of due) {
        try {
          const payload = this.unseal(row.owner_did, row.id, 'schedule', row.payload);
          this.insertJob({
            ownerDid: row.owner_did,
            kind: row.kind,
            title: payload.title,
            input: payload.input,
            idempotencyKey: `schedule:${row.id}:${row.next_run_at}`,
          });
          // Coalesce missed refreshes into one occurrence, preserving the cadence and weekly/local anchor.
          let next = row.next_run_at + (Math.floor((now - row.next_run_at) / row.interval_ms) + 1) * row.interval_ms;
          if (row.kind === 'routine.run' && isRecord(payload.input) && typeof payload.input.routineId === 'string') {
            const routine = this.getRoutine(row.owner_did, payload.input.routineId);
            if (routine && routine.cadence !== 'hourly' && routine.cadence !== 'every_6h') {
              next = computeAnchoredRoutineRunMs({
                cadence: routine.cadence,
                hourLocal: routine.hourLocal,
                timeZone: routine.timeZone,
                nowMs: now,
                anchorMs: row.next_run_at,
              });
            }
          }
          this.db
            .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
            .run(next, now, row.id);
          emitScheduleDomain(row.owner_did, row.kind);
          enqueued++;
        } catch (error) {
          if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
            this.db
              .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
              .run(now + 5_000, now, row.id);
            emitScheduleDomain(row.owner_did, row.kind);
            continue;
          }
          this.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE id=?').run(now, row.id);
          emitScheduleDomain(row.owner_did, row.kind);
          const code = error instanceof BackgroundJobError ? error.code : 'CORRUPT_SCHEDULE_ROW';
          console.warn(JSON.stringify({ event: 'job_schedule_disabled', id: row.id, code }));
        }
      }
      return enqueued;
    });
  }

  listRoutines(owner: string): RoutineDefinition[] {
    return this.unsealRows(
      owner,
      'routine',
      'SELECT * FROM background_routines WHERE owner_did=? ORDER BY created_at, id',
      owner,
    );
  }

  getRoutine(owner: string, id: string): RoutineDefinition | undefined {
    return this.unsealOne(owner, 'routine', 'background_routines', id);
  }

  upsertRoutine(owner: string, routine: RoutineDefinition): RoutineDefinition {
    boundedText(owner, 'owner', 2048);
    boundedText(routine.id, 'routine ID', 160);
    return this.tx(() => {
      const existing = this.checkRowOwner('background_routines', routine.id, owner, 'Routine', 'ROUTINE_NOT_FOUND');
      const now = this.now();
      const createdMs = existing?.created_at ?? (Date.parse(routine.createdAt) || now);
      const stored: RoutineDefinition = { ...routine, createdAt: iso(createdMs), updatedAt: iso(now) };
      this.db
        .prepare(
          `INSERT INTO background_routines(id, owner_did, enabled, payload, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(
          routine.id,
          owner,
          stored.enabled ? 1 : 0,
          this.seal(owner, routine.id, 'routine', stored),
          createdMs,
          now,
        );
      this.emitStateChange(owner, 'routines');
      return stored;
    });
  }

  deleteRoutine(owner: string, id: string, scheduleId?: string): boolean {
    return this.tx(() => {
      const deleted = this.deleteOwnedRow('background_routines', owner, id);
      if (scheduleId) this.deleteOwnedRow('background_schedules', owner, scheduleId);
      if (deleted) this.emitStateChange(owner, 'routines');
      return deleted;
    });
  }

  listBriefings(owner: string, limit = MAX_BRIEFINGS_PER_OWNER): RoutineBriefing[] {
    const capped = Math.max(1, Math.min(MAX_BRIEFINGS_PER_OWNER, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(owner, capped) as JobRow[];
    return rows.map(row => {
      const data = this.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
      return row.read_at ? { ...data, readAt: iso(Number(row.read_at)) } : data;
    });
  }

  saveBriefing(owner: string, briefing: RoutineBriefing): RoutineBriefing {
    boundedText(owner, 'owner', 2048);
    boundedText(briefing.id, 'briefing ID', 160);
    return this.tx(() => {
      const createdMs = Date.parse(briefing.createdAt) || this.now();
      const stored: RoutineBriefing = { ...briefing, createdAt: iso(createdMs) };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO background_routine_briefings(id, owner_did, routine_id, payload, read_at, created_at)
           VALUES(?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stored.id,
          owner,
          stored.routineId,
          this.seal(owner, stored.id, 'briefing', stored),
          stored.readAt ? Date.parse(stored.readAt) || null : null,
          createdMs,
        );
      this.db
        .prepare(
          `DELETE FROM background_routine_briefings WHERE owner_did=? AND id IN (
             SELECT id FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?
           )`,
        )
        .run(owner, owner, MAX_BRIEFINGS_PER_OWNER);
      this.emitStateChange(owner, 'briefings');
      return stored;
    });
  }

  markBriefingRead(owner: string, id: string): RoutineBriefing | undefined {
    return this.tx(() => {
      const row = this.db
        .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? AND id=?')
        .get(owner, id) as JobRow | undefined;
      if (!row) return undefined;
      const now = row.read_at ? Number(row.read_at) : this.now();
      if (!row.read_at) {
        this.db
          .prepare('UPDATE background_routine_briefings SET read_at=? WHERE owner_did=? AND id=?')
          .run(now, owner, id);
        this.emitStateChange(owner, 'briefings');
      }
      const data = this.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
      return { ...data, readAt: iso(now) };
    });
  }

  deleteBriefing(owner: string, id: string): boolean {
    return this.tx(() => {
      const deleted = this.deleteOwnedRow('background_routine_briefings', owner, id);
      if (deleted) this.emitStateChange(owner, 'briefings');
      return deleted;
    });
  }

  listPushSubscriptions(owner: string): StoredPushSubscription[] {
    return this.unsealRows(
      owner,
      'push-sub',
      'SELECT * FROM background_push_subscriptions WHERE owner_did=? ORDER BY created_at DESC, id DESC',
      owner,
    );
  }

  listPublicPushSubscriptions(owner: string): PushSubscriptionPublic[] {
    return this.listPushSubscriptions(owner).map(toPublicPushSub);
  }

  upsertPushSubscription(
    owner: string,
    sub: {
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
      label: string;
      endpointHost: string;
      createdAt?: string;
      lastDeliveredAt?: string;
      lastError?: string;
    },
  ): PushSubscriptionPublic {
    boundedText(owner, 'owner', 2048);
    boundedText(sub.endpoint, 'push endpoint', 2048);
    const endpointHash = createHmac('sha256', this.key).update(`push\0${owner}\0${sub.endpoint}`).digest('hex');
    return this.tx(() => {
      const existing = this.db
        .prepare('SELECT id, created_at FROM background_push_subscriptions WHERE owner_did=? AND endpoint_hash=?')
        .get(owner, endpointHash) as { id: string; created_at: number } | undefined;
      const now = this.now();
      const id = existing?.id ?? sub.id;
      const parsedCreated = sub.createdAt ? Date.parse(sub.createdAt) : Number.NaN;
      const createdMs =
        existing?.created_at ?? (Number.isFinite(parsedCreated) && parsedCreated > 0 ? parsedCreated : now);
      if (!existing) {
        const countRow = this.db
          .prepare('SELECT COUNT(*) AS count FROM background_push_subscriptions WHERE owner_did=?')
          .get(owner) as { count: number };
        if (Number(countRow.count) >= MAX_PUSH_SUBSCRIPTIONS_PER_OWNER) {
          throw new BackgroundJobError(
            `You can register up to ${MAX_PUSH_SUBSCRIPTIONS_PER_OWNER} notification devices. Remove an old device first.`,
            'PUSH_SUBSCRIPTION_LIMIT',
            409,
          );
        }
      }
      const stored: StoredPushSubscription = {
        id,
        endpoint: sub.endpoint,
        p256dh: sub.p256dh,
        auth: sub.auth,
        label: sub.label.slice(0, 80) || 'Browser device',
        endpointHost: sub.endpointHost.slice(0, 120),
        createdAt: sub.createdAt && Number.isFinite(parsedCreated) ? sub.createdAt : iso(createdMs),
        ...(typeof sub.lastDeliveredAt === 'string' && sub.lastDeliveredAt
          ? { lastDeliveredAt: sub.lastDeliveredAt }
          : {}),
        ...(typeof sub.lastError === 'string' && sub.lastError ? { lastError: sub.lastError.slice(0, 160) } : {}),
      };
      this.db
        .prepare(
          `INSERT INTO background_push_subscriptions(id, owner_did, endpoint_hash, payload, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_did, endpoint_hash) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(id, owner, endpointHash, this.seal(owner, id, 'push-sub', stored), createdMs, now);
      this.emitStateChange(owner, 'notification-prefs');
      return toPublicPushSub(stored);
    });
  }

  updatePushSubscriptionDelivery(
    owner: string,
    id: string,
    update: { lastDeliveredAt?: string; lastError?: string | null },
  ): void {
    this.tx(() => {
      const current = this.unsealOne<StoredPushSubscription>(owner, 'push-sub', 'background_push_subscriptions', id);
      if (!current) return;
      const next = { ...current, ...(update.lastDeliveredAt ? { lastDeliveredAt: update.lastDeliveredAt } : {}) };
      if (update.lastError === null) delete next.lastError;
      else if (typeof update.lastError === 'string') next.lastError = update.lastError.slice(0, 160);
      this.db
        .prepare('UPDATE background_push_subscriptions SET payload=?, updated_at=? WHERE owner_did=? AND id=?')
        .run(this.seal(owner, id, 'push-sub', next), this.now(), owner, id);
      this.emitStateChange(owner, 'notification-prefs');
    });
  }

  deletePushSubscription(owner: string, id: string): boolean {
    const deleted = this.deleteOwnedRow('background_push_subscriptions', owner, id);
    if (deleted) this.emitStateChange(owner, 'notification-prefs');
    return deleted;
  }

  getNotificationPreferences(owner: string): NotificationPreferences {
    const row = this.db.prepare('SELECT payload FROM background_notification_prefs WHERE owner_did=?').get(owner) as
      | { payload: string }
      | undefined;
    return this.normalizePrefs(
      row
        ? (this.unseal(owner, 'notification-prefs', 'prefs', row.payload) as Partial<NotificationPreferences>)
        : undefined,
      DEFAULT_NOTIFICATION_PREFERENCES,
    );
  }

  setNotificationPreferences(owner: string, patch: Partial<NotificationPreferences>): NotificationPreferences {
    boundedText(owner, 'owner', 2048);
    return this.tx(() => {
      const next = this.normalizePrefs(patch, this.getNotificationPreferences(owner));
      this.db
        .prepare(
          `INSERT INTO background_notification_prefs(owner_did, payload, updated_at) VALUES(?, ?, ?)
           ON CONFLICT(owner_did) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(owner, this.seal(owner, 'notification-prefs', 'prefs', next), this.now());
      this.emitStateChange(owner, 'notification-prefs');
      return next;
    });
  }
}
