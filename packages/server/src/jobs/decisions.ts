import { randomUUID } from 'node:crypto';
import type { BackgroundJob, JobSteeringNote, TurnPlanPreview, TurnPlanStep } from '@briand/shared/background-jobs';
import { detectCredentialLeak } from '@briand/shared/memory';
import type { ModuleOverlapDraft } from '@briand/shared/module-decision';
import { MODULE_PROPOSAL_WAIT_CODE, type ModuleProposalCheckpoint } from '@briand/shared/module-proposal';
import { assertJobLease } from './queue.js';
import { BackgroundJobError, boundedText, iso, type JobLease, type JobLedgerContext, type JobRow } from './types.js';

export function retryFailedJob(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
  options: { expectedAttempt: number; idempotencyKey: string },
): { job: BackgroundJob; retried: boolean; replayed: boolean } {
  if (!Number.isInteger(options.expectedAttempt) || options.expectedAttempt < 1) {
    throw new BackgroundJobError('Provide expectedAttempt >= 1.', 'INVALID_RETRY', 400);
  }
  const retryKey = boundedText(options.idempotencyKey, 'retry idempotencyKey', 240);
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    const priorKey = ctx.db
      .prepare('SELECT attempt FROM background_job_retry_keys WHERE owner_did=? AND job_id=? AND retry_key=?')
      .get(owner, id, retryKey) as { attempt: number } | undefined;
    if (priorKey) {
      if (
        priorKey.attempt !== options.expectedAttempt ||
        (row.status === 'failed' && row.attempts > priorKey.attempt)
      ) {
        throw new BackgroundJobError(
          'This retry key was already used for an earlier failure and cannot retry a later attempt.',
          'RETRY_KEY_ALREADY_USED',
          409,
        );
      }
      return { job: ctx.get(owner, id), retried: false, replayed: true };
    }
    if (row.status !== 'failed') {
      throw new BackgroundJobError(
        row.status.startsWith('waiting_')
          ? 'This job is waiting for an owner or operator decision and cannot be retried directly.'
          : 'Only failed jobs can be retried.',
        'JOB_NOT_RETRYABLE',
        409,
      );
    }
    const storedError = row.error
      ? (ctx.unseal(owner, id, 'error', row.error) as { code?: string; message?: string; retryable?: boolean })
      : undefined;
    if (storedError?.retryable !== true) {
      throw new BackgroundJobError(
        'This failure is not safely retryable. Start a corrected request instead.',
        'JOB_NOT_RETRYABLE',
        409,
      );
    }
    if (row.attempts !== options.expectedAttempt) {
      throw new BackgroundJobError(
        `Expected attempt ${options.expectedAttempt}, but the job is at attempt ${row.attempts}.`,
        'STALE_RETRY_ATTEMPT',
        409,
      );
    }
    const now = ctx.now();
    ctx.db
      .prepare('INSERT INTO background_job_retry_keys(owner_did,job_id,retry_key,attempt,created_at) VALUES(?,?,?,?,?)')
      .run(owner, id, retryKey, row.attempts, now);
    ctx.db
      .prepare(
        "UPDATE background_jobs SET status='queued',stage='retrying',error=NULL,completed_at=NULL,max_attempts=attempts+1,available_at=?,updated_at=? WHERE id=?",
      )
      .run(now, now, id);
    ctx.event({ id, owner_did: owner, status: 'queued', stage: 'retrying' });
    return { job: ctx.get(owner, id), retried: true, replayed: false };
  });
}

export function resumeJob(ctx: JobLedgerContext, owner: string, id: string): BackgroundJob {
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    if (!['waiting_permission', 'waiting_review', 'waiting_configuration', 'failed'].includes(row.status))
      throw new BackgroundJobError('This job cannot be resumed.', 'JOB_NOT_WAITING', 409);
    ctx.db
      .prepare(
        "UPDATE background_jobs SET status='queued',stage='queued',error=NULL,result=NULL,completed_at=NULL,max_attempts=attempts+3,available_at=?,updated_at=? WHERE id=?",
      )
      .run(ctx.now(), ctx.now(), id);
    ctx.event({ id, owner_did: owner, status: 'queued', stage: 'queued' });
    return ctx.get(owner, id);
  });
}

