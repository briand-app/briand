import type { BackgroundJob } from '@briand/shared/background-jobs';
import { detectCredentialLeak } from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isRecord } from '@briand/shared/record-schema';
import type { BackgroundWorkspace } from '../../background-workspace.js';
import { formatInsufficientScopeMessage, requiredScopeHeaderValue, scopeAllowsRequirement } from '../mcp-prompts.js';
import {
  type McpServerContext,
  type McpToolCallContext,
  type McpToolHandler,
  MemoryMcpError,
} from '../server/types.js';

type JobToolName = 'job_status' | 'job_respond' | 'job_cancel' | 'job_answer';
type JobRespondAction = 'answer' | 'cancel' | 'retry';

function resolveRespondAction(name: JobToolName, args: Record<string, unknown>): JobRespondAction | undefined {
  if (name === 'job_answer') return 'answer';
  if (name === 'job_cancel') return 'cancel';
  if (name === 'job_respond') {
    if (args.action === 'answer' || args.action === 'cancel' || args.action === 'retry') {
      return args.action;
    }
    throw new MemoryMcpError('Specify action "answer", "cancel", or "retry".', 400);
  }
  return undefined;
}

function retryFailedJob(
  ctx: McpServerContext,
  workspace: BackgroundWorkspace,
  call: McpToolCallContext,
  job: BackgroundJob,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (args.userConfirmed !== true) {
    throw new MemoryMcpError(
      'Retry requires explicit user confirmation (userConfirmed: true).',
      400,
      'USER_CONFIRMATION_REQUIRED',
    );
  }
  const expectedAttempt =
    typeof args.expectedAttempt === 'number' && Number.isInteger(args.expectedAttempt) ? args.expectedAttempt : 0;
  const retryKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (expectedAttempt < 1 || !retryKey || retryKey.length > 240) {
    throw new MemoryMcpError(
      'Provide expectedAttempt (>= 1) and a stable idempotencyKey when retrying a failed job.',
      400,
    );
  }
  const presented = ctx.presentAppJob(job);
  const target = presented.status !== 'failed' && presented.publicationJob ? presented.publicationJob : job;
  if (call.effectiveScopes !== undefined) {
    const targetReq = ctx.requiredScopeForJob(target);
    if (targetReq && !scopeAllowsRequirement(call.effectiveScopes, targetReq)) {
      const challengeScope = requiredScopeHeaderValue(targetReq);
      throw new MemoryMcpError(
        formatInsufficientScopeMessage(challengeScope, call.effectiveScopes, `Retrying this ${target.kind} request`),
        403,
        'INSUFFICIENT_SCOPE',
        challengeScope,
      );
    }
  }
  const { replayed } = workspace.coordinator.jobs.retryFailed(call.entry.ownerDid, target.id, {
    expectedAttempt,
    idempotencyKey: ctx.backgroundKey(call.entry, `retry:${retryKey}`),
  });
  if (!replayed) workspace.coordinator.jobRunner.tick();
  const refreshed = workspace.coordinator.jobs.get(call.entry.ownerDid, job.id);
  return {
    ...ctx.presentJobOutcome(refreshed),
    ...(replayed ? { replayed: true } : { retried: true }),
  };
}

async function answerJobQuestion(
  ctx: McpServerContext,
  workspace: BackgroundWorkspace,
  call: McpToolCallContext,
  job: BackgroundJob,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const answer = typeof args.answer === 'string' ? args.answer.trim() : '';
  if (!answer || answer.length > 2000 || detectCredentialLeak(answer).leaked) {
    throw new MemoryMcpError('Provide a short answer without credentials.', 400);
  }
  if (isRecord(job.result) && Array.isArray(job.result.sharingApprovals)) {
    throw new MemoryMcpError(
      'Confirm this field-sharing decision in briand using the job activity link.',
      403,
      'OWNER_REVIEW_REQUIRED',
    );
  }
  if (isRecord(job.result) && isRecord(job.result.moduleProposal)) {
    throw new MemoryMcpError(
      'Review and approve private collection creation in Briand using the approval link.',
      403,
      'OWNER_REVIEW_REQUIRED',
    );
  }
  await ctx.screenProposalSafety(answer);
  const expectedRound =
    typeof args.expectedRound === 'number' && Number.isInteger(args.expectedRound) ? args.expectedRound : undefined;
  const expectedQuestion =
    typeof args.expectedQuestion === 'string' && args.expectedQuestion.trim()
      ? args.expectedQuestion.trim()
      : undefined;
  const resumed = workspace.coordinator.jobs.answer(call.entry.ownerDid, job.id, answer, {
    ...(expectedRound !== undefined ? { expectedRound } : {}),
    ...(expectedQuestion !== undefined ? { expectedQuestion } : {}),
  });
  workspace.coordinator.jobRunner.tick();
  return ctx.presentJobOutcome(resumed);
}

