import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { BACKGROUND_JOB_KINDS, type BackgroundJob, type BackgroundJobKind } from '@briand/shared/background-jobs';
import { canonicalJson } from '@briand/shared/record-schema';
import {
  BackgroundJobError,
  boundedJson,
  boundedText,
  JobLeaseLostError,
  MAX_QUEUED_PER_OWNER,
  sourceReferences,
  type EnqueueJob,
  type JobLease,
  type JobLedgerContext,
  type JobRow,
} from './types.js';

export function insertJob(ctx: JobLedgerContext, input: EnqueueJob): JobRow {
  const owner = boundedText(input.ownerDid, 'owner', 2048);
  if (!owner.startsWith('did:')) throw new BackgroundJobError('Invalid owner.', 'INVALID_JOB');
  if (!BACKGROUND_JOB_KINDS.includes(input.kind)) throw new BackgroundJobError('Unsupported job kind.', 'INVALID_JOB');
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
        ...(input.origin.lineageGeneration !== undefined ? { lineageGeneration: input.origin.lineageGeneration } : {}),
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
  if (
    [...sourceReferences(payload)].some(reference =>
      ctx.db
        .prepare('SELECT 1 FROM background_forgotten_sources WHERE owner_did=? AND digest=?')
        .get(owner, ctx.referenceDigest(owner, reference)),
    )
  )
    throw new BackgroundJobError(
      'This source was forgotten. Start a new conversation to save new information.',
      'SOURCE_FORGOTTEN',
      410,
    );
  const hash = createHmac('sha256', ctx.key)
    .update(canonicalJson({ kind: input.kind, input: payload.input, ...(hashOrigin ? { origin: hashOrigin } : {}) }))
    .digest('hex');
  const existing = ctx.db
    .prepare('SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=?')
    .get(owner, key) as JobRow | undefined;
  if (existing) {
    const hashesMatch = (a: string, b: string): boolean => {
      const ab = Buffer.from(a, 'hex');
      const bb = Buffer.from(b, 'hex');
      return ab.byteLength === bb.byteLength && ab.byteLength > 0 && timingSafeEqual(ab, bb);
    };
    if (!hashesMatch(String(existing.request_hash), hash)) {
      let legacyMatch = false;
      if (sanitizedOrigin?.channel === 'mcp' && resolvedLineage !== undefined && existing.kind === input.kind) {
        const existingPayload = ctx.unseal(owner, existing.id, 'payload', existing.payload) as {
          input?: unknown;
          origin?: BackgroundJob['origin'];
        } | null;
        const existingOrigin = existingPayload?.origin;
        const existingLineage = existingOrigin?.lineageGeneration ?? existingOrigin?.grantGeneration;
        if (
          existingOrigin?.channel === 'mcp' &&
          existingOrigin.actorId === sanitizedOrigin.actorId &&
          existingLineage !== undefined &&
          existingLineage === resolvedLineage &&
          canonicalJson(existingPayload?.input ?? null) === canonicalJson(payload.input)
        ) {
          const legacyHashOrigin = {
            channel: 'mcp' as const,
            actorId: existingOrigin.actorId,
            ...(existingOrigin.grantGeneration !== undefined
              ? { grantGeneration: existingOrigin.grantGeneration }
              : {}),
            ...(existingOrigin.lineageGeneration !== undefined
              ? { lineageGeneration: existingOrigin.lineageGeneration }
              : {}),
          };
          const legacyHash = createHmac('sha256', ctx.key)
            .update(
              canonicalJson({ kind: existing.kind, input: existingPayload?.input ?? null, origin: legacyHashOrigin }),
            )
            .digest('hex');
          legacyMatch = hashesMatch(String(existing.request_hash), legacyHash);
        }
      }
      if (!legacyMatch) {
        throw new BackgroundJobError('This request key was already used for different work.', 'JOB_KEY_CONFLICT', 409);
      }
    }
    return existing;
  }
  const count = ctx.db
    .prepare(
      "SELECT count(*) AS n FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')",
    )
    .get(owner) as { n: number };
  if (count.n >= MAX_QUEUED_PER_OWNER)
    throw new BackgroundJobError('Too much work is already pending for this account.', 'JOB_QUOTA', 429);
  const now = ctx.now();
  const availableAt = input.availableAt ?? now;
  if (!Number.isSafeInteger(availableAt) || availableAt < 0)
    throw new BackgroundJobError('Invalid scheduled time.', 'INVALID_JOB');
  const id = `job-${randomUUID()}`;
  ctx.db
    .prepare(`INSERT INTO background_jobs(id,owner_did,kind,idempotency_key,request_hash,payload,status,max_attempts,available_at,created_at,updated_at,parent_job_id)
      VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?)`)
    .run(
      id,
      owner,
      input.kind,
      key,
      hash,
      ctx.seal(owner, id, 'payload', payload),
      maxAttempts,
      availableAt,
      now,
      now,
      input.parentId ?? null,
    );
  if (
    ['assistant.turn', 'capture.records', 'capture.undo', 'conversation.sync', 'memory.propose'].includes(input.kind)
  ) {
    ctx.db
      .prepare(`INSERT INTO background_owner_activity(owner_did,last_activity_at,last_dream_at) VALUES(?,?,0)
        ON CONFLICT(owner_did) DO UPDATE SET last_activity_at=MAX(background_owner_activity.last_activity_at,excluded.last_activity_at)`)
      .run(owner, now);
  }
  const row = ctx.row(owner, id);
  ctx.event(row);
  return row;
}