export function answerJob(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
  answer: string,
  approveSharingOrOptions:
    | boolean
    | { approveSharing?: boolean; expectedRound?: number; expectedQuestion?: string } = false,
): BackgroundJob {
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 4000)
    throw new BackgroundJobError('Provide a short answer.', 'INVALID_JOB_ANSWER');
  const opts =
    typeof approveSharingOrOptions === 'boolean'
      ? { approveSharing: approveSharingOrOptions }
      : approveSharingOrOptions;
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    const error = ctx.unseal(owner, id, 'error', row.error);
    if (row.kind !== 'apps.build' || row.status !== 'waiting_review' || error?.code !== 'APP_CLARIFICATION_REQUIRED')
      throw new BackgroundJobError('This job is not waiting for an app decision.', 'JOB_NOT_WAITING', 409);
    const payload = ctx.unseal(owner, id, 'payload', row.payload);
    const result = ctx.unseal(owner, id, 'result', row.result);
    const currentRound = (Array.isArray(payload.input.clarifications) ? payload.input.clarifications.length : 0) + 1;
    if (opts.expectedRound !== undefined && opts.expectedRound !== currentRound) {
      throw new BackgroundJobError(
        'This clarification was already answered or replaced by a newer question.',
        'STALE_JOB_QUESTION',
        409,
      );
    }
    if (
      opts.expectedQuestion !== undefined &&
      typeof result?.question === 'string' &&
      result.question.trim() !== opts.expectedQuestion.trim()
    ) {
      throw new BackgroundJobError(
        'This clarification no longer matches the active question.',
        'STALE_JOB_QUESTION',
        409,
      );
    }
    const answers = [...(payload.input.clarifications ?? []), answer.trim()];
    if (answers.length > 10)
      throw new BackgroundJobError('Start a revised app request to continue.', 'JOB_ANSWER_LIMIT');
    payload.input.clarifications = answers;
    if (opts.approveSharing && Array.isArray(result?.sharingApprovals))
      payload.input.approvedSourceBindings = [
        ...new Set([...(payload.input.approvedSourceBindings ?? []), ...result.sharingApprovals]),
      ];
    ctx.db
      .prepare(
        "UPDATE background_jobs SET payload=?,status='queued',stage='queued',error=NULL,result=NULL,completed_at=NULL,max_attempts=attempts+3,available_at=?,updated_at=? WHERE id=?",
      )
      .run(ctx.seal(owner, id, 'payload', payload), ctx.now(), ctx.now(), id);
    ctx.event({ id, owner_did: owner, status: 'queued', stage: 'queued' });
    return ctx.get(owner, id);
  });
}

export function listJobSteerings(ctx: JobLedgerContext, owner: string, jobId: string): JobSteeringNote[] {
  const rows = ctx.db
    .prepare(
      'SELECT id, payload, applied_at, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? ORDER BY created_at ASC, rowid ASC LIMIT 10',
    )
    .all(owner, jobId) as Array<{ id: string; payload: string; applied_at: number | null; created_at: number }>;
  return rows.map(row => {
    const decoded = ctx.unseal(owner, jobId, 'steering', row.payload) as { text?: unknown } | undefined;
    const appliedAt = row.applied_at !== null && row.applied_at !== undefined ? iso(Number(row.applied_at)) : undefined;
    return {
      id: row.id,
      text: typeof decoded?.text === 'string' ? decoded.text : '',
      status: appliedAt ? 'applied' : 'queued',
      createdAt: iso(Number(row.created_at)),
      ...(appliedAt ? { appliedAt } : {}),
    };
  });
}

export function addJobSteering(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
  rawText: string,
): { job: BackgroundJob; steering: JobSteeringNote } {
  if (typeof rawText !== 'string')
    throw new BackgroundJobError('Provide a short steering note.', 'INVALID_STEERING', 400);
  const text = rawText.trim();
  if (!text || text.length > 1500) {
    throw new BackgroundJobError('Steering notes must be between 1 and 1,500 characters.', 'INVALID_STEERING', 400);
  }
  if (detectCredentialLeak(text).leaked) {
    throw new BackgroundJobError(
      'Do not put passwords, API keys, or secrets in a steering note.',
      'INVALID_STEERING',
      400,
    );
  }
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    if (
      (row.kind !== 'assistant.turn' && row.kind !== 'apps.build') ||
      !['queued', 'running', 'waiting_review', 'waiting_permission'].includes(row.status)
    ) {
      throw new BackgroundJobError('This job cannot accept steering right now.', 'JOB_NOT_STEERABLE', 409);
    }
    const existingCount = Number(
      (
        ctx.db
          .prepare('SELECT COUNT(*) AS n FROM background_job_steerings WHERE owner_did=? AND job_id=?')
          .get(owner, id) as { n: number }
      ).n,
    );
    if (existingCount >= 10) {
      throw new BackgroundJobError('This job already has the maximum of 10 steering notes.', 'JOB_STEERING_LIMIT', 400);
    }
    const now = ctx.now();
    const steeringId = `steer-${randomUUID()}`;
    ctx.db
      .prepare(
        'INSERT INTO background_job_steerings(id, job_id, owner_did, payload, applied_at, created_at) VALUES(?,?,?,?,NULL,?)',
      )
      .run(steeringId, id, owner, ctx.seal(owner, id, 'steering', { text }), now);
    ctx.changes.emit(owner, id);
    const steering: JobSteeringNote = { id: steeringId, text, status: 'queued', createdAt: iso(now) };
    return { job: ctx.publicJob(ctx.row(owner, id)), steering };
  });
}

