import { randomUUID } from 'node:crypto';
import type { BackgroundJob, JobSteeringNote, TurnPlanPreview, TurnPlanStep } from '@briand/shared/background-jobs';
import { detectCredentialLeak } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import { BackgroundJobQueue } from './queue.js';
import { BackgroundJobError, boundedText, iso, type JobLease } from './types.js';

function badPlan(message: string): never {
  throw new BackgroundJobError(message, 'INVALID_PLAN', 400);
}

export function validateSteeringText(rawText: unknown): string {
  if (typeof rawText !== 'string') {
    throw new BackgroundJobError('Provide a short steering note.', 'INVALID_STEERING', 400);
  }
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
  return text;
}

export function validateTurnPlanSteps(rawSteps: unknown): TurnPlanStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 8) {
    badPlan('Provide between 1 and 8 plan steps.');
  }
  const seenIds = new Set<string>();
  const cleanSteps: TurnPlanStep[] = rawSteps.map((item, idx) => {
    if (!isRecord(item)) badPlan('Invalid plan step.');
    const stepId =
      typeof item.id === 'string' && item.id.trim() && item.id.length <= 64 ? item.id.trim() : `step-${idx + 1}`;
    if (seenIds.has(stepId)) badPlan('Duplicate plan step ID.');
    seenIds.add(stepId);
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title || title.length > 160) badPlan('Each plan step needs a short title (1–160 characters).');
    if (item.detail !== undefined && typeof item.detail !== 'string') badPlan('Invalid plan step.');
    const detail = typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim().slice(0, 240) : undefined;
    if (typeof item.enabled !== 'boolean') badPlan('Each plan step must specify whether it is enabled.');
    if (detectCredentialLeak(title).leaked || (detail && detectCredentialLeak(detail).leaked)) {
      badPlan('Do not put passwords, API keys, or secrets in plan steps.');
    }
    return { id: stepId, title, ...(detail ? { detail } : {}), enabled: item.enabled };
  });
  if (!cleanSteps.some(step => step.enabled)) badPlan('Keep at least one step enabled before running the plan.');
  return cleanSteps;
}

export function validateTurnPlanDecision(decision: unknown): {
  action: 'approve' | 'skip';
  steps?: TurnPlanStep[];
  userNote?: string;
} {
  if (!isRecord(decision) || (decision.action !== 'approve' && decision.action !== 'skip')) {
    badPlan('Choose whether to approve or skip this plan.');
  }
  if (decision.action === 'skip') return { action: 'skip' };
  const steps = decision.steps !== undefined ? validateTurnPlanSteps(decision.steps) : undefined;
  let userNote: string | undefined;
  if (decision.userNote !== undefined) {
    if (typeof decision.userNote !== 'string' || decision.userNote.length > 800) {
      badPlan('Plan note must be 800 characters or fewer.');
    }
    const trimmedNote = decision.userNote.trim();
    if (trimmedNote) {
      if (detectCredentialLeak(trimmedNote).leaked) {
        badPlan('Do not put passwords, API keys, or secrets in plan notes.');
      }
      userNote = trimmedNote;
    }
  }
  return { action: 'approve', ...(steps ? { steps } : {}), ...(userNote ? { userNote } : {}) };
}

export class BackgroundJobDecisions extends BackgroundJobQueue {
  private requeue(
    owner: string,
    id: string,
    stage: string,
    extra?: { column: 'payload' | 'checkpoint'; value: unknown },
  ): BackgroundJob {
    const now = this.now();
    const setExtra = extra ? `${extra.column}=?,` : '';
    const params = extra
      ? [this.seal(owner, id, extra.column, extra.value), stage, now, now, id]
      : [stage, now, now, id];
    this.db
      .prepare(
        `UPDATE background_jobs SET ${setExtra}status='queued',stage=?,error=NULL,result=NULL,completed_at=NULL,max_attempts=attempts+3,available_at=?,updated_at=? WHERE id=?`,
      )
      .run(...params);
    this.event({ id, owner_did: owner, status: 'queued', stage });
    return this.get(owner, id);
  }