export function claimJob(
  ctx: JobLedgerContext,
  leaseMs: number,
  kinds: readonly BackgroundJobKind[] = BACKGROUND_JOB_KINDS,
  excludeIds: readonly string[] = [],
  conflictKinds: readonly BackgroundJobKind[] = kinds,
): JobLease | undefined {
  if (!Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) throw new Error('Invalid job lease duration.');
  if (!kinds.length || !conflictKinds.length) return undefined;
  return ctx.transaction(() => {
    const now = ctx.now();
    // An execution that exhausted its budget must not remain running forever.
    const exhausted = ctx.db
      .prepare("SELECT * FROM background_jobs WHERE status='running' AND lease_until<=? AND attempts>=max_attempts")
      .all(now) as JobRow[];
    for (const row of exhausted) {
      ctx.db
        .prepare(
          "UPDATE background_jobs SET status='failed',stage='failed',error=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
        )
        .run(
          ctx.seal(row.owner_did, row.id, 'error', {
            code: 'JOB_ATTEMPTS_EXHAUSTED',
            message: 'Execution was interrupted too many times. Retry this job to continue.',
            retryable: true,
          }),
          now,
          now,
          row.id,
        );
      ctx.event({ ...row, status: 'failed', stage: 'failed' });
    }
    const row = ctx.db
      .prepare(`SELECT j.* FROM background_jobs j WHERE j.kind IN (${kinds.map(() => '?').join(',')})
        ${excludeIds.length ? `AND j.id NOT IN (${excludeIds.map(() => '?').join(',')})` : ''}
        AND ((j.status='queued' AND j.available_at<=?) OR (j.status='running' AND j.lease_until<=?))
        AND j.attempts<j.max_attempts
        AND NOT EXISTS(SELECT 1 FROM background_jobs other WHERE other.owner_did=j.owner_did AND other.id!=j.id AND other.status='running' AND other.lease_until>?
          AND other.kind IN (${conflictKinds.map(() => '?').join(',')}))
        ORDER BY j.available_at,j.created_at,j.rowid LIMIT 1`)
      .get(...kinds, ...excludeIds, now, now, now, ...conflictKinds) as JobRow | undefined;
    if (!row) return undefined;
    const token = randomUUID();
    ctx.db
      .prepare(
        "UPDATE background_jobs SET status='running',stage='starting',attempts=attempts+1,lease_generation=lease_generation+1,lease_token=?,lease_until=?,updated_at=?,error=NULL WHERE id=?",
      )
      .run(token, now + leaseMs, now, row.id);
    const claimed = ctx.row(row.owner_did, row.id);
    ctx.event(claimed);
    return {
      job: ctx.publicJob(claimed),
      ownerDid: row.owner_did,
      token,
      generation: claimed.lease_generation,
      expiresAt: now + leaseMs,
      input: ctx.unseal(row.owner_did, row.id, 'payload', row.payload).input,
      checkpoint: ctx.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint),
    };
  });
}

