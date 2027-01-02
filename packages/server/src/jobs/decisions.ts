import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { BackgroundJob, JobSteeringNote, TurnPlanPreview, TurnPlanStep } from '@briand/shared/background-jobs';
import {
  EXTERNAL_MEDIA_MAX_PROMPT_CHARS,
  EXTERNAL_MEDIA_SUBMIT_DEADLINE_TTL_MS,
  ExternalMediaCatalogError,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  projectPendingMedia,
  quoteExternalMedia,
  sanitizeMediaFilename,
  stableExternalMediaJson,
  verifyExternalMediaQuoteBinding,
  type PendingMediaCheckpoint,
  type PendingMediaDecision,
  type PendingMediaProjection,
} from '@briand/shared/external-media';
import { detectCredentialLeak } from '@briand/shared/memory';
import { APP_BUILD_CONFIRM_WAIT_CODE, MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { estimateMediaUsagePercent } from '@briand/shared/tinfoil-pricing';
import { BackgroundJobQueue } from './queue.js';
import { BackgroundJobError, boundedText, iso, type JobLease } from './types.js';

export type MediaApprovalRequest =
  | {
      requestId: string;
      revision: number;
      action: 'cancel';
    }
  | {
      requestId: string;
      revision: number;
      action: 'approve';
      prompt: string;
      model: string;
      aspectRatio: string;
      resolution?: string;
      durationSeconds?: number;
      generateAudio?: boolean;
      filename?: string;
      expectedCatalogVersion: string;
      expectedCeilingMicroUsd: number;
      expectedProviderOnly: string[];
      expectedDataCollection: string;
      estimatedUsagePercent?: number;
    };

export type MediaApprovalOutcome =
  | { outcome: 'decided'; job: BackgroundJob; replayed: boolean }
  | { outcome: 'stale_quote'; job: BackgroundJob; pendingMedia: PendingMediaProjection };

function sha256HexSync(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function computeMediaDecisionDigest(kind: 'image' | 'video', req: MediaApprovalRequest): string {
  if (req.action === 'cancel') {
    return sha256HexSync(
      stableExternalMediaJson({
        action: 'cancel',
        requestId: req.requestId,
        revision: req.revision,
      }),
    );
  }
  return sha256HexSync(
    stableExternalMediaJson({
      action: 'approve',
      requestId: req.requestId,
      revision: req.revision,
      kind,
      prompt: req.prompt.trim(),
      model: req.model,
      aspectRatio: req.aspectRatio,
      ...(req.resolution !== undefined ? { resolution: req.resolution } : {}),
      ...(req.durationSeconds !== undefined ? { durationSeconds: req.durationSeconds } : {}),
      ...(req.generateAudio !== undefined ? { generateAudio: req.generateAudio } : {}),
      ...(req.filename !== undefined ? { filename: sanitizeMediaFilename(req.filename, kind) } : {}),
      expectedCatalogVersion: req.expectedCatalogVersion,
      expectedCeilingMicroUsd: req.expectedCeilingMicroUsd,
      expectedProviderOnly: req.expectedProviderOnly,
      expectedDataCollection: req.expectedDataCollection,
    }),
  );
}

function parseMediaApprovalRequest(raw: unknown): MediaApprovalRequest {
  if (!isRecord(raw)) {
    throw new BackgroundJobError('Invalid media approval request.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  const requestId = typeof raw.requestId === 'string' ? raw.requestId.trim() : '';
  const revision = raw.revision;
  if (
    !requestId ||
    requestId.length > 160 ||
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 1
  ) {
    throw new BackgroundJobError('Provide a valid requestId and revision.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  if (raw.action === 'cancel') {
    return { requestId, revision, action: 'cancel' };
  }
  if (raw.action !== 'approve') {
    throw new BackgroundJobError('Choose approve or cancel.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  if (
    typeof raw.prompt !== 'string' ||
    typeof raw.model !== 'string' ||
    !raw.model.trim() ||
    typeof raw.aspectRatio !== 'string' ||
    !raw.aspectRatio.trim() ||
    typeof raw.expectedCatalogVersion !== 'string' ||
    !raw.expectedCatalogVersion.trim() ||
    typeof raw.expectedCeilingMicroUsd !== 'number' ||
    !Number.isSafeInteger(raw.expectedCeilingMicroUsd) ||
    raw.expectedCeilingMicroUsd <= 0 ||
    !Array.isArray(raw.expectedProviderOnly) ||
    raw.expectedProviderOnly.length === 0 ||
    raw.expectedProviderOnly.some(s => typeof s !== 'string' || !s.trim()) ||
    typeof raw.expectedDataCollection !== 'string'
  ) {
    throw new BackgroundJobError(
      'Provide complete media approval fields and expected quote.',
      'INVALID_MEDIA_APPROVAL',
      400,
    );
  }
  if (raw.resolution !== undefined && typeof raw.resolution !== 'string') {
    throw new BackgroundJobError('Invalid media resolution.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  if (
    raw.durationSeconds !== undefined &&
    (typeof raw.durationSeconds !== 'number' || !Number.isInteger(raw.durationSeconds))
  ) {
    throw new BackgroundJobError('Invalid video durationSeconds.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  if (raw.generateAudio !== undefined && typeof raw.generateAudio !== 'boolean') {
    throw new BackgroundJobError('Invalid generateAudio flag.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  if (raw.filename !== undefined && (typeof raw.filename !== 'string' || raw.filename.length > 200)) {
    throw new BackgroundJobError('Invalid media filename.', 'INVALID_MEDIA_APPROVAL', 400);
  }
  return {
    requestId,
    revision,
    action: 'approve',
    prompt: raw.prompt,
    model: raw.model.trim(),
    aspectRatio: raw.aspectRatio.trim(),
    ...(raw.resolution !== undefined ? { resolution: raw.resolution.trim() } : {}),
    ...(raw.durationSeconds !== undefined ? { durationSeconds: raw.durationSeconds } : {}),
    ...(raw.generateAudio !== undefined ? { generateAudio: raw.generateAudio } : {}),
    ...(raw.filename !== undefined ? { filename: raw.filename } : {}),
    expectedCatalogVersion: raw.expectedCatalogVersion.trim(),
    expectedCeilingMicroUsd: raw.expectedCeilingMicroUsd,
    expectedProviderOnly: raw.expectedProviderOnly.map(s => s.trim()),
    expectedDataCollection: raw.expectedDataCollection.trim(),
  };
}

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
        const waitingError = row.error ? (this.unseal(owner, id, 'error', row.error) as { code?: unknown }) : undefined;
        if (row.status === 'waiting_review' && waitingError?.code === MEDIA_GENERATION_APPROVAL_WAIT_CODE) {
          throw new BackgroundJobError(
            'Approve or cancel this media generation request from its approval card.',
            'MEDIA_APPROVAL_REQUIRED',
            409,
          );
        }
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
      const storedError = row.error ? (this.unseal(owner, id, 'error', row.error) as { code?: unknown }) : undefined;
      if (row.status === 'waiting_review' && storedError?.code === MEDIA_GENERATION_APPROVAL_WAIT_CODE) {
        throw new BackgroundJobError(
          'Approve or cancel this media generation request from its approval card.',
          'MEDIA_APPROVAL_REQUIRED',
          409,
        );
      }
      if (!['waiting_permission', 'waiting_review', 'waiting_configuration', 'failed'].includes(row.status)) {
        throw new BackgroundJobError('This job cannot be resumed.', 'JOB_NOT_WAITING', 409);
      }
      return this.requeue(owner, id, 'queued');
    });
  }

  /**
   * Atomically decides a staged media generation approval card inside a SQLite transaction.
   * Exact check order (Rev 8 §4):
   * 1. Validate owner, `origin.channel === 'site'`, and `kind === 'assistant.turn'`.
   * 2. Check `pendingMedia.decision` FIRST (BEFORE requiring `waiting_review`) so exact replay of
   *    both `approve` and `cancel` returns idempotently even after `requeue()` cleared `error`.
   * 3. Require `waiting_review`, `MEDIA_GENERATION_APPROVAL_REQUIRED`, and matching `(requestId, revision)`.
   * 4. On `approve`: validate allowlisted tuple, prompt bounds, `detectCredentialLeak`, and exact
   *    quote/provider/dataCollection parity (bumping `revision += 1` + returning `stale_quote` on mismatch).
   * 5. Freeze `submitDeadlineAtMs`, opaque `approvalDigest`, and `purchaseId`, persist decision, and `requeue`.
   */
  decideMediaApproval(owner: string, id: string, rawRequest: unknown): MediaApprovalOutcome {
    const req = parseMediaApprovalRequest(rawRequest);
    return this.tx(() => {
      const row = this.row(owner, id);
      const payload = this.unseal(owner, id, 'payload', row.payload) as {
        origin?: { channel?: string };
      };
      if (row.kind !== 'assistant.turn' || payload?.origin?.channel !== 'site') {
        throw new BackgroundJobError(
          'Media generation approvals are only valid for interactive site assistant turns.',
          'MEDIA_APPROVAL_FORBIDDEN',
          403,
        );
      }
      const checkpoint = (row.checkpoint ? this.unseal(owner, id, 'checkpoint', row.checkpoint) : {}) as Record<
        string,
        unknown
      >;
      const pendingMedia = checkpoint.pendingMedia as PendingMediaCheckpoint | undefined;
      if (!pendingMedia || typeof pendingMedia !== 'object' || !pendingMedia.draft) {
        throw new BackgroundJobError('No pending media approval exists on this turn.', 'STALE_MEDIA_APPROVAL', 409);
      }

      const kind = pendingMedia.draft.kind;
      const decisionDigest = computeMediaDecisionDigest(kind, req);

      // Step 2: Check existing immutable decision FIRST (before requiring `waiting_review`).
      if (pendingMedia.decision) {
        if (
          pendingMedia.decision.requestId === req.requestId &&
          pendingMedia.decision.revision === req.revision &&
          pendingMedia.decision.decisionDigest === decisionDigest
        ) {
          return { outcome: 'decided', job: this.get(owner, id), replayed: true };
        }
        throw new BackgroundJobError(
          'This media approval request has already been decided or superseded.',
          'STALE_MEDIA_APPROVAL',
          409,
        );
      }

      // Step 3: Require active waiting_review + MEDIA_GENERATION_APPROVAL_REQUIRED + exact (requestId, revision).
      const storedError = row.error ? (this.unseal(owner, id, 'error', row.error) as { code?: unknown }) : undefined;
      if (
        row.status !== 'waiting_review' ||
        storedError?.code !== MEDIA_GENERATION_APPROVAL_WAIT_CODE ||
        pendingMedia.requestId !== req.requestId ||
        pendingMedia.revision !== req.revision
      ) {
        throw new BackgroundJobError(
          'This media approval request is stale or no longer waiting for a decision.',
          'STALE_MEDIA_APPROVAL',
          409,
        );
      }

      const now = this.now();
      if (req.action === 'cancel') {
        const decision: PendingMediaDecision = {
          action: 'cancel',
          requestId: req.requestId,
          revision: req.revision,
          decisionDigest,
          decidedAt: iso(now),
        };
        const nextPending: PendingMediaCheckpoint = { ...pendingMedia, decision };
        const job = this.requeue(owner, id, 'media_cancelled', {
          column: 'checkpoint',
          value: { ...checkpoint, pendingMedia: nextPending },
        });
        return { outcome: 'decided', job, replayed: false };
      }

      // Step 4: Validate prompt, secret screening, allowlisted options, and exact quote binding.
      const trimmedPrompt = req.prompt.trim();
      if (!trimmedPrompt || trimmedPrompt.length > EXTERNAL_MEDIA_MAX_PROMPT_CHARS) {
        throw new BackgroundJobError(
          `Prompt must be between 1 and ${EXTERNAL_MEDIA_MAX_PROMPT_CHARS} characters.`,
          'INVALID_MEDIA_PROMPT',
          400,
        );
      }
      if (detectCredentialLeak(trimmedPrompt).leaked) {
        throw new BackgroundJobError(
          'Remove passwords, API keys, or secrets from the prompt before generating media.',
          'MEDIA_PROMPT_CREDENTIAL_BLOCKED',
          422,
        );
      }

      if (kind === 'image' && (req.durationSeconds !== undefined || req.generateAudio !== undefined)) {
        throw new BackgroundJobError(
          'Image generation does not accept video-only options (durationSeconds, generateAudio).',
          'INVALID_MEDIA_SELECTION',
          400,
        );
      }

      let quote;
      try {
        quote =
          kind === 'image'
            ? quoteExternalMedia({
                kind: 'image',
                model: req.model,
                aspectRatio: req.aspectRatio,
                ...(req.resolution !== undefined ? { resolution: req.resolution } : {}),
              })
            : quoteExternalMedia({
                kind: 'video',
                model: req.model,
                aspectRatio: req.aspectRatio,
                resolution: req.resolution ?? '',
                durationSeconds: req.durationSeconds ?? Number.NaN,
                ...(req.generateAudio !== undefined ? { generateAudio: req.generateAudio } : {}),
              });
      } catch (err) {
        if (err instanceof ExternalMediaCatalogError) {
          throw new BackgroundJobError(err.message, 'INVALID_MEDIA_SELECTION', 400);
        }
        throw err;
      }

      const binding = verifyExternalMediaQuoteBinding(quote, {
        catalogVersion: req.expectedCatalogVersion,
        ceilingMicroUsd: req.expectedCeilingMicroUsd,
        providerOnly: req.expectedProviderOnly,
        dataCollection: req.expectedDataCollection,
      });
      if (!binding.ok) {
        const refreshedPending: PendingMediaCheckpoint = {
          requestId: pendingMedia.requestId,
          revision: pendingMedia.revision + 1,
          draft: {
            kind: quote.kind,
            prompt: trimmedPrompt,
            model: quote.model,
            filename: sanitizeMediaFilename(req.filename ?? pendingMedia.draft.filename, quote.kind),
            aspectRatio: quote.aspectRatio,
            resolution: quote.resolution,
            ...(quote.durationSeconds !== undefined ? { durationSeconds: quote.durationSeconds } : {}),
            ...(quote.generateAudio !== undefined ? { generateAudio: quote.generateAudio } : {}),
            quote,
            estimatedUsagePercent: estimateMediaUsagePercent(quote.kind, quote.estimatedMicroUsd),
          },
        };
        const projected = projectPendingMedia(refreshedPending);
        this.db
          .prepare('UPDATE background_jobs SET checkpoint=?,result=?,updated_at=? WHERE id=?')
          .run(
            this.seal(owner, id, 'checkpoint', { ...checkpoint, pendingMedia: refreshedPending }),
            this.seal(owner, id, 'result', { pendingMedia: projected }),
            now,
            id,
          );
        this.emitChange(owner, id);
        return { outcome: 'stale_quote', job: this.get(owner, id), pendingMedia: projected };
      }

      // Step 5: Freeze approved fields + submitDeadlineAtMs + approvalDigest + purchaseId, persist, and requeue.
      const submitDeadlineAtMs = now + EXTERNAL_MEDIA_SUBMIT_DEADLINE_TTL_MS;
      const purchaseId = `mp_${randomBytes(16).toString('hex')}`;
      const filename = sanitizeMediaFilename(req.filename ?? pendingMedia.draft.filename, quote.kind);
      const approvalDigest = sha256HexSync(
        stableExternalMediaJson({
          kind: quote.kind,
          prompt: trimmedPrompt,
          model: quote.model,
          aspectRatio: quote.aspectRatio,
          resolution: quote.resolution,
          ...(quote.durationSeconds !== undefined ? { durationSeconds: quote.durationSeconds } : {}),
          ...(quote.generateAudio !== undefined ? { generateAudio: quote.generateAudio } : {}),
          catalogVersion: quote.catalogVersion,
          ceilingMicroUsd: quote.ceilingMicroUsd,
          providerOnly: quote.providerOnly,
          dataCollection: quote.dataCollection,
          submitDeadlineAtMs,
        }),
      );
      const decision: PendingMediaDecision = {
        action: 'approve',
        requestId: req.requestId,
        revision: req.revision,
        decisionDigest,
        decidedAt: iso(now),
        purchaseId,
        approvedAtMs: now,
        submitDeadlineAtMs,
        approvalDigest,
        prompt: trimmedPrompt,
        model: quote.model,
        filename,
        aspectRatio: quote.aspectRatio,
        resolution: quote.resolution,
        ...(quote.durationSeconds !== undefined ? { durationSeconds: quote.durationSeconds } : {}),
        ...(quote.generateAudio !== undefined ? { generateAudio: quote.generateAudio } : {}),
        quote,
      };
      const nextPending: PendingMediaCheckpoint = {
        ...pendingMedia,
        draft: {
          kind: quote.kind,
          prompt: trimmedPrompt,
          model: quote.model,
          filename,
          aspectRatio: quote.aspectRatio,
          resolution: quote.resolution,
          ...(quote.durationSeconds !== undefined ? { durationSeconds: quote.durationSeconds } : {}),
          ...(quote.generateAudio !== undefined ? { generateAudio: quote.generateAudio } : {}),
          quote,
          estimatedUsagePercent: estimateMediaUsagePercent(quote.kind, quote.estimatedMicroUsd),
        },
        decision,
      };
      const job = this.requeue(owner, id, 'media_approved', {
        column: 'checkpoint',
        value: { ...checkpoint, pendingMedia: nextPending },
      });
      return { outcome: 'decided', job, replayed: false };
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

  confirmAppBuild(
    owner: string,
    id: string,
    options: { request?: string; writeModules?: string[] } = {},
  ): BackgroundJob {
    return this.tx(() => {
      const row = this.row(owner, id);
      const error = this.unseal(owner, id, 'error', row.error);
      if (row.kind !== 'apps.build' || row.status !== 'waiting_review' || error?.code !== APP_BUILD_CONFIRM_WAIT_CODE) {
        throw new BackgroundJobError('This app build is not waiting for confirmation.', 'JOB_NOT_WAITING', 409);
      }
      const payload = this.unseal(owner, id, 'payload', row.payload);
      const input = isRecord(payload?.input) ? payload.input : undefined;
      if (!input || !Array.isArray(input.modules)) {
        throw new BackgroundJobError('Invalid app build payload.', 'INVALID_APP_REQUEST', 400);
      }
      if (options.request !== undefined) {
        if (typeof options.request !== 'string' || options.request.length > MAX_APP_REQUEST_LENGTH) {
          throw new BackgroundJobError('Use a description of up to 4,000 characters.', 'INVALID_APP_REQUEST', 400);
        }
        const trimmed = options.request.trim();
        if (detectCredentialLeak(trimmed).leaked) {
          throw new BackgroundJobError(
            'Do not include credentials in app requests. Connect the required service separately.',
            'CREDENTIAL_BLOCKED',
            400,
          );
        }
        input.request = trimmed;
      }
      if (options.writeModules !== undefined) {
        if (
          !Array.isArray(options.writeModules) ||
          options.writeModules.some(uri => typeof uri !== 'string' || !input.modules.includes(uri))
        ) {
          throw new BackgroundJobError('Editable modules must be part of this app.', 'INVALID_APP_PERMISSIONS', 400);
        }
        input.writeModules = [...new Set(options.writeModules)];
      }
      delete input.requireConfirmation;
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