async function presentCompletedRecordsRead(
  ctx: McpServerContext,
  workspace: BackgroundWorkspace,
  call: McpToolCallContext,
  job: BackgroundJob,
): Promise<Record<string, unknown>> {
  const result = await workspace.readConnectorRecords(
    call.entry.ownerDid,
    ctx.origin(call.entry, call.effectiveScopes),
    (job.result as Record<string, unknown>).readRequest,
  );
  return ctx.presentJobOutcome(job, result as Record<string, unknown>);
}

async function enrichMemoryProposeOutcome(
  ctx: McpServerContext,
  workspace: BackgroundWorkspace,
  ownerDid: string,
  outcome: Record<string, unknown>,
  memoryId: string,
): Promise<Record<string, unknown>> {
  try {
    const live = await workspace.data(ownerDid, {
      operation: 'query',
      module: ASSISTANT_PROTOCOL_URI,
      path: 'memory',
      recordId: memoryId,
    });
    const row = live.records?.[0];
    if (row && isRecord(row.data)) {
      const liveStatus = String(row.data.status || 'unreviewed');
      const link = `${ctx.site()}/?view=memory&memory=${encodeURIComponent(memoryId)}`;
      if (liveStatus === 'confirmed') {
        return {
          ...outcome,
          memoryState: 'confirmed',
          citationUrl: link,
          message: 'Confirmed in Briand memory.',
        };
      }
      if (liveStatus === 'hidden') {
        return {
          ...outcome,
          memoryState: 'dismissed',
          message: 'Dismissed by the owner in Briand.',
        };
      }
      return {
        ...outcome,
        memoryState: 'saved_for_review',
        reviewUrl: link,
        message: 'Saved for owner review in Briand.',
      };
    }
  } catch {
    /* Keep saved_for_review fallback when live status check is unavailable */
  }
  return outcome;
}

async function inspectJobStatus(
  ctx: McpServerContext,
  workspace: BackgroundWorkspace,
  call: McpToolCallContext,
  job: BackgroundJob,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (job.kind === 'records.read' && job.status === 'succeeded' && isRecord(job.result)) {
    return presentCompletedRecordsRead(ctx, workspace, call, job);
  }
  const waited = await ctx.waitForJob(call.entry, job, Number(args.waitSeconds) || 0, call.signal);
  if (waited.kind === 'records.read' && waited.status === 'succeeded' && isRecord(waited.result)) {
    return presentCompletedRecordsRead(ctx, workspace, call, waited);
  }
  const outcome = ctx.presentJobOutcome(waited);
  if (waited.kind === 'memory.propose' && waited.status === 'succeeded' && typeof outcome.memoryId === 'string') {
    return enrichMemoryProposeOutcome(ctx, workspace, call.entry.ownerDid, outcome, outcome.memoryId);
  }
  return outcome;
}

function makeJobToolHandler(name: JobToolName): McpToolHandler {
  return async (ctx, call, args) => {
    const workspace = ctx.options.background;
    if (!workspace) throw new MemoryMcpError('Background jobs are unavailable.', 503);
    ctx.checkReadRateLimit(call.entry);
    const respondAction = resolveRespondAction(name, args);
    if (
      respondAction === 'answer' &&
      call.effectiveScopes !== undefined &&
      !call.effectiveScopes.includes('apps:manage')
    ) {
      throw new MemoryMcpError(
        formatInsufficientScopeMessage('apps:manage', call.effectiveScopes, 'Answering app-builder clarifications'),
        403,
        'INSUFFICIENT_SCOPE',
        'apps:manage',
      );
    }
    const job = ctx.getJobForConnector(call.entry, String(args.jobId ?? ''), call.effectiveScopes, name);
    if (respondAction === 'retry') return retryFailedJob(ctx, workspace, call, job, args);
    if (respondAction === 'answer') return answerJobQuestion(ctx, workspace, call, job, args);
    if (respondAction === 'cancel') {
      const target = ctx.presentAppJob(job).publicationJob ?? job;
      workspace.coordinator.jobRunner.cancel(call.entry.ownerDid, target.id);
      return ctx.presentJobOutcome(workspace.coordinator.jobs.get(call.entry.ownerDid, job.id));
    }
    return inspectJobStatus(ctx, workspace, call, job, args);
  };
}

export const handleJobStatus: McpToolHandler = makeJobToolHandler('job_status');
export const handleJobRespond: McpToolHandler = makeJobToolHandler('job_respond');
export const handleJobCancel: McpToolHandler = makeJobToolHandler('job_cancel');
export const handleJobAnswer: McpToolHandler = makeJobToolHandler('job_answer');