export function assertJobLease(ctx: JobLedgerContext, lease: JobLease): void {
  const row = ctx.row(lease.ownerDid, lease.job.id);
  if (
    row.status !== 'running' ||
    row.lease_token !== lease.token ||
    row.lease_generation !== lease.generation ||
    row.lease_until <= ctx.now()
  )
    throw new JobLeaseLostError();
}

export function heartbeatJob(ctx: JobLedgerContext, lease: JobLease, leaseMs: number): void {
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    const now = ctx.now();
    ctx.db
      .prepare('UPDATE background_jobs SET lease_until=?,updated_at=? WHERE id=?')
      .run(now + leaseMs, now, lease.job.id);
    lease.expiresAt = now + leaseMs;
  });
}

export function checkpointJob(ctx: JobLedgerContext, lease: JobLease, stage: string, checkpoint: unknown): void {
  if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(stage)) throw new Error('Job stage must be an application-owned identifier.');
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    ctx.db
      .prepare('UPDATE background_jobs SET checkpoint=?,stage=?,updated_at=? WHERE id=?')
      .run(ctx.seal(lease.ownerDid, lease.job.id, 'checkpoint', checkpoint), stage, ctx.now(), lease.job.id);
    lease.checkpoint = checkpoint;
    ctx.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'running', stage });
  });
}

export function completeJob(
  ctx: JobLedgerContext,
  lease: JobLease,
  result: unknown,
  followups: Omit<EnqueueJob, 'ownerDid'>[] = [],
): void {
  if (followups.length > 100) throw new BackgroundJobError('Too many dependent jobs.', 'JOB_FOLLOWUP_LIMIT');
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    const now = ctx.now();
    ctx.db
      .prepare(
        "UPDATE background_jobs SET status='succeeded',stage='completed',result=?,lease_token=NULL,lease_until=NULL,updated_at=?,completed_at=? WHERE id=?",
      )
      .run(ctx.seal(lease.ownerDid, lease.job.id, 'result', result), now, now, lease.job.id);
    ctx.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'succeeded', stage: 'completed' });
    // Atomic outbox: successful completion cannot lose its dependent jobs.
    for (const followup of followups) {
      const input = {
        ...followup,
        ownerDid: lease.ownerDid,
        origin: followup.origin ?? lease.job.origin,
        parentId: lease.job.id,
      };
      try {
        ctx.insert(input);
      } catch (error) {
        if (!(error instanceof BackgroundJobError) || error.code !== 'JOB_QUOTA') throw error;
        const id = createHmac('sha256', ctx.key).update(`${lease.ownerDid}\0${input.idempotencyKey}`).digest('hex');
        const existing = ctx.db.prepare('SELECT payload FROM background_job_outbox WHERE id=?').get(id) as
          | { payload: string }
          | undefined;
        if (
          existing &&
          canonicalJson(ctx.unseal(lease.ownerDid, id, 'followup', existing.payload)) !== canonicalJson(input)
        )
          throw new BackgroundJobError('A dependent job key belongs to different work.', 'JOB_KEY_CONFLICT', 409);
        ctx.db
          .prepare(
            'INSERT OR IGNORE INTO background_job_outbox(id,owner_did,parent_id,payload,created_at) VALUES(?,?,?,?,?)',
          )
          .run(id, lease.ownerDid, lease.job.id, ctx.seal(lease.ownerDid, id, 'followup', input), ctx.now());
      }
    }
  });
}