export function consumeJobSteerings(
  ctx: JobLedgerContext,
  lease: JobLease,
): Array<{ id: string; text: string; createdAt: string }> {
  return ctx.transaction(() => {
    assertJobLease(ctx, lease);
    const rows = ctx.db
      .prepare(
        'SELECT id, payload, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? AND applied_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 10',
      )
      .all(lease.ownerDid, lease.job.id) as Array<{ id: string; payload: string; created_at: number }>;
    if (!rows.length) return [];
    const now = ctx.now();
    const update = ctx.db.prepare(
      'UPDATE background_job_steerings SET applied_at=? WHERE owner_did=? AND job_id=? AND id=?',
    );
    const consumed: Array<{ id: string; text: string; createdAt: string }> = [];
    for (const row of rows) {
      const decoded = ctx.unseal(lease.ownerDid, lease.job.id, 'steering', row.payload) as
        | { text?: unknown }
        | undefined;
      update.run(now, lease.ownerDid, lease.job.id, row.id);
      if (typeof decoded?.text === 'string' && decoded.text.trim()) {
        consumed.push({ id: row.id, text: decoded.text.trim(), createdAt: iso(Number(row.created_at)) });
      }
    }
    ctx.changes.emit(lease.ownerDid, lease.job.id);
    return consumed;
  });
}

export function decideJobPlan(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
  decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
): BackgroundJob {
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    const storedError = row.error ? ctx.unseal(owner, id, 'error', row.error) : undefined;
    if (row.kind !== 'assistant.turn' || row.status !== 'waiting_review' || storedError?.code !== 'TURN_PLAN_PREVIEW') {
      throw new BackgroundJobError('This job is not waiting for plan review.', 'JOB_NOT_WAITING', 409);
    }
    const checkpoint = (row.checkpoint ? ctx.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
      string,
      unknown
    >;
    const currentPlan = checkpoint.plan as TurnPlanPreview | undefined;
    if (!currentPlan || currentPlan.status !== 'pending') {
      throw new BackgroundJobError('This plan was already decided.', 'STALE_TURN_PLAN', 409);
    }
    let nextPlan: TurnPlanPreview;
    if (decision.action === 'skip') {
      nextPlan = { ...currentPlan, status: 'skipped' };
    } else {
      const rawSteps = decision.steps ?? currentPlan.steps;
      if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) {
        throw new BackgroundJobError('Provide between 1 and 8 plan steps.', 'INVALID_PLAN', 400);
      }
      const seenIds = new Set<string>();
      const cleanSteps: TurnPlanStep[] = [];
      for (let idx = 0; idx < rawSteps.length; idx++) {
        const item = rawSteps[idx];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new BackgroundJobError('Invalid plan step.', 'INVALID_PLAN', 400);
        }
        const stepId =
          typeof item.id === 'string' && item.id.trim() && item.id.length <= 64 ? item.id.trim() : `step-${idx + 1}`;
        if (seenIds.has(stepId)) {
          throw new BackgroundJobError('Duplicate plan step ID.', 'INVALID_PLAN', 400);
        }
        seenIds.add(stepId);
        const title = typeof item.title === 'string' ? item.title.trim() : '';
        if (!title || title.length > 160) {
          throw new BackgroundJobError('Each plan step needs a short title (1–160 characters).', 'INVALID_PLAN', 400);
        }
        const detail =
          typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim().slice(0, 240) : undefined;
        if (typeof item.enabled !== 'boolean') {
          throw new BackgroundJobError('Each plan step must specify whether it is enabled.', 'INVALID_PLAN', 400);
        }
        if (detectCredentialLeak(title).leaked || (detail && detectCredentialLeak(detail).leaked)) {
          throw new BackgroundJobError(
            'Do not put passwords, API keys, or secrets in plan steps.',
            'INVALID_PLAN',
            400,
          );
        }
        cleanSteps.push({ id: stepId, title, ...(detail ? { detail } : {}), enabled: item.enabled });
      }
      if (!cleanSteps.some(step => step.enabled)) {
        throw new BackgroundJobError('Keep at least one step enabled before running the plan.', 'INVALID_PLAN', 400);
      }
      let userNote: string | undefined;
      if (decision.userNote !== undefined) {
        if (typeof decision.userNote !== 'string' || decision.userNote.length > 800) {
          throw new BackgroundJobError('Plan note must be 800 characters or fewer.', 'INVALID_PLAN', 400);
        }
        const trimmedNote = decision.userNote.trim();
        if (trimmedNote) {
          if (detectCredentialLeak(trimmedNote).leaked) {
            throw new BackgroundJobError(
              'Do not put passwords, API keys, or secrets in plan notes.',
              'INVALID_PLAN',
              400,
            );
          }
          userNote = trimmedNote;
        }
      }
      nextPlan = {
        summary: currentPlan.summary,
        steps: cleanSteps,
        status: 'approved',
        ...(userNote ? { userNote } : {}),
      };
    }
    const nextCheckpoint = { ...checkpoint, plan: nextPlan };
    const now = ctx.now();
    ctx.db
      .prepare(
        "UPDATE background_jobs SET checkpoint=?, status='queued', stage='plan_approved', error=NULL, result=NULL, completed_at=NULL, max_attempts=attempts+3, available_at=?, updated_at=? WHERE id=?",
      )
      .run(ctx.seal(owner, id, 'checkpoint', nextCheckpoint), now, now, id);
    ctx.event({ id, owner_did: owner, status: 'queued', stage: 'plan_approved' });
    return ctx.get(owner, id);
  });
}

