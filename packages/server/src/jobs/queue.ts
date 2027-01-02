import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  BACKGROUND_JOB_KINDS,
  type BackgroundJob,
  type BackgroundJobEvent,
  type BackgroundJobKind,
  type JobSteeringNote,
} from '@briand/shared/background-jobs';
import { canonicalJson } from '@briand/shared/record-schema';
import { OwnerChangeListeners } from '../change-feed.js';
import { deriveHkdfKey, packKeyedEnvelope, unpackKeyedEnvelope } from '../crypto-seal.js';
import { openSecureSqliteDatabase, runSqliteTx } from '../sqlite.js';
import { projectPublicJob } from './projection.js';
import { initJobsSchema } from './schema.js';
import {
  ACTIVE_STATUS_SQL,
  BackgroundJobError,
  boundedJson,
  boundedText,
  computeReferenceDigest,
  iso,
  JobLeaseLostError,
  MAX_CHECKPOINT_BYTES,
  MAX_INPUT_BYTES,
  MAX_QUEUED_PER_OWNER,
  sourceReferences,
  type EnqueueJob,
  type JobLease,
  type JobRow,
  type LedgerStateChangeListener,
  type LedgerStateChangeMeta,
  type LedgerStateDomain,
} from './types.js';

const ACTIVITY_JOB_KINDS = new Set<BackgroundJobKind>([
  'assistant.turn',
  'capture.records',
  'capture.undo',
  'conversation.sync',
  'memory.propose',
]);

/** Single-authority durable job queue. Payloads, checkpoints, results and titles are
 * encrypted at rest; only routing/status metadata is plaintext. Claims and schedule
 * occurrences use BEGIN IMMEDIATE across DB connections. */
export class BackgroundJobQueue {
  /** Told which owner's jobs changed after every recorded job event. */
  readonly changes = new OwnerChangeListeners();
  protected readonly db: DatabaseSync;
  protected readonly key: Buffer;
  protected readonly now: () => number;
  private readonly onStateChange?: LedgerStateChangeListener;
  private pendingChanges?: Array<[owner: string, id?: string]>;
  private pendingStateChanges?: Array<[owner: string, domain: LedgerStateDomain, meta?: LedgerStateChangeMeta]>;
  private stateChangeSuppressDepth = 0;
  private closed = false;