export function enqueuePendingFollowups(ctx: JobLedgerContext): number {
  return ctx.transaction(() => {
    const rows = ctx.db
      .prepare('SELECT * FROM background_job_outbox ORDER BY created_at,rowid LIMIT 100')
      .all() as JobRow[];
    let count = 0;
    for (const row of rows) {
      let shouldDelete = false;
      try {
        const input = ctx.unseal(row.owner_did, row.id, 'followup', row.payload);
        ctx.insert(input);
        shouldDelete = true;
      } catch (error) {
        if (error instanceof BackgroundJobError && error.code === 'JOB_QUOTA') {
          continue;
        }
        if (error instanceof BackgroundJobError && error.code === 'SOURCE_FORGOTTEN') {
          shouldDelete = true;
        } else {
          // Isolate corrupt or invalid poison rows so other owners' followups never stall.
          shouldDelete = true;
          console.warn(
            JSON.stringify({
              event: 'job_outbox_dropped',
              id: row.id,
              code: error instanceof BackgroundJobError ? error.code : 'CORRUPT_OUTBOX_ROW',
            }),
          );
        }
      }
      if (shouldDelete) {
        ctx.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
        count++;
      }
    }
    return count;
  });
}

export function listActorJobs(
  ctx: JobLedgerContext,
  owner: string,
  actorId: string,
  lineageGeneration?: number,
): string[] {
  const rows = ctx.db
    .prepare(
      "SELECT * FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review','waiting_configuration')",
    )
    .all(owner) as JobRow[];
  return rows
    .filter(row => {
      const origin = ctx.unseal(owner, row.id, 'payload', row.payload).origin;
      if (origin?.actorId !== actorId) return false;
      if (lineageGeneration !== undefined) {
        const jobLineage = origin.lineageGeneration ?? origin.grantGeneration;
        if (jobLineage !== undefined && jobLineage !== lineageGeneration) return false;
      }
      return true;
    })
    .map(row => row.id);
}

export function forgetOwnerSources(ctx: JobLedgerContext, owner: string, references: readonly string[]): string[] {
  return ctx.transaction(() => {
    const targets = new Set(references.filter(Boolean));
    const rows = ctx.db.prepare('SELECT * FROM background_jobs WHERE owner_did=?').all(owner) as JobRow[];
    const decoded = rows.map(row => ({
      row,
      payload: ctx.unseal(owner, row.id, 'payload', row.payload),
      checkpoint: ctx.unseal(owner, row.id, 'checkpoint', row.checkpoint),
      result: ctx.unseal(owner, row.id, 'result', row.result),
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
        // External transcript IDs must also remain suppressed after resync.
        for (const reference of refs) targets.add(reference);
        changed = true;
      }
    }
    for (const { row, payload } of decoded)
      if (forgotten.has(row.id)) {
        ctx.db.prepare('DELETE FROM background_job_steerings WHERE owner_did=? AND job_id=?').run(owner, row.id);
        ctx.db
          .prepare(
            "UPDATE background_jobs SET payload=?,checkpoint=NULL,result=NULL,error=NULL,status='cancelled',stage='forgotten',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
          )
          .run(
            ctx.seal(owner, row.id, 'payload', { title: 'Forgotten work', input: null, origin: payload.origin }),
            ctx.now(),
            ctx.now(),
            row.id,
          );
        ctx.event({ id: row.id, owner_did: owner, status: 'cancelled', stage: 'forgotten' });
      }
    for (const row of ctx.db.prepare('SELECT * FROM background_job_outbox WHERE owner_did=?').all(owner) as JobRow[]) {
      const input = ctx.unseal(owner, row.id, 'followup', row.payload);
      if (forgotten.has(row.parent_id) || [...sourceReferences(input)].some(reference => targets.has(reference)))
        ctx.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
    }
    for (const row of ctx.db.prepare('SELECT * FROM background_schedules WHERE owner_did=?').all(owner) as JobRow[]) {
      if (
        [...sourceReferences(ctx.unseal(owner, row.id, 'schedule', row.payload))].some(reference =>
          targets.has(reference),
        )
      )
        ctx.db.prepare('DELETE FROM background_schedules WHERE id=?').run(row.id);
    }
    for (const reference of targets)
      ctx.db
        .prepare('INSERT OR IGNORE INTO background_forgotten_sources(owner_did,digest) VALUES(?,?)')
        .run(owner, ctx.referenceDigest(owner, reference));
    return [...forgotten];
  });
}

export function discardActorFollowups(ctx: JobLedgerContext, owner: string, actorId: string): void {
  ctx.transaction(() => {
    for (const row of ctx.db.prepare('SELECT * FROM background_job_outbox WHERE owner_did=?').all(owner) as JobRow[]) {
      if (ctx.unseal(owner, row.id, 'followup', row.payload).origin?.actorId === actorId)
        ctx.db.prepare('DELETE FROM background_job_outbox WHERE id=?').run(row.id);
    }
  });
}

export function waitJob(
  ctx: JobLedgerContext,
  lease: JobLease,
  status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
  reason: { code: string; message: string },
  result?: unknown,
): void {
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    let storedResult = result;
    if (
      status === 'waiting_review' &&
      reason.code === 'APP_CLARIFICATION_REQUIRED' &&
      result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      typeof (result as Record<string, unknown>).question === 'string' &&
      !Array.isArray((result as Record<string, unknown>).sharingApprovals) &&
      !(
        typeof (result as Record<string, unknown>).moduleProposal === 'object' &&
        (result as Record<string, unknown>).moduleProposal !== null
      )
    ) {
      const row = ctx.row(lease.ownerDid, lease.job.id);
      const payload = ctx.unseal(lease.ownerDid, lease.job.id, 'payload', row.payload);
      const questionRound =
        (Array.isArray(payload?.input?.clarifications) ? payload.input.clarifications.length : 0) + 1;
      storedResult = { ...(result as Record<string, unknown>), questionRound };
    }
    ctx.db
      .prepare(
        'UPDATE background_jobs SET status=?,stage=?,error=?,result=?,lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=?',
      )
      .run(
        status,
        status,
        ctx.seal(lease.ownerDid, lease.job.id, 'error', reason),
        storedResult === undefined ? null : ctx.seal(lease.ownerDid, lease.job.id, 'result', storedResult),
        ctx.now(),
        lease.job.id,
      );
    ctx.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage: status });
  });
}