export function getModuleProposalCheckpoint(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
): { job: BackgroundJob; proposal?: ModuleProposalCheckpoint } {
  const row = ctx.row(owner, id);
  const checkpoint = row.checkpoint ? ctx.unseal(owner, id, 'checkpoint', row.checkpoint) : undefined;
  const proposal =
    checkpoint && typeof checkpoint === 'object'
      ? (checkpoint as { moduleProposal?: ModuleProposalCheckpoint }).moduleProposal
      : undefined;
  return { job: ctx.publicJob(row), ...(proposal ? { proposal } : {}) };
}

export function listActiveModuleProposalDrafts(ctx: JobLedgerContext, owner: string): ModuleOverlapDraft[] {
  const rows = ctx.db
    .prepare(
      "SELECT * FROM background_jobs WHERE owner_did=? AND status IN ('queued','running','waiting_permission','waiting_review')",
    )
    .all(owner) as JobRow[];
  const drafts: ModuleOverlapDraft[] = [];
  for (const row of rows) {
    if (!row.checkpoint) continue;
    try {
      const checkpoint = ctx.unseal(owner, row.id, 'checkpoint', row.checkpoint);
      const proposal =
        checkpoint && typeof checkpoint === 'object'
          ? (checkpoint as { moduleProposal?: ModuleProposalCheckpoint }).moduleProposal
          : undefined;
      if (!proposal || proposal.status === 'cancelled' || proposal.status === 'use_existing') continue;
      drafts.push({
        proposalId: proposal.proposalId,
        moduleUri: proposal.bundle.definition.module,
        title: proposal.draft.title,
        purpose: proposal.draft.purpose,
        paths: proposal.draft.types.map(t => ({
          name: t.name,
          oneRecord: t.oneRecord,
          identity: t.identity,
          fields: t.fields.map(f => f.name),
          units: t.fields.map(f => f.unit).filter((u): u is string => Boolean(u)),
        })),
      });
    } catch {
      /* Ignore unreadable checkpoints */
    }
  }
  return drafts;
}