  constructor(options: {
    path: string;
    secret: string | Uint8Array;
    now?: () => number;
    onStateChange?: LedgerStateChangeListener;
  }) {
    const secret = Buffer.from(options.secret);
    if (secret.byteLength < 32) throw new Error('Background job encryption requires a secret of at least 32 bytes.');
    this.key = deriveHkdfKey(secret, 'enbox-background-jobs-v1', 'payload encryption', 32);
    this.now = options.now ?? Date.now;
    this.onStateChange = options.onStateChange;
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'NORMAL' });
    initJobsSchema(this.db);
  }

  /** Suppresses `onStateChange` emissions during hydration (depth-counted for safe nesting). */
  withStateChangeSuppressed<T>(fn: () => T): T {
    this.stateChangeSuppressDepth += 1;
    try {
      return fn();
    } finally {
      this.stateChangeSuppressDepth -= 1;
    }
  }

  protected emitStateChange(owner: string, domain: LedgerStateDomain, meta?: LedgerStateChangeMeta): void {
    if (!this.onStateChange || this.stateChangeSuppressDepth > 0) return;
    if (this.pendingStateChanges) this.pendingStateChanges.push([owner, domain, meta]);
    else this.onStateChange(owner, domain, meta);
  }

  protected emitChange(owner: string, id?: string): void {
    if (this.pendingChanges) this.pendingChanges.push([owner, id]);
    else this.changes.emit(owner, id);
  }

  protected seal(owner: string, id: string, field: string, value: unknown): string {
    const maxBytes = field === 'checkpoint' ? MAX_CHECKPOINT_BYTES : MAX_INPUT_BYTES;
    const plain = Buffer.from(boundedJson(value, maxBytes), 'utf8');
    return packKeyedEnvelope(this.key, plain, `${owner}\0${id}\0${field}`).toString('base64');
  }

  protected unseal(owner: string, id: string, field: string, value: string | null): any {
    if (value === null) return undefined;
    return JSON.parse(
      unpackKeyedEnvelope(this.key, Buffer.from(value, 'base64'), `${owner}\0${id}\0${field}`).toString('utf8'),
    );
  }

  protected tx<T>(fn: () => T): T {
    if (this.pendingChanges) return fn();
    const buffered: Array<[owner: string, id?: string]> = [];
    const bufferedState: Array<[owner: string, domain: LedgerStateDomain, meta?: LedgerStateChangeMeta]> = [];
    this.pendingChanges = buffered;
    this.pendingStateChanges = bufferedState;
    let value: T;
    try {
      value = runSqliteTx(this.db, fn);
    } finally {
      this.pendingChanges = undefined;
      this.pendingStateChanges = undefined;
    }
    for (const [owner, id] of buffered) this.changes.emit(owner, id);
    if (this.onStateChange && this.stateChangeSuppressDepth === 0) {
      for (const [owner, domain, meta] of bufferedState) this.onStateChange(owner, domain, meta);
    }
    return value;
  }

  protected event(row: Pick<JobRow, 'id' | 'owner_did' | 'status' | 'stage'>): void {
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

  protected row(owner: string, id: string): JobRow {
    const row = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=? AND id=?').get(owner, id) as
      | JobRow
      | undefined;
    if (!row) throw new BackgroundJobError('Job not found.', 'JOB_NOT_FOUND', 404);
    return row;
  }

  protected listSteerings(owner: string, jobId: string): JobSteeringNote[] {
    const rows = this.db
      .prepare(
        'SELECT id, payload, applied_at, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? ORDER BY created_at ASC, rowid ASC LIMIT 10',
      )
      .all(owner, jobId) as Array<{ id: string; payload: string; applied_at: number | null; created_at: number }>;
    return rows.map(row => {
      const decoded = this.unseal(owner, jobId, 'steering', row.payload) as { text?: unknown } | undefined;
      const appliedAt =
        row.applied_at !== null && row.applied_at !== undefined ? iso(Number(row.applied_at)) : undefined;
      return {
        id: row.id,
        text: typeof decoded?.text === 'string' ? decoded.text : '',
        status: appliedAt ? 'applied' : 'queued',
        createdAt: iso(Number(row.created_at)),
        ...(appliedAt ? { appliedAt } : {}),
      };
    });
  }

  protected publicJob(row: JobRow): BackgroundJob {
    return projectPublicJob(
      {
        db: this.db,
        unseal: (o, id, f, v) => this.unseal(o, id, f, v),
        listSteerings: (o, id) => this.listSteerings(o, id),
      },
      row,
    );
  }

  protected referenceDigest(owner: string, reference: string): string {
    return computeReferenceDigest(this.key, owner, reference);
  }

  protected insertJob(input: EnqueueJob, options?: { bypassQuota?: boolean }): JobRow {
    const owner = boundedText(input.ownerDid, 'owner', 2048);
    if (!owner.startsWith('did:')) throw new BackgroundJobError('Invalid owner.', 'INVALID_JOB');
    if (!BACKGROUND_JOB_KINDS.includes(input.kind))
      throw new BackgroundJobError('Unsupported job kind.', 'INVALID_JOB');
    const key = boundedText(input.idempotencyKey, 'idempotency key', 240);
    const title = boundedText(input.title, 'job title', 160);
    const maxAttempts = input.maxAttempts ?? 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10)
      throw new BackgroundJobError('Invalid retry limit.', 'INVALID_JOB');
    if (
      input.origin &&
      (!['site', 'mcp', 'system'].includes(input.origin.channel) ||
        typeof input.origin.actorId !== 'string' ||
        input.origin.actorId.length > 2048)
    )
      throw new BackgroundJobError('Invalid job origin.', 'INVALID_JOB');
    const sanitizedOrigin = input.origin
      ? {
          channel: input.origin.channel,
          actorId: input.origin.actorId,
          ...(input.origin.grantGeneration !== undefined ? { grantGeneration: input.origin.grantGeneration } : {}),
          ...(input.origin.lineageGeneration !== undefined
            ? { lineageGeneration: input.origin.lineageGeneration }
            : {}),
          ...(Array.isArray(input.origin.grantedScopes)
            ? {
                grantedScopes: [
                  ...new Set(
                    input.origin.grantedScopes
                      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s.length <= 64)
                      .map(s => s.trim()),
                  ),
                ].sort(),
              }
            : {}),
        }
      : undefined;
    const resolvedLineage =
      sanitizedOrigin?.channel === 'mcp'
        ? (sanitizedOrigin.lineageGeneration ?? sanitizedOrigin.grantGeneration)
        : undefined;
    const hashOrigin =
      sanitizedOrigin?.channel === 'mcp'
        ? {
            channel: sanitizedOrigin.channel,
            actorId: sanitizedOrigin.actorId,
            ...(resolvedLineage !== undefined ? { lineageGeneration: resolvedLineage } : {}),
          }
        : undefined;
    const payload = {
      title,
      input: input.input ?? null,
      ...(sanitizedOrigin ? { origin: sanitizedOrigin } : {}),
      ...(input.parentId ? { parentId: input.parentId } : {}),
    };
    boundedJson(payload);
    if ([...sourceReferences(payload)].some(reference => this.isForgottenSource(owner, reference))) {
      throw new BackgroundJobError(
        'This source was forgotten. Start a new conversation to save new information.',
        'SOURCE_FORGOTTEN',
        410,
      );
    }
    const hash = createHmac('sha256', this.key)
      .update(canonicalJson({ kind: input.kind, input: payload.input, ...(hashOrigin ? { origin: hashOrigin } : {}) }))
      .digest('hex');
    const existing = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, key) as JobRow | undefined;
    if (existing) {
      const ab = Buffer.from(String(existing.request_hash), 'hex');
      const bb = Buffer.from(hash, 'hex');
      if (ab.byteLength !== bb.byteLength || ab.byteLength === 0 || !timingSafeEqual(ab, bb)) {
        throw new BackgroundJobError('This request key was already used for different work.', 'JOB_KEY_CONFLICT', 409);
      }
      return existing;
    }
    if (!options?.bypassQuota) {
      const count = this.db
        .prepare(`SELECT count(*) AS n FROM background_jobs WHERE owner_did=? AND status IN ${ACTIVE_STATUS_SQL}`)
        .get(owner) as { n: number };
      if (count.n >= MAX_QUEUED_PER_OWNER)
        throw new BackgroundJobError('Too much work is already pending for this account.', 'JOB_QUOTA', 429);
    }
    const now = this.now();
    const availableAt = input.availableAt ?? now;
    if (!Number.isSafeInteger(availableAt) || availableAt < 0)
      throw new BackgroundJobError('Invalid scheduled time.', 'INVALID_JOB');
    const id = `job-${randomUUID()}`;
    this.db
      .prepare(`INSERT INTO background_jobs(id,owner_did,kind,idempotency_key,request_hash,payload,status,max_attempts,available_at,created_at,updated_at,parent_job_id)
        VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?)`)
      .run(
        id,
        owner,
        input.kind,
        key,
        hash,
        this.seal(owner, id, 'payload', payload),
        maxAttempts,
        availableAt,
        now,
        now,
        input.parentId ?? null,
      );
    if (ACTIVITY_JOB_KINDS.has(input.kind)) {
      this.db
        .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
          ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
        .run(owner, now);
      this.emitStateChange(owner, 'dream', { activityOnly: true });
    }
    const row = this.row(owner, id);
    this.event(row);
    return row;
  }

  enqueue(input: EnqueueJob): BackgroundJob {
    return this.tx(() => this.publicJob(this.insertJob(input)));
  }

  get(owner: string, id: string): BackgroundJob {
    return this.publicJob(this.row(owner, id));
  }

  findByIdempotencyKey(owner: string, idempotencyKey: string): BackgroundJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
      .get(owner, idempotencyKey) as JobRow | undefined;
    return row ? this.publicJob(row) : undefined;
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
        `SELECT * FROM background_jobs WHERE owner_did=? ${options.kind ? 'AND kind=?' : ''} ${options.activeOnly ? `AND status IN ${ACTIVE_STATUS_SQL}` : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(owner, ...(options.kind ? [options.kind] : []), limit) as JobRow[];
    return rows.map(row => this.publicJob(row));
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
    const rows = (
      jobId
        ? this.db
            .prepare(
              'SELECT * FROM background_job_events WHERE owner_did=? AND job_id=? AND sequence>? ORDER BY sequence LIMIT 200',
            )
            .all(owner, jobId, after)
        : this.db
            .prepare('SELECT * FROM background_job_events WHERE owner_did=? AND sequence>? ORDER BY sequence LIMIT 200')
            .all(owner, after)
    ) as JobRow[];
    return rows.map(row => ({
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
    maxPerOwner = 1,
  ): JobLease | undefined {
    if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000)
      throw new Error('Invalid job lease duration.');
    if (!Number.isInteger(maxPerOwner) || maxPerOwner < 1 || maxPerOwner > 16)
      throw new Error('Invalid maxPerOwner concurrency.');
    if (!kinds.length || !conflictKinds.length) return undefined;
    return this.tx(() => {
      const now = this.now();
      const exhausted = this.db
        .prepare("SELECT * FROM background_jobs WHERE status='running' AND lease_until<=? AND attempts>=max_attempts")
        .all(now) as JobRow[];
      for (const row of exhausted) {
        this.db
          .prepare(
            "UPDATE background_jobs SET status='failed',stage='failed',error=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
          )
          .run(
            this.seal(row.owner_did, row.id, 'error', {
              code: 'JOB_ATTEMPTS_EXHAUSTED',
              message: 'Execution was interrupted too many times. Retry this job to continue.',
              retryable: true,
            }),
            now,
            now,
            row.id,
          );
        this.event({ ...row, status: 'failed', stage: 'failed' });
      }
      const row = this.db
        .prepare(`SELECT j.* FROM background_jobs j WHERE j.kind IN (${kinds.map(() => '?').join(',')})
          ${excludeIds.length ? `AND j.id NOT IN (${excludeIds.map(() => '?').join(',')})` : ''}
          AND ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_until<=?))
          AND j.attempts<j.max_attempts
          AND (SELECT COUNT(*) FROM background_jobs other WHERE other.owner_did=j.owner_did AND other.id!=j.id AND other.status='running' AND other.lease_until>?
            AND other.kind IN (${conflictKinds.map(() => '?').join(',')})) < ?
          ORDER BY j.available_at,j.created_at,j.rowid LIMIT 1`)
        .get(...kinds, ...excludeIds, now, now, now, ...conflictKinds, maxPerOwner) as JobRow | undefined;
      if (!row) return undefined;
      const token = randomUUID();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='running',stage='starting',attempts=attempts+1,lease_generation=lease_generation+1,lease_token=?,lease_until=?,updated_at=?,error=NULL WHERE id=?",
        )
        .run(token, now + leaseMs, now, row.id);
      const claimed = this.row(row.owner_did, row.id);
      this.event(claimed);
      return {
        job: this.publicJob(claimed),
        ownerDid: row.owner_did,
        token,
        generation: claimed.lease_generation,
        expiresAt: now + leaseMs,
        input: this.unseal(row.owner_did, row.id, 'payload', row.payload).input,
        checkpoint: this.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint),
      };
    });
  }

  assertLease(lease: JobLease): void {
    const row = this.row(lease.ownerDid, lease.job.id);
    if (
      row.status !== 'running' ||
      row.lease_token !== lease.token ||
      row.lease_generation !== lease.generation ||
      row.lease_until <= this.now()
    )
      throw new JobLeaseLostError();
  }

  heartbeat(lease: JobLease, leaseMs: number): void {
    this.tx(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare('UPDATE background_jobs SET lease_until=?,updated_at=? WHERE id=?')
        .run(now + leaseMs, now, lease.job.id);
      lease.expiresAt = now + leaseMs;
    });
  }

  checkpoint(lease: JobLease, stage: string, checkpoint: unknown): void {
    if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(stage)) throw new Error('Job stage must be an application-owned identifier.');
    this.tx(() => {
      this.assertLease(lease);
      this.db
        .prepare('UPDATE background_jobs SET checkpoint=?,stage=?,updated_at=? WHERE id=?')
        .run(this.seal(lease.ownerDid, lease.job.id, 'checkpoint', checkpoint), stage, this.now(), lease.job.id);
      lease.checkpoint = checkpoint;
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'running', stage });
    });
  }

  complete(lease: JobLease, result: unknown, followups: Omit<EnqueueJob, 'ownerDid'>[] = []): void {
    if (followups.length > 100) throw new BackgroundJobError('Too many dependent jobs.', 'JOB_FOLLOWUP_LIMIT');
    this.tx(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='succeeded',stage='completed',result=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
        )
        .run(this.seal(lease.ownerDid, lease.job.id, 'result', result), now, now, lease.job.id);
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'succeeded', stage: 'completed' });
      // Internal followups bypass MAX_QUEUED_PER_OWNER so parent completion commits atomically with its children.
      for (const followup of followups) {
        this.insertJob(
          {
            ...followup,
            ownerDid: lease.ownerDid,
            origin: followup.origin ?? lease.job.origin,
            parentId: lease.job.id,
          },
          { bypassQuota: true },
        );
      }
    });
  }

  actorJobs(owner: string, actorId: string, lineageGeneration?: number): string[] {
    const rows = this.db
      .prepare(`SELECT * FROM background_jobs WHERE owner_did=? AND status IN ${ACTIVE_STATUS_SQL}`)
      .all(owner) as JobRow[];
    return rows
      .filter(row => {
        const origin = this.unseal(owner, row.id, 'payload', row.payload).origin;
        if (origin?.actorId !== actorId) return false;
        if (lineageGeneration !== undefined) {
          const jobLineage = origin.lineageGeneration ?? origin.grantGeneration;
          if (jobLineage !== undefined && jobLineage !== lineageGeneration) return false;
        }
        return true;
      })
      .map(row => row.id);
  }

  isForgottenSource(owner: string, reference: string): boolean {
    return Boolean(
      this.db
        .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
        .get(owner, this.referenceDigest(owner, reference)),
    );
  }

  forgetSources(owner: string, references: readonly string[]): string[] {
    return this.tx(() => {
      const targets = new Set(references.filter(Boolean));
      const rows = this.db.prepare('SELECT * FROM background_jobs WHERE owner_did=?').all(owner) as JobRow[];
      const decoded = rows.map(row => ({
        row,
        payload: this.unseal(owner, row.id, 'payload', row.payload),
        checkpoint: this.unseal(owner, row.id, 'checkpoint', row.checkpoint),
        result: this.unseal(owner, row.id, 'result', row.result),
      }));
      const forgotten = new Set<string>();
      let changed = true;
      while (changed) {
        changed = false;
        for (const item of decoded) {
          if (forgotten.has(item.row.id)) continue;
          const refs = sourceReferences([item.payload, item.checkpoint, item.result]);
          if (!targets.has(item.row.id) && ![...refs].some(reference => targets.has(reference))) continue;
          forgotten.add(item.row.id);
          targets.add(item.row.id);
          for (const reference of refs) targets.add(reference);
          changed = true;
        }
      }
      const now = this.now();
      for (const { row, payload } of decoded) {
        if (!forgotten.has(row.id)) continue;
        this.db.prepare('DELETE FROM background_job_steerings WHERE owner_did=? AND job_id=?').run(owner, row.id);
        this.db
          .prepare(
            "UPDATE background_jobs SET payload=?,checkpoint=NULL,result=NULL,error=NULL,status='cancelled',stage='forgotten',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
          )
          .run(
            this.seal(owner, row.id, 'payload', { title: 'Forgotten work', input: null, origin: payload.origin }),
            now,
            now,
            row.id,
          );
        this.event({ id: row.id, owner_did: owner, status: 'cancelled', stage: 'forgotten' });
      }
      for (const row of this.db
        .prepare('SELECT * FROM background_schedules WHERE owner_did=?')
        .all(owner) as JobRow[]) {
        if (
          [...sourceReferences(this.unseal(owner, row.id, 'schedule', row.payload))].some(reference =>
            targets.has(reference),
          )
        ) {
          this.db.prepare('DELETE FROM background_schedules WHERE id=?').run(row.id);
        }
      }
      for (const reference of targets) {
        this.db
          .prepare('INSERT OR IGNORE INTO background_forgotten_sources(owner_did,digest) VALUES(?,?)')
          .run(owner, this.referenceDigest(owner, reference));
      }
      return [...forgotten];
    });
  }

  wait(
    lease: JobLease,
    status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
    reason: { code: string; message: string },
    result?: unknown,
  ): void {
    this.tx(() => {
      this.assertLease(lease);
      let storedResult = result;
      if (
        status === 'waiting_review' &&
        reason.code === 'APP_CLARIFICATION_REQUIRED' &&
        result &&
        typeof result === 'object' &&
        !Array.isArray(result) &&
        typeof (result as Record<string, unknown>).question === 'string' &&
        !Array.isArray((result as Record<string, unknown>).sharingApprovals)
      ) {
        const payload = this.unseal(
          lease.ownerDid,
          lease.job.id,
          'payload',
          this.row(lease.ownerDid, lease.job.id).payload,
        );
        const questionRound =
          (Array.isArray(payload?.input?.clarifications) ? payload.input.clarifications.length : 0) + 1;
        storedResult = { ...(result as Record<string, unknown>), questionRound };
      }
      this.db
        .prepare(
          'UPDATE background_jobs SET status=?,stage=?,error=?,result=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?',
        )
        .run(
          status,
          status,
          this.seal(lease.ownerDid, lease.job.id, 'error', reason),
          storedResult === undefined ? null : this.seal(lease.ownerDid, lease.job.id, 'result', storedResult),
          this.now(),
          lease.job.id,
        );
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage: status });
    });
  }

  requeueInterrupted(lease: JobLease): void {
    this.tx(() => {
      this.assertLease(lease);
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='queued',stage='interrupted',attempts=MAX(0,attempts-1),lease_token=NULL,lease_until=NULL,available_at=?,updated_at=? WHERE id=?",
        )
        .run(now, now, lease.job.id);
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'queued', stage: 'interrupted' });
    });
  }

  fail(
    lease: JobLease,
    error: {
      code: string;
      message: string;
      bucket?: 'private_ai' | 'image_gen' | 'video_gen' | 'dream' | 'safety';
      resetsAt?: string;
      isFinalWeek?: boolean;
      aiExpiresAt?: string;
    },
    options: { retryable?: boolean; autoRetry?: boolean; delayMs?: number; maxAttempts?: number } = {},
  ): void {
    this.tx(() => {
      this.assertLease(lease);
      const row = this.row(lease.ownerDid, lease.job.id);
      const isRetryable = options.retryable !== false;
      const shouldAutoRetry = options.autoRetry ?? isRetryable;
      const nextMaxAttempts =
        options.maxAttempts !== undefined &&
        Number.isInteger(options.maxAttempts) &&
        options.maxAttempts >= 1 &&
        options.maxAttempts <= 10
          ? Math.max(row.max_attempts, options.maxAttempts)
          : row.max_attempts;
      const retry = isRetryable && shouldAutoRetry && row.attempts < nextMaxAttempts;
      const status = retry ? 'queued' : 'failed';
      const stage = retry ? 'retrying' : 'failed';
      const now = this.now();
      const delay = Math.max(0, Math.min(300_000, options.delayMs ?? 1000 * 2 ** (row.attempts - 1)));
      this.db
        .prepare(
          'UPDATE background_jobs SET status=?,stage=?,error=?,max_attempts=?,lease_token=NULL,lease_until=NULL,available_at=?,updated_at=?,completed_at=? WHERE id=?',
        )
        .run(
          status,
          stage,
          this.seal(lease.ownerDid, lease.job.id, 'error', {
            code: error.code,
            message: error.message,
            retryable: isRetryable,
            ...(error.bucket !== undefined ? { bucket: error.bucket } : {}),
            ...(error.resetsAt !== undefined ? { resetsAt: error.resetsAt } : {}),
            ...(error.isFinalWeek !== undefined ? { isFinalWeek: error.isFinalWeek } : {}),
            ...(error.aiExpiresAt !== undefined ? { aiExpiresAt: error.aiExpiresAt } : {}),
          }),
          nextMaxAttempts,
          now + delay,
          now,
          retry ? null : now,
          lease.job.id,
        );
      this.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage });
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