  retryFailed(
    owner: string,
    id: string,
    options: { expectedAttempt: number; idempotencyKey: string },
  ): { job: BackgroundJob; retried: boolean; replayed: boolean } {
    if (!Number.isInteger(options.expectedAttempt) || options.expectedAttempt < 1) {
      throw new BackgroundJobError('Provide expectedAttempt >= 1.', 'INVALID_RETRY', 400);
    }
    const retryKey = boundedText(options.idempotencyKey, 'retry idempotencyKey', 240);
    return this.tx(() => {
      const row = this.row(owner, id);
      const priorKey = this.db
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
        return { job: this.get(owner, id), retried: false, replayed: true };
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
        ? (this.unseal(owner, id, 'error', row.error) as { retryable?: boolean })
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
      const now = this.now();
      this.db
        .prepare(
          'INSERT INTO background_job_retry_keys(owner_did,job_id,retry_key,attempt,created_at) VALUES(?,?,?,?,?)',
        )
        .run(owner, id, retryKey, row.attempts, now);
      this.db
        .prepare(
          "UPDATE background_jobs SET status='queued',stage='retrying',error=NULL,completed_at=NULL,max_attempts=attempts+1,available_at=?,updated_at=? WHERE id=?",
        )
        .run(now, now, id);
      this.event({ id, owner_did: owner, status: 'queued', stage: 'retrying' });
      return { job: this.get(owner, id), retried: true, replayed: false };
    });
  }

  resume(owner: string, id: string): BackgroundJob {
    return this.tx(() => {
      const row = this.row(owner, id);
      if (!['waiting_permission', 'waiting_review', 'waiting_configuration', 'failed'].includes(row.status)) {
        throw new BackgroundJobError('This job cannot be resumed.', 'JOB_NOT_WAITING', 409);
      }
      return this.requeue(owner, id, 'queued');
    });
  }

