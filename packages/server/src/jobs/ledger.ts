import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  BACKGROUND_JOB_KINDS,
  type BackgroundJob,
  type BackgroundJobEvent,
  type BackgroundJobKind,
  type BackgroundSchedule,
  type JobSteeringNote,
  type TurnPlanStep,
} from '@briand/shared/background-jobs';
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
import { OwnerChangeListeners } from '../change-feed.js';
import { deriveHkdfKey, packKeyedEnvelope, unpackKeyedEnvelope } from '../crypto-seal.js';
import { openSecureSqliteDatabase } from '../sqlite.js';
import * as decisions from './decisions.js';
import { projectPublicJob } from './projection.js';
import * as queue from './queue.js';
import { computeAnchoredRoutineRunMs } from './schedules.js';
import { initJobsSchema } from './schema.js';
import {
  BackgroundJobError,
  boundedJson,
  boundedText,
  computeReferenceDigest,
  iso,
  MAX_CHECKPOINT_BYTES,
  MAX_INPUT_BYTES,
  type EnqueueJob,
  type JobLease,
  type JobRow,
  type StoredPushSubscription,
} from './types.js';

/** Single-authority durable queue. Payloads, checkpoints, results and titles are
 * encrypted at rest. Only routing/status metadata is plaintext. Never persist
 * wallet keys here; inputs reference records or contain bounded source material.
 * Claims and schedule occurrences use BEGIN IMMEDIATE across DB connections. */
export class BackgroundJobLedger {
  /** Told which owner's jobs changed after every recorded job event. */
  readonly changes = new OwnerChangeListeners();
  /** @internal */ readonly db: DatabaseSync;
  /** @internal */ readonly key: Buffer;
  /** @internal */ readonly now: () => number;
  private pendingChanges?: Array<[owner: string, id?: string]>;
  private closed = false;

