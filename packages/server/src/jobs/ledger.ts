import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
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
import type { ModuleOverlapDraft } from '@briand/shared/module-decision';
import type { ModuleProposalCheckpoint } from '@briand/shared/module-proposal';
import {
  MAX_BRIEFINGS_PER_OWNER,
  type NotificationPreferences,
  type PushSubscriptionPublic,
  type RoutineBriefing,
  type RoutineDefinition,
} from '@briand/shared/routines';
import { OwnerChangeListeners } from '../change-feed.js';
import { openSecureSqliteDatabase } from '../sqlite.js';
import * as decisions from './decisions.js';
import { projectPublicJob } from './projection.js';
import * as queue from './queue.js';
import * as routinesBriefings from './routines-briefings.js';
import * as schedules from './schedules.js';
import { initJobsSchema } from './schema.js';
import {
  BackgroundJobError,
  boundedJson,
  computeReferenceDigest,
  iso,
  MAX_CHECKPOINT_BYTES,
  MAX_INPUT_BYTES,
  type EnqueueJob,
  type JobLease,
  type JobLedgerContext,
  type JobRow,
  type StoredPushSubscription,
} from './types.js';
import * as webPush from './web-push.js';

/** Single-authority durable queue. Payloads, checkpoints, results and titles are
 * encrypted at rest. Only routing/status metadata is plaintext. Never persist
 * wallet keys here; inputs reference records or contain bounded source material.
 * Claims and schedule occurrences use BEGIN IMMEDIATE across DB connections. */
export class BackgroundJobLedger {
  /** Told which owner's jobs changed after every recorded job event. */
  readonly changes = new OwnerChangeListeners();
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private readonly now: () => number;
  private readonly ctx: JobLedgerContext;
  private closed = false;