  answer(
    owner: string,
    id: string,
    answer: string,
    approveSharingOrOptions:
      | boolean
      | { approveSharing?: boolean; expectedRound?: number; expectedQuestion?: string } = false,
  ): BackgroundJob {
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 4000) {
      throw new BackgroundJobError('Provide a short answer.', 'INVALID_JOB_ANSWER');
    }
    const opts =
      typeof approveSharingOrOptions === 'boolean'
        ? { approveSharing: approveSharingOrOptions }
        : approveSharingOrOptions;
    return this.tx(() => {
      const row = this.row(owner, id);
      const error = this.unseal(owner, id, 'error', row.error);
      if (
        row.kind !== 'apps.build' ||
        row.status !== 'waiting_review' ||
        error?.code !== 'APP_CLARIFICATION_REQUIRED'
      ) {
        throw new BackgroundJobError('This job is not waiting for an app decision.', 'JOB_NOT_WAITING', 409);
      }
      const payload = this.unseal(owner, id, 'payload', row.payload);
      const result = this.unseal(owner, id, 'result', row.result);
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
      if (answers.length > 10) {
        throw new BackgroundJobError('Start a revised app request to continue.', 'JOB_ANSWER_LIMIT');
      }
      payload.input.clarifications = answers;
      if (opts.approveSharing && Array.isArray(result?.sharingApprovals)) {
        payload.input.approvedSourceBindings = [
          ...new Set([...(payload.input.approvedSourceBindings ?? []), ...result.sharingApprovals]),
        ];
      }
      return this.requeue(owner, id, 'queued', { column: 'payload', value: payload });
    });
  }

  addSteering(owner: string, id: string, rawText: string): { job: BackgroundJob; steering: JobSteeringNote } {
    const text = validateSteeringText(rawText);
    return this.tx(() => {
      const row = this.row(owner, id);
      if (
        (row.kind !== 'assistant.turn' && row.kind !== 'apps.build') ||
        !['queued', 'running', 'waiting_review', 'waiting_permission'].includes(row.status)
      ) {
        throw new BackgroundJobError('This job cannot accept steering right now.', 'JOB_NOT_STEERABLE', 409);
      }
      const existingCount = Number(
        (
          this.db
            .prepare('SELECT COUNT(*) AS n FROM background_job_steerings WHERE owner_did=? AND job_id=?')
            .get(owner, id) as { n: number }
        ).n,
      );
      if (existingCount >= 10) {
        throw new BackgroundJobError(
          'This job already has the maximum of 10 steering notes.',
          'JOB_STEERING_LIMIT',
          400,
        );
      }
      const now = this.now();
      const steeringId = `steer-${randomUUID()}`;
      this.db
        .prepare(
          'INSERT INTO background_job_steerings(id, job_id, owner_did, payload, applied_at, created_at) VALUES(?,?,?,?,NULL,?)',
        )
        .run(steeringId, id, owner, this.seal(owner, id, 'steering', { text }), now);
      this.emitChange(owner, id);
      return {
        job: this.publicJob(this.row(owner, id)),
        steering: { id: steeringId, text, status: 'queued', createdAt: iso(now) },
      };
    });
  }

  consumeSteerings(lease: JobLease): Array<{ id: string; text: string; createdAt: string }> {
    return this.tx(() => {
      this.assertLease(lease);
      const rows = this.db
        .prepare(
          'SELECT id, payload, created_at FROM background_job_steerings WHERE owner_did=? AND job_id=? AND applied_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT 10',
        )
        .all(lease.ownerDid, lease.job.id) as Array<{ id: string; payload: string; created_at: number }>;
      if (!rows.length) return [];
      const now = this.now();
      const update = this.db.prepare(
        'UPDATE background_job_steerings SET applied_at=? WHERE owner_did=? AND job_id=? AND id=?',
      );
      const consumed: Array<{ id: string; text: string; createdAt: string }> = [];
      for (const row of rows) {
        const decoded = this.unseal(lease.ownerDid, lease.job.id, 'steering', row.payload) as
          | { text?: unknown }
          | undefined;
        update.run(now, lease.ownerDid, lease.job.id, row.id);
        if (typeof decoded?.text === 'string' && decoded.text.trim()) {
          consumed.push({ id: row.id, text: decoded.text.trim(), createdAt: iso(Number(row.created_at)) });
        }
      }
      this.emitChange(lease.ownerDid, lease.job.id);
      return consumed;
    });
  }

  decidePlan(
    owner: string,
    id: string,
    decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
  ): BackgroundJob {
    return this.tx(() => {
      const row = this.row(owner, id);
      const storedError = row.error ? this.unseal(owner, id, 'error', row.error) : undefined;
      if (
        row.kind !== 'assistant.turn' ||
        row.status !== 'waiting_review' ||
        storedError?.code !== 'TURN_PLAN_PREVIEW'
      ) {
        throw new BackgroundJobError('This job is not waiting for plan review.', 'JOB_NOT_WAITING', 409);
      }
      const checkpoint = (row.checkpoint ? this.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
        string,
        unknown
      >;
      const currentPlan = checkpoint.plan as TurnPlanPreview | undefined;
      if (!currentPlan || currentPlan.status !== 'pending') {
        throw new BackgroundJobError('This plan was already decided.', 'STALE_TURN_PLAN', 409);
      }
      const validated = validateTurnPlanDecision(decision);
      const nextPlan: TurnPlanPreview =
        validated.action === 'skip'
          ? { ...currentPlan, status: 'skipped' }
          : {
              summary: currentPlan.summary,
              steps: validated.steps ?? validateTurnPlanSteps(currentPlan.steps),
              status: 'approved',
              ...(validated.userNote ? { userNote: validated.userNote } : {}),
            };
      return this.requeue(owner, id, 'plan_approved', {
        column: 'checkpoint',
        value: { ...checkpoint, plan: nextPlan },
      });
    });
  }

  cancel(owner: string, id: string): BackgroundJob {
    return this.tx(() => {
      const row = this.row(owner, id);
      if (['succeeded', 'failed', 'cancelled'].includes(row.status)) return this.publicJob(row);
      const now = this.now();
      this.db
        .prepare(
          "UPDATE background_jobs SET status='cancelled',stage='cancelled',lease_token=NULL,lease_until=NULL,lease_generation=lease_generation+1,updated_at=?,completed_at=? WHERE id=?",
        )
        .run(now, now, id);
      this.event({ id, owner_did: owner, status: 'cancelled', stage: 'cancelled' });
      return this.get(owner, id);
    });
  }
}