export function decideModuleProposal(
  ctx: JobLedgerContext,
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
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    const checkpoint = (row.checkpoint ? ctx.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
      string,
      unknown
    >;
    const current = checkpoint.moduleProposal as ModuleProposalCheckpoint | undefined;
    if (!current) {
      throw new BackgroundJobError('This job has no pending collection proposal.', 'PROPOSAL_NOT_FOUND', 404);
    }
    if (
      transition.idempotentIfAlreadyImported &&
      current.proposalId === expected.proposalId &&
      current.revision === expected.revision &&
      current.contractHash === expected.contractHash &&
      current.status === 'imported' &&
      (row.status === 'waiting_permission' ||
        row.status === 'queued' ||
        row.status === 'running' ||
        row.status === 'succeeded')
    ) {
      return ctx.publicJob(row);
    }
    if (
      transition.idempotentIfAlreadyImporting &&
      row.status === 'waiting_review' &&
      current.status === 'importing' &&
      current.proposalId === expected.proposalId &&
      current.revision === expected.revision &&
      current.proposalHash === expected.proposalHash &&
      current.contractHash === expected.contractHash
    ) {
      return ctx.publicJob(row);
    }
    const allowedStatuses = transition.allowedCurrentStatuses ?? ['pending'];
    const currentError = row.error ? ctx.unseal(owner, id, 'error', row.error) : undefined;
    if (
      row.status === 'waiting_review' &&
      currentError?.code === MODULE_PROPOSAL_WAIT_CODE &&
      current.status === 'importing' &&
      !allowedStatuses.includes('importing')
    ) {
      throw new BackgroundJobError(
        'An import of this private collection is already in progress. Finish or resume the reserved import before changing it.',
        'PROPOSAL_IMPORT_IN_PROGRESS',
        409,
      );
    }
    if (
      row.status !== 'waiting_review' ||
      currentError?.code !== MODULE_PROPOSAL_WAIT_CODE ||
      !allowedStatuses.includes(current.status) ||
      current.proposalId !== expected.proposalId ||
      current.revision !== expected.revision ||
      current.proposalHash !== expected.proposalHash ||
      current.contractHash !== expected.contractHash
    ) {
      throw new BackgroundJobError(
        'This collection proposal has changed or was already decided. Reload its current state.',
        'PROPOSAL_STALE',
        409,
      );
    }
    const nextCheckpoint = { ...checkpoint, moduleProposal: transition.nextProposal };
    const now = ctx.now();
    const completedAt = transition.nextStatus === 'cancelled' ? now : null;
    const bumpAttempts = transition.nextStatus === 'queued' ? 'attempts+3' : 'max_attempts';
    ctx.db
      .prepare(
        `UPDATE background_jobs
           SET checkpoint=?, status=?, stage=?, error=?, result=?, lease_token=NULL, lease_until=NULL,
               lease_generation=lease_generation+1, max_attempts=${bumpAttempts}, available_at=?, updated_at=?, completed_at=?
         WHERE id=?`,
      )
      .run(
        ctx.seal(owner, id, 'checkpoint', nextCheckpoint),
        transition.nextStatus,
        transition.nextStage,
        transition.nextError === null ? null : ctx.seal(owner, id, 'error', transition.nextError),
        transition.nextResult === undefined || transition.nextResult === null
          ? null
          : ctx.seal(owner, id, 'result', transition.nextResult),
        now,
        now,
        completedAt,
        id,
      );
    ctx.event({ id, owner_did: owner, status: transition.nextStatus, stage: transition.nextStage });
    return ctx.get(owner, id);
  });
}

export function cancelJob(ctx: JobLedgerContext, owner: string, id: string): BackgroundJob {
  return ctx.transaction(() => {
    const row = ctx.row(owner, id);
    if (['succeeded', 'failed', 'cancelled'].includes(row.status)) return ctx.publicJob(row);
    const checkpoint = row.checkpoint
      ? (ctx.unseal(owner, id, 'checkpoint', row.checkpoint) as Record<string, unknown>)
      : undefined;
    const rawProposal = checkpoint?.moduleProposal;
    const proposal =
      rawProposal && typeof rawProposal === 'object' && !Array.isArray(rawProposal)
        ? (rawProposal as unknown as ModuleProposalCheckpoint)
        : undefined;
    if (proposal?.status === 'importing') {
      throw new BackgroundJobError(
        'An import of this private collection is already in progress. Wait for it to finish or resume the reserved import before cancelling.',
        'PROPOSAL_IMPORT_IN_PROGRESS',
        409,
      );
    }
    const now = ctx.now();
    let nextCheckpointBlob = row.checkpoint;
    if (checkpoint && proposal) {
      const scrubbedProposal: ModuleProposalCheckpoint = {
        ...proposal,
        stagedRows: undefined,
        status: 'cancelled',
        summary: { ...proposal.summary, status: 'cancelled', updatedAt: new Date(now).toISOString() },
        updatedAt: new Date(now).toISOString(),
      };
      nextCheckpointBlob = ctx.seal(owner, id, 'checkpoint', { ...checkpoint, moduleProposal: scrubbedProposal });
    }
    ctx.db
      .prepare(
        "UPDATE background_jobs SET checkpoint=?,status='cancelled',stage='cancelled',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
      )
      .run(nextCheckpointBlob, now, now, id);
    ctx.event({ id, owner_did: owner, status: 'cancelled', stage: 'cancelled' });
    return ctx.get(owner, id);
  });
}