export function requeueInterruptedJob(ctx: JobLedgerContext, lease: JobLease): void {
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    const now = ctx.now();
    ctx.db
      .prepare(
        "UPDATE background_jobs SET status='queued',stage='interrupted',attempts=MAX(0,attempts-1),lease_token=NULL,lease_until=NULL,available_at=?,updated_at=? WHERE id=?",
      )
      .run(now, now, lease.job.id);
    ctx.event({ id: lease.job.id, owner_did: lease.ownerDid, status: 'queued', stage: 'interrupted' });
  });
}

export function failJob(
  ctx: JobLedgerContext,
  lease: JobLease,
  error: { code: string; message: string },
  options: { retryable?: boolean; delayMs?: number } = {},
): void {
  ctx.transaction(() => {
    assertJobLease(ctx, lease);
    const row = ctx.row(lease.ownerDid, lease.job.id);
    const isRetryable = options.retryable !== false;
    const retry = isRetryable && row.attempts < row.max_attempts;
    const status = retry ? 'queued' : 'failed';
    const now = ctx.now();
    const delay = Math.max(0, Math.min(300_000, options.delayMs ?? 1000 * 2 ** (row.attempts - 1)));
    const storedError = { code: error.code, message: error.message, retryable: isRetryable };
    ctx.db
      .prepare(
        'UPDATE background_jobs SET status=?,stage=?,error=?,lease_token=NULL,lease_until=NULL,available_at=?,updated_at=?,completed_at=? WHERE id=?',
      )
      .run(
        status,
        retry ? 'retrying' : 'failed',
        ctx.seal(lease.ownerDid, lease.job.id, 'error', storedError),
        now + delay,
        now,
        retry ? null : now,
        lease.job.id,
      );
    ctx.event({ id: lease.job.id, owner_did: lease.ownerDid, status, stage: retry ? 'retrying' : 'failed' });
  });
}