  constructor(options: { path: string; secret: string | Uint8Array; now?: () => number }) {
    const secret = Buffer.from(options.secret);
    if (secret.byteLength < 32) throw new Error('Background job encryption requires a secret of at least 32 bytes.');
    this.key = deriveHkdfKey(secret, 'enbox-background-jobs-v1', 'payload encryption', 32);
    this.now = options.now ?? Date.now;
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'NORMAL' });
    initJobsSchema(this.db);
  }

  /** @internal */
  emitChange(owner: string, id?: string): void {
    if (this.pendingChanges) {
      this.pendingChanges.push([owner, id]);
    } else {
      this.changes.emit(owner, id);
    }
  }

  /** @internal */
  seal(owner: string, id: string, field: string, value: unknown): string {
    const maxBytes = field === 'checkpoint' ? MAX_CHECKPOINT_BYTES : MAX_INPUT_BYTES;
    const plain = Buffer.from(boundedJson(value, maxBytes), 'utf8');
    return packKeyedEnvelope(this.key, plain, `${owner}\0${id}\0${field}`).toString('base64');
  }

  /** @internal */
  unseal(owner: string, id: string, field: string, value: string | null): any {
    if (value === null) return undefined;
    const bytes = Buffer.from(value, 'base64');
    return JSON.parse(unpackKeyedEnvelope(this.key, bytes, `${owner}\0${id}\0${field}`).toString('utf8'));
  }

  /** @internal */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    const buffered: Array<[owner: string, id?: string]> = [];
    this.pendingChanges = buffered;
    let value: T;
    try {
      value = fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.pendingChanges = undefined;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure if transaction already aborted */
      }
      throw error;
    }
    this.pendingChanges = undefined;
    for (const [owner, id] of buffered) {
      this.changes.emit(owner, id);
    }
    return value;
  }

  /** @internal */
  event(row: Pick<JobRow, 'id' | 'owner_did' | 'status' | 'stage'>): void {
    this.db
      .prepare('INSERT INTO background_job_events(job_id,owner_did,status,stage,created_at) VALUES(?,?,?,?,?)')
      .run(row.id, row.owner_did, row.status, row.stage, this.now());
    this.emitChange(row.owner_did, row.id);
    const parent = (
      this.db
        .prepare('SELECT parent_job_id FROM background_jobs WHERE owner_did=? AND id=?')
        .get(row.owner_did, row.id) as { parent_job_id?: string | null } | undefined
    )?.parent_job_id;
    if (parent) this.emitChange(row.owner_did, parent);
  }

  /** @internal */
  row(owner: string, id: string): JobRow {
    const row = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=? AND id=?').get(owner, id) as
      | JobRow
      | undefined;
    if (!row) throw new BackgroundJobError('Job not found.', 'JOB_NOT_FOUND', 404);
    return row;
  }

  /** @internal */
  publicJob(row: JobRow): BackgroundJob {
    return projectPublicJob(this, row);
  }

  /** @internal */
  insert(input: EnqueueJob): JobRow {
    return queue.insertJob(this, input);
  }

  /** @internal */
  referenceDigest(owner: string, reference: string): string {
    return computeReferenceDigest(this.key, owner, reference);
  }

  enqueue(input: EnqueueJob): BackgroundJob {
    return this.transaction(() => projectPublicJob(this, queue.insertJob(this, input)));
  }

  get(owner: string, id: string): BackgroundJob {
    return projectPublicJob(this, this.row(owner, id));
  }

  findByIdempotencyKey(owner: string, idempotencyKey: string): BackgroundJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, idempotencyKey) as JobRow | undefined;
    return row ? projectPublicJob(this, row) : undefined;
  }

  /** The input a job was submitted with, so a requester can be shown what it asked for. */
  input(owner: string, id: string): unknown {
    return this.unseal(owner, id, 'payload', this.row(owner, id).payload).input;
  }

  list(
    owner: string,
    options: { limit?: number; activeOnly?: boolean; kind?: BackgroundJobKind } = {},
  ): BackgroundJob[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows = this.db
      .prepare(
        `SELECT * FROM background_jobs WHERE owner_did=? ${options.kind ? 'AND kind=?' : ''} ${options.activeOnly ? "AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')" : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(owner, ...(options.kind ? [options.kind] : []), limit) as JobRow[];
    return rows.map(row => projectPublicJob(this, row));
  }

  /** The newest event for this owner, so clients can ask only for later changes. */
  latestEventSequence(owner: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM background_job_events WHERE owner_did=?')
      .get(owner) as { sequence: number };
    return Number(row.sequence);
  }

  events(owner: string, after = 0, jobId?: string): BackgroundJobEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new BackgroundJobError('Invalid event cursor.', 'INVALID_JOB');
    if (jobId) this.row(owner, jobId);
    const rows = jobId
      ? this.db
          .prepare(
            'SELECT * FROM background_job_events WHERE owner_did=? AND job_id=? AND sequence>? ORDER BY sequence LIMIT 200',
          )
          .all(owner, jobId, after)
      : this.db
          .prepare('SELECT * FROM background_job_events WHERE owner_did=? AND sequence>? ORDER BY sequence LIMIT 200')
          .all(owner, after);
    return (rows as JobRow[]).map(row => ({
      sequence: row.sequence,
      jobId: row.job_id,
      status: row.status,
      stage: row.stage,
      createdAt: iso(row.created_at),
    }));
  }

  claim(
    leaseMs: number,
    kinds: readonly BackgroundJobKind[] = BACKGROUND_JOB_KINDS,
    excludeIds: readonly string[] = [],
    conflictKinds: readonly BackgroundJobKind[] = kinds,
  ): JobLease | undefined {
    return queue.claimJob(this, leaseMs, kinds, excludeIds, conflictKinds);
  }

  assertLease(lease: JobLease): void {
    queue.assertJobLease(this, lease);
  }

  heartbeat(lease: JobLease, leaseMs: number): void {
    queue.heartbeatJob(this, lease, leaseMs);
  }

  checkpoint(lease: JobLease, stage: string, checkpoint: unknown): void {
    queue.checkpointJob(this, lease, stage, checkpoint);
  }

  complete(lease: JobLease, result: unknown, followups: Omit<EnqueueJob, 'ownerDid'>[] = []): void {
    queue.completeJob(this, lease, result, followups);
  }

  enqueuePendingFollowups(): number {
    return queue.enqueuePendingFollowups(this);
  }

  actorJobs(owner: string, actorId: string, lineageGeneration?: number): string[] {
    return queue.listActorJobs(this, owner, actorId, lineageGeneration);
  }

  isForgottenSource(owner: string, reference: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
        .get(owner, this.referenceDigest(owner, reference)),
    );
  }

  forgetSources(owner: string, references: readonly string[]): string[] {
    return queue.forgetOwnerSources(this, owner, references);
  }

  discardActorFollowups(owner: string, actorId: string): void {
    queue.discardActorFollowups(this, owner, actorId);
  }

  wait(
    lease: JobLease,
    status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
    reason: { code: string; message: string },
    result?: unknown,
  ): void {
    queue.waitJob(this, lease, status, reason, result);
  }

  requeueInterrupted(lease: JobLease): void {
    queue.requeueInterruptedJob(this, lease);
  }

  fail(
    lease: JobLease,
    error: { code: string; message: string },
    options: { retryable?: boolean; delayMs?: number } = {},
  ): void {
    queue.failJob(this, lease, error, options);
  }

  retryFailed(
    owner: string,
    id: string,
    options: { expectedAttempt: number; idempotencyKey: string },
  ): { job: BackgroundJob; retried: boolean; replayed: boolean } {
    return decisions.retryFailedJob(this, owner, id, options);
  }

  resume(owner: string, id: string): BackgroundJob {
    return decisions.resumeJob(this, owner, id);
  }

  answer(
    owner: string,
    id: string,
    answer: string,
    approveSharingOrOptions:
      | boolean
      | { approveSharing?: boolean; expectedRound?: number; expectedQuestion?: string } = false,
  ): BackgroundJob {
    return decisions.answerJob(this, owner, id, answer, approveSharingOrOptions);
  }

  addSteering(owner: string, id: string, rawText: string): { job: BackgroundJob; steering: JobSteeringNote } {
    return decisions.addJobSteering(this, owner, id, rawText);
  }

  consumeSteerings(lease: JobLease): Array<{ id: string; text: string; createdAt: string }> {
    return decisions.consumeJobSteerings(this, lease);
  }

  decidePlan(
    owner: string,
    id: string,
    decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
  ): BackgroundJob {
    return decisions.decideJobPlan(this, owner, id, decision);
  }

  cancel(owner: string, id: string): BackgroundJob {
    return decisions.cancelJob(this, owner, id);
  }

  recordOwnerActivity(owner: string, at = this.now()): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
        ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
      .run(clean, at);
  }

  recordDreamCompleted(owner: string, at = this.now()): void {
    const clean = boundedText(owner, 'owner', 2048);
    this.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,?)
        ON CONFLICT(owner_did) DO UPDATE SET last_dream_at=MAX(background_owner_activity.last_dream_at,excluded.last_dream_at)`)
      .run(clean, at, at);
  }

  getOwnerActivity(owner: string): { lastActivityAt: number; lastDreamAt: number } {
    const row = this.db
      .prepare('SELECT last_activity_at,last_dream_at FROM background_owner_activity WHERE owner_did=?')
      .get(owner) as { last_activity_at?: number; last_dream_at?: number } | undefined;
    return { lastActivityAt: Number(row?.last_activity_at ?? 0), lastDreamAt: Number(row?.last_dream_at ?? 0) };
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

  upsertSchedule(input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
    nextRunAt?: number;
  }): BackgroundSchedule {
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
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM background_schedules WHERE id=?').get(input.id) as
        | JobRow
        | undefined;
      if (existing && existing.owner_did !== input.ownerDid)
        throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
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
      return this.listSchedules(input.ownerDid).find(schedule => schedule.id === input.id)!;
    });
  }

  ensureSchedule(input: {
    ownerDid: string;
    id: string;
    kind: BackgroundJobKind;
    title: string;
    input: unknown;
    intervalMs: number;
    enabled: boolean;
  }): BackgroundSchedule {
    const existing = this.db.prepare('SELECT owner_did FROM background_schedules WHERE id=?').get(input.id) as
      | { owner_did?: string }
      | undefined;
    if (existing) {
      if (existing.owner_did !== input.ownerDid)
        throw new BackgroundJobError('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
      return this.listSchedules(input.ownerDid).find(schedule => schedule.id === input.id)!;
    }
    return this.upsertSchedule(input);
  }

  getScheduleInput(owner: string, id: string): unknown {
    const row = this.db.prepare('SELECT * FROM background_schedules WHERE owner_did=? AND id=?').get(owner, id) as
      | JobRow
      | undefined;
    return row ? this.unseal(owner, row.id, 'schedule', row.payload).input : undefined;
  }

  deleteSchedule(owner: string, id: string): void {
    this.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, id);
  }

  disableSchedules(owner: string): void {
    this.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE owner_did=?').run(this.now(), owner);
  }

  enqueueDueSchedules(): number {
    return this.transaction(() => {
      const now = this.now();
      const due = this.db
        .prepare('SELECT * FROM background_schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at LIMIT 25')
        .all(now) as JobRow[];
      let enqueued = 0;
      for (const row of due) {
        try {
          const payload = this.unseal(row.owner_did, row.id, 'schedule', row.payload);
          this.insert({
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
          enqueued++;
        } catch (error) {
          if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
            this.db
              .prepare('UPDATE background_schedules SET next_run_at=?,updated_at=? WHERE id=?')
              .run(now + 5_000, now, row.id);
            continue;
          }
          // Isolate poison/corrupt schedule rows so other owners' schedules still fire.
          this.db.prepare('UPDATE background_schedules SET enabled=0,updated_at=? WHERE id=?').run(now, row.id);
          const code = error instanceof BackgroundJobError ? error.code : 'CORRUPT_SCHEDULE_ROW';
          console.warn(JSON.stringify({ event: 'job_schedule_disabled', id: row.id, code }));
        }
      }
      return enqueued;
    });
  }

  listRoutines(owner: string): RoutineDefinition[] {
    const rows = this.db
      .prepare('SELECT * FROM background_routines WHERE owner_did=? ORDER BY created_at, id')
      .all(owner) as JobRow[];
    return rows.map(row => this.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition);
  }

  getRoutine(owner: string, id: string): RoutineDefinition | undefined {
    const row = this.db.prepare('SELECT * FROM background_routines WHERE owner_did=? AND id=?').get(owner, id) as
      | JobRow
      | undefined;
    return row ? (this.unseal(owner, row.id, 'routine', row.payload) as RoutineDefinition) : undefined;
  }

  upsertRoutine(owner: string, routine: RoutineDefinition): RoutineDefinition {
    boundedText(owner, 'owner', 2048);
    boundedText(routine.id, 'routine ID', 160);
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT owner_did, created_at FROM background_routines WHERE id=?')
        .get(routine.id) as { owner_did?: string; created_at?: number } | undefined;
      if (existing && existing.owner_did !== owner) {
        throw new BackgroundJobError('Routine not found.', 'ROUTINE_NOT_FOUND', 404);
      }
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
      return stored;
    });
  }

  deleteRoutine(owner: string, id: string, scheduleId?: string): boolean {
    return this.transaction(() => {
      const res = this.db.prepare('DELETE FROM background_routines WHERE owner_did=? AND id=?').run(owner, id);
      if (scheduleId) {
        this.db.prepare('DELETE FROM background_schedules WHERE owner_did=? AND id=?').run(owner, scheduleId);
      }
      return Number(res.changes ?? 0) > 0;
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
    return this.transaction(() => {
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
      const stale = this.db
        .prepare(
          'SELECT id FROM background_routine_briefings WHERE owner_did=? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?',
        )
        .all(owner, MAX_BRIEFINGS_PER_OWNER) as Array<{ id: string }>;
      for (const row of stale) {
        this.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, row.id);
      }
      return stored;
    });
  }

  markBriefingRead(owner: string, id: string): RoutineBriefing | undefined {
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM background_routine_briefings WHERE owner_did=? AND id=?')
        .get(owner, id) as JobRow | undefined;
      if (!row) return undefined;
      const now = row.read_at ? Number(row.read_at) : this.now();
      if (!row.read_at) {
        this.db
          .prepare('UPDATE background_routine_briefings SET read_at=? WHERE owner_did=? AND id=?')
          .run(now, owner, id);
      }
      const data = this.unseal(owner, row.id, 'briefing', row.payload) as RoutineBriefing;
      return { ...data, readAt: iso(now) };
    });
  }

  deleteBriefing(owner: string, id: string): boolean {
    const res = this.db.prepare('DELETE FROM background_routine_briefings WHERE owner_did=? AND id=?').run(owner, id);
    return Number(res.changes ?? 0) > 0;
  }

  listPushSubscriptions(owner: string): StoredPushSubscription[] {
    const rows = this.db
      .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? ORDER BY created_at DESC, id DESC')
      .all(owner) as JobRow[];
    return rows.map(row => this.unseal(owner, row.id, 'push-sub', row.payload) as StoredPushSubscription);
  }

  listPublicPushSubscriptions(owner: string): PushSubscriptionPublic[] {
    return this.listPushSubscriptions(owner).map(sub => ({
      id: sub.id,
      label: sub.label,
      endpointHost: sub.endpointHost,
      createdAt: sub.createdAt,
      ...(sub.lastDeliveredAt ? { lastDeliveredAt: sub.lastDeliveredAt } : {}),
      ...(sub.lastError ? { lastError: sub.lastError } : {}),
    }));
  }

  upsertPushSubscription(
    owner: string,
    sub: { id: string; endpoint: string; p256dh: string; auth: string; label: string; endpointHost: string },
  ): PushSubscriptionPublic {
    boundedText(owner, 'owner', 2048);
    boundedText(sub.endpoint, 'push endpoint', 2048);
    const endpointHash = createHmac('sha256', this.key).update(`push\0${owner}\0${sub.endpoint}`).digest('hex');
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id, created_at FROM background_push_subscriptions WHERE owner_did=? AND endpoint_hash=?')
        .get(owner, endpointHash) as { id: string; created_at: number } | undefined;
      const now = this.now();
      const id = existing?.id ?? sub.id;
      const createdMs = existing?.created_at ?? now;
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
        createdAt: iso(createdMs),
      };
      this.db
        .prepare(
          `INSERT INTO background_push_subscriptions(id, owner_did, endpoint_hash, payload, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_did, endpoint_hash) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(id, owner, endpointHash, this.seal(owner, id, 'push-sub', stored), createdMs, now);
      return { id: stored.id, label: stored.label, endpointHost: stored.endpointHost, createdAt: stored.createdAt };
    });
  }

  updatePushSubscriptionDelivery(
    owner: string,
    id: string,
    update: { lastDeliveredAt?: string; lastError?: string | null },
  ): void {
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? AND id=?')
        .get(owner, id) as JobRow | undefined;
      if (!row) return;
      const current = this.unseal(owner, row.id, 'push-sub', row.payload);
      const next = { ...current, ...(update.lastDeliveredAt ? { lastDeliveredAt: update.lastDeliveredAt } : {}) };
      if (update.lastError === null) delete next.lastError;
      else if (typeof update.lastError === 'string') next.lastError = update.lastError.slice(0, 160);
      this.db
        .prepare('UPDATE background_push_subscriptions SET payload=?, updated_at=? WHERE owner_did=? AND id=?')
        .run(this.seal(owner, id, 'push-sub', next), this.now(), owner, id);
    });
  }

  deletePushSubscription(owner: string, id: string): boolean {
    const res = this.db.prepare('DELETE FROM background_push_subscriptions WHERE owner_did=? AND id=?').run(owner, id);
    return Number(res.changes ?? 0) > 0;
  }

  getNotificationPreferences(owner: string): NotificationPreferences {
    const row = this.db.prepare('SELECT payload FROM background_notification_prefs WHERE owner_did=?').get(owner) as
      | { payload: string }
      | undefined;
    if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    const stored = this.unseal(owner, 'notification-prefs', 'prefs', row.payload) as Partial<NotificationPreferences>;
    return {
      pushEnabled:
        typeof stored?.pushEnabled === 'boolean' ? stored.pushEnabled : DEFAULT_NOTIFICATION_PREFERENCES.pushEnabled,
      notifyRoutineBriefing:
        typeof stored?.notifyRoutineBriefing === 'boolean'
          ? stored.notifyRoutineBriefing
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyRoutineBriefing,
      notifyWatchAlert:
        typeof stored?.notifyWatchAlert === 'boolean'
          ? stored.notifyWatchAlert
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyWatchAlert,
      notifyJobNeedsYou:
        typeof stored?.notifyJobNeedsYou === 'boolean'
          ? stored.notifyJobNeedsYou
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyJobNeedsYou,
      notifyAppReady:
        typeof stored?.notifyAppReady === 'boolean'
          ? stored.notifyAppReady
          : DEFAULT_NOTIFICATION_PREFERENCES.notifyAppReady,
    };
  }

  setNotificationPreferences(owner: string, patch: Partial<NotificationPreferences>): NotificationPreferences {
    boundedText(owner, 'owner', 2048);
    return this.transaction(() => {
      const current = this.getNotificationPreferences(owner);
      const next: NotificationPreferences = {
        pushEnabled: typeof patch.pushEnabled === 'boolean' ? patch.pushEnabled : current.pushEnabled,
        notifyRoutineBriefing:
          typeof patch.notifyRoutineBriefing === 'boolean'
            ? patch.notifyRoutineBriefing
            : current.notifyRoutineBriefing,
        notifyWatchAlert:
          typeof patch.notifyWatchAlert === 'boolean' ? patch.notifyWatchAlert : current.notifyWatchAlert,
        notifyJobNeedsYou:
          typeof patch.notifyJobNeedsYou === 'boolean' ? patch.notifyJobNeedsYou : current.notifyJobNeedsYou,
        notifyAppReady: typeof patch.notifyAppReady === 'boolean' ? patch.notifyAppReady : current.notifyAppReady,
      };
      this.db
        .prepare(
          `INSERT INTO background_notification_prefs(owner_did, payload, updated_at) VALUES(?, ?, ?)
           ON CONFLICT(owner_did) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
        )
        .run(owner, this.seal(owner, 'notification-prefs', 'prefs', next), this.now());
      return next;
    });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
      this.key.fill(0);
    }
  }
}