  constructor(options: { path: string; secret: string | Uint8Array; now?: () => number }) {
    const secret = Buffer.from(options.secret);
    if (secret.byteLength < 32) throw new Error('Background job encryption requires a secret of at least 32 bytes.');
    this.key = Buffer.from(hkdfSync('sha256', secret, 'enbox-background-jobs-v1', 'payload encryption', 32));
    this.now = options.now ?? Date.now;
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'NORMAL' });
    initJobsSchema(this.db);
    this.ctx = {
      db: this.db,
      key: this.key,
      now: this.now,
      changes: this.changes,
      seal: (owner, id, field, value) => this.seal(owner, id, field, value),
      unseal: (owner, id, field, value) => this.unseal(owner, id, field, value),
      transaction: fn => this.transaction(fn),
      event: row => this.event(row),
      row: (owner, id) => this.row(owner, id),
      publicJob: row => projectPublicJob(this.ctx, row),
      listSteerings: (owner, jobId) => decisions.listJobSteerings(this.ctx, owner, jobId),
      insert: input => queue.insertJob(this.ctx, input),
      get: (owner, id) => this.get(owner, id),
      referenceDigest: (owner, reference) => computeReferenceDigest(this.key, owner, reference),
    };
  }

  private seal(owner: string, id: string, field: string, value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${owner}\0${id}\0${field}`));
    const maxBytes = field === 'checkpoint' ? MAX_CHECKPOINT_BYTES : MAX_INPUT_BYTES;
    const data = Buffer.concat([cipher.update(boundedJson(value, maxBytes)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  private unseal(owner: string, id: string, field: string, value: string | null): any {
    if (value === null) return undefined;
    const bytes = Buffer.from(value, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${owner}\0${id}\0${field}`));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private event(row: Pick<JobRow, 'id' | 'owner_did' | 'status' | 'stage'>): void {
    this.db
      .prepare('INSERT INTO background_job_events(job_id,owner_did,status,stage,created_at) VALUES(?,?,?,?,?)')
      .run(row.id, row.owner_did, row.status, row.stage, this.now());
    this.changes.emit(row.owner_did, row.id);
    const parent = (
      this.db
        .prepare('SELECT parent_job_id FROM background_jobs WHERE owner_did=? AND id=?')
        .get(row.owner_did, row.id) as { parent_job_id?: string | null } | undefined
    )?.parent_job_id;
    if (parent) this.changes.emit(row.owner_did, parent);
  }

  private row(owner: string, id: string): JobRow {
    const row = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=? AND id=?').get(owner, id) as
      | JobRow
      | undefined;
    if (!row) throw new BackgroundJobError('Job not found.', 'JOB_NOT_FOUND', 404);
    return row;
  }

  enqueue(input: EnqueueJob): BackgroundJob {
    return this.transaction(() => projectPublicJob(this.ctx, queue.insertJob(this.ctx, input)));
  }

  get(owner: string, id: string): BackgroundJob {
    return projectPublicJob(this.ctx, this.row(owner, id));
  }

  findByIdempotencyKey(owner: string, idempotencyKey: string): BackgroundJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, idempotencyKey) as JobRow | undefined;
    return row ? projectPublicJob(this.ctx, row) : undefined;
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
    return rows.map(row => projectPublicJob(this.ctx, row));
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
    return queue.claimJob(this.ctx, leaseMs, kinds, excludeIds, conflictKinds);
  }

  assertLease(lease: JobLease): void {
    queue.assertJobLease(this.ctx, lease);
  }

  heartbeat(lease: JobLease, leaseMs: number): void {
    queue.heartbeatJob(this.ctx, lease, leaseMs);
  }

  checkpoint(lease: JobLease, stage: string, checkpoint: unknown): void {
    queue.checkpointJob(this.ctx, lease, stage, checkpoint);
  }

  complete(lease: JobLease, result: unknown, followups: Omit<EnqueueJob, 'ownerDid'>[] = []): void {
    queue.completeJob(this.ctx, lease, result, followups);
  }

  enqueuePendingFollowups(): number {
    return queue.enqueuePendingFollowups(this.ctx);
  }

  actorJobs(owner: string, actorId: string, lineageGeneration?: number): string[] {
    return queue.listActorJobs(this.ctx, owner, actorId, lineageGeneration);
  }

  isForgottenSource(owner: string, reference: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
        .get(owner, computeReferenceDigest(this.key, owner, reference)),
    );
  }

  forgetSources(owner: string, references: readonly string[]): string[] {
    return queue.forgetOwnerSources(this.ctx, owner, references);
  }

  disableSchedules(owner: string): void {
    schedules.disableSchedules(this.ctx, owner);
  }

  discardActorFollowups(owner: string, actorId: string): void {
    queue.discardActorFollowups(this.ctx, owner, actorId);
  }

  wait(
    lease: JobLease,
    status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
    reason: { code: string; message: string },
    result?: unknown,
  ): void {
    queue.waitJob(this.ctx, lease, status, reason, result);
  }

  requeueInterrupted(lease: JobLease): void {
    queue.requeueInterruptedJob(this.ctx, lease);
  }

  fail(
    lease: JobLease,
    error: { code: string; message: string },
    options: { retryable?: boolean; delayMs?: number } = {},
  ): void {
    queue.failJob(this.ctx, lease, error, options);
  }

  retryFailed(
    owner: string,
    id: string,
    options: { expectedAttempt: number; idempotencyKey: string },
  ): { job: BackgroundJob; retried: boolean; replayed: boolean } {
    return decisions.retryFailedJob(this.ctx, owner, id, options);
  }

  resume(owner: string, id: string): BackgroundJob {
    return decisions.resumeJob(this.ctx, owner, id);
  }

  answer(
    owner: string,
    id: string,
    answer: string,
    approveSharingOrOptions:
      | boolean
      | { approveSharing?: boolean; expectedRound?: number; expectedQuestion?: string } = false,
  ): BackgroundJob {
    return decisions.answerJob(this.ctx, owner, id, answer, approveSharingOrOptions);
  }

  listSteerings(owner: string, jobId: string): JobSteeringNote[] {
    return decisions.listJobSteerings(this.ctx, owner, jobId);
  }

  addSteering(owner: string, id: string, rawText: string): { job: BackgroundJob; steering: JobSteeringNote } {
    return decisions.addJobSteering(this.ctx, owner, id, rawText);
  }

  consumeSteerings(lease: JobLease): Array<{ id: string; text: string; createdAt: string }> {
    return decisions.consumeJobSteerings(this.ctx, lease);
  }

  decidePlan(
    owner: string,
    id: string,
    decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
  ): BackgroundJob {
    return decisions.decideJobPlan(this.ctx, owner, id, decision);
  }

  getModuleProposalCheckpoint(owner: string, id: string): { job: BackgroundJob; proposal?: ModuleProposalCheckpoint } {
    return decisions.getModuleProposalCheckpoint(this.ctx, owner, id);
  }

  listActiveModuleProposalDrafts(owner: string): ModuleOverlapDraft[] {
    return decisions.listActiveModuleProposalDrafts(this.ctx, owner);
  }

  decideModuleProposal(
    owner: string,
    id: string,
    expected: { proposalId: string; revision: number; proposalHash: string; contractHash: string },
    transition: {
      nextProposal: ModuleProposalCheckpoint;
      nextStatus: 'waiting_review' | 'waiting_permission' | 'queued' | 'cancelled';
      nextStage: string;
      nextError: { code: string; message: string } | null;
      nextResult: unknown;
      allowedCurrentStatuses?: ReadonlyArray<ModuleProposalCheckpoint['status']>;
      idempotentIfAlreadyImporting?: boolean;
      idempotentIfAlreadyImported?: boolean;
    },
  ): BackgroundJob {
    return decisions.decideModuleProposal(this.ctx, owner, id, expected, transition);
  }

  cancel(owner: string, id: string): BackgroundJob {
    return decisions.cancelJob(this.ctx, owner, id);
  }

  recordOwnerActivity(owner: string, at = this.now()): void {
    schedules.recordOwnerActivity(this.ctx, owner, at);
  }

  recordDreamCompleted(owner: string, at = this.now()): void {
    schedules.recordDreamCompleted(this.ctx, owner, at);
  }

  getOwnerActivity(owner: string): { lastActivityAt: number; lastDreamAt: number } {
    return schedules.getOwnerActivity(this.ctx, owner);
  }

  ensureSchedule(input: Parameters<typeof schedules.ensureSchedule>[1]): BackgroundSchedule {
    return schedules.ensureSchedule(this.ctx, input);
  }

  getScheduleInput(owner: string, id: string): unknown {
    return schedules.getScheduleInput(this.ctx, owner, id);
  }

  upsertSchedule(input: Parameters<typeof schedules.upsertSchedule>[1]): BackgroundSchedule {
    return schedules.upsertSchedule(this.ctx, input);
  }

  listSchedules(owner: string): BackgroundSchedule[] {
    return schedules.listSchedules(this.ctx, owner);
  }

  deleteSchedule(owner: string, id: string): void {
    schedules.deleteSchedule(this.ctx, owner, id);
  }

  listRoutines(owner: string): RoutineDefinition[] {
    return routinesBriefings.listRoutines(this.ctx, owner);
  }

  getRoutine(owner: string, id: string): RoutineDefinition | undefined {
    return routinesBriefings.getRoutine(this.ctx, owner, id);
  }

  upsertRoutine(owner: string, routine: RoutineDefinition): RoutineDefinition {
    return routinesBriefings.upsertRoutine(this.ctx, owner, routine);
  }

  deleteRoutine(owner: string, id: string, scheduleId?: string): boolean {
    return routinesBriefings.deleteRoutine(this.ctx, owner, id, scheduleId);
  }

  listBriefings(owner: string, limit = MAX_BRIEFINGS_PER_OWNER): RoutineBriefing[] {
    return routinesBriefings.listBriefings(this.ctx, owner, limit);
  }

  saveBriefing(owner: string, briefing: RoutineBriefing): RoutineBriefing {
    return routinesBriefings.saveBriefing(this.ctx, owner, briefing);
  }

  markBriefingRead(owner: string, id: string): RoutineBriefing | undefined {
    return routinesBriefings.markBriefingRead(this.ctx, owner, id);
  }

  deleteBriefing(owner: string, id: string): boolean {
    return routinesBriefings.deleteBriefing(this.ctx, owner, id);
  }

  listPushSubscriptions(owner: string): StoredPushSubscription[] {
    return webPush.listPushSubscriptions(this.ctx, owner);
  }

  listPublicPushSubscriptions(owner: string): PushSubscriptionPublic[] {
    return webPush.listPublicPushSubscriptions(this.ctx, owner);
  }

  upsertPushSubscription(
    owner: string,
    sub: Parameters<typeof webPush.upsertPushSubscription>[2],
  ): PushSubscriptionPublic {
    return webPush.upsertPushSubscription(this.ctx, owner, sub);
  }

  updatePushSubscriptionDelivery(
    owner: string,
    id: string,
    update: { lastDeliveredAt?: string; lastError?: string | null },
  ): void {
    webPush.updatePushSubscriptionDelivery(this.ctx, owner, id, update);
  }

  deletePushSubscription(owner: string, id: string): boolean {
    return webPush.deletePushSubscription(this.ctx, owner, id);
  }

  getNotificationPreferences(owner: string): NotificationPreferences {
    return webPush.getNotificationPreferences(this.ctx, owner);
  }

  setNotificationPreferences(owner: string, patch: Partial<NotificationPreferences>): NotificationPreferences {
    return webPush.setNotificationPreferences(this.ctx, owner, patch);
  }

  enqueueDueSchedules(): number {
    return schedules.enqueueDueSchedules(this.ctx);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
      this.key.fill(0);
    }
  }
}
