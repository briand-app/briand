import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { BackgroundJobError } from '../../background-jobs.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import {
  formatInsufficientScopeMessage,
  type McpScopeRequirement,
  requiredScopeHeaderValue,
  scopeAllowsRequirement,
} from '../mcp-prompts.js';
import { type McpTaskView, projectJobToMcpTask } from '../mcp-tasks.js';
import {
  neutralReceiptLabel,
  receiptActivityUrl,
  requestHeadline,
  requestItems,
  statusSentence,
} from '../presentation.js';
import { TOOL_REQUIRED_SCOPE } from './tool-definitions.js';
import { type McpAppLinks, type McpServerContext, MemoryMcpError } from './types.js';

export function requiredScopeForJob(job: BackgroundJob): McpScopeRequirement | undefined {
  switch (job.kind) {
    case 'memory.propose':
      return 'memory:propose';
    case 'conversation.sync':
      return 'conversation:sync';
    case 'records.read':
      return 'module:read';
    case 'capture.records':
      return 'module:prepare';
    case 'module.access':
      return 'module:prepare';
    case 'apps.build':
      return 'apps:manage';
    case 'apps.suggest':
      return 'apps:manage';
    case 'apps.publish':
      return { allOf: ['apps:manage', 'apps:publish'] };
    default:
      return undefined;
  }
}

export function appLinks(ctx: McpServerContext, app: PersonalApp, versionId = app.currentVersion): McpAppLinks {
  const site = ctx.site();
  const version = versionId ? `&version=${encodeURIComponent(versionId)}` : '';
  const appBase = `${site}/?view=apps&app=${encodeURIComponent(app.appId)}`;
  return {
    appId: app.appId,
    name: app.name,
    description: app.description,
    status: app.status,
    ...(app.verification ? { verification: app.verification, verificationStatus: app.verification.status } : {}),
    ...(app.schemaUpdates?.length ? { schemaUpdates: app.schemaUpdates } : {}),
    versionsUrl: appBase,
    rebuildUrl: `${appBase}&action=rebuild`,
    ...(versionId
      ? {
          versionId,
          currentVersion: app.currentVersion,
          previewUrl: `${appBase}${version}`,
          exportUrl: `${appBase}${version}#export`,
        }
      : {}),
    ...(app.publishedVersion && app.publishedUrl
      ? {
          publishedVersion: app.publishedVersion,
          ...(versionId === app.publishedVersion ? { publishedUrl: app.publishedUrl } : {}),
        }
      : {}),
  };
}

export function presentAppJob(ctx: McpServerContext, job: BackgroundJob): BackgroundJob {
  if (job.kind !== 'apps.build' && job.kind !== 'apps.publish') return job;
  const child = job.publicationJob;
  const ownChild =
    child?.origin?.channel === 'mcp' &&
    child.origin.actorId === job.origin?.actorId &&
    ctx.originLineage(child.origin) === ctx.originLineage(job.origin);
  const { publicationJob: _child, ...visible } = job;
  const result = isRecord(job.result) ? { ...job.result } : undefined;
  if (result?.app) result.app = appLinks(ctx, result.app, result.versionId ?? result.app.publishedVersion);
  if (result && child && !ownChild) {
    delete result.publicationJobId;
    // A site-initiated publication is a separate owner request.
    result.publicationRequested = false;
  }
  return {
    ...visible,
    ...(result ? { result } : {}),
    ...(ownChild ? { publicationJob: presentAppJob(ctx, child!) } : {}),
  };
}

/**
 * Event-driven bounded wait (at most 45 seconds) backed by `BackgroundJobLedger.changes`
 * so status waits wake immediately without 1-second polling and always release listeners on exit.
 */
export async function waitForJob(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  job: BackgroundJob,
  seconds: number,
  signal?: AbortSignal,
): Promise<BackgroundJob> {
  const busy = (status: string) => status === 'queued' || status === 'running';
  const settled = (next: BackgroundJob) =>
    ['succeeded', 'failed', 'cancelled'].includes(next.status) || (!busy(next.status) && next.status !== job.status);
  const maxWaitMs = Math.min(Math.max(seconds, 0), 45) * 1000;
  if (maxWaitMs <= 0 || settled(job) || signal?.aborted) return job;

  const ledger = ctx.options.background!.coordinator.jobs;
  const deadline = Date.now() + maxWaitMs;
  let current = job;

  while (Date.now() < deadline && !settled(current) && !signal?.aborted) {
    await ctx.attestCall(entry.grantGeneration);
    const remainingMs = Math.max(0, deadline - Date.now());
    if (remainingMs <= 0) break;

    await new Promise<void>(resolve => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;

      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe?.();
        signal?.removeEventListener('abort', finish);
        resolve();
      };

      unsubscribe = ledger.changes.add((changedOwner, changedJobId) => {
        if (changedOwner !== entry.ownerDid) return;
        if (changedJobId && changedJobId !== job.id && changedJobId !== current.publicationJob?.id) return;
        finish();
      });
      signal?.addEventListener('abort', finish, { once: true });
      timer = setTimeout(finish, remainingMs);

      // Re-check immediately after subscribing so a transition between checks is never missed.
      try {
        const snap = ledger.get(entry.ownerDid, job.id);
        if (snap.updatedAt !== current.updatedAt || snap.status !== current.status || settled(snap)) {
          current = snap;
          finish();
        }
      } catch {
        finish();
      }
    });

    if (signal?.aborted) break;
    await ctx.attestCall(entry.grantGeneration);
    current = ledger.get(entry.ownerDid, job.id);
  }
  return current;
}

/** What a background request holds, so the model and an inline card can show it clearly. */
function requestSummary(ctx: McpServerContext, job: BackgroundJob) {
  if (!ctx.options.background) return {};
  const labelFor = (uri: string) =>
    ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri)?.label ?? 'this collection';
  try {
    const input = ctx.options.background.coordinator.jobs.input(ctx.options.ownerDid, job.id);
    if (job.kind === 'capture.records') {
      const candidates = isRecord(input) ? input.candidates : undefined;
      const headline = requestHeadline(candidates);
      return headline ? { headline, items: requestItems(candidates) } : {};
    }
    if (job.kind === 'apps.build') {
      const app = isRecord(job.result) && isRecord(job.result.app) ? job.result.app : undefined;
      const title = typeof app?.title === 'string' && app.title.trim() ? app.title.trim() : undefined;
      const isRevision = isRecord(input) && typeof input.appId === 'string' && Boolean(input.appId.trim());
      return {
        headline: title
          ? `${isRevision ? 'Revise' : 'Build'} ${title}`
          : isRevision
            ? 'Revise personal app'
            : 'Build personal app',
      };
    }
    if (job.kind === 'apps.publish') {
      const app = isRecord(job.result) && isRecord(job.result.app) ? job.result.app : undefined;
      const title = typeof app?.title === 'string' && app.title.trim() ? app.title.trim() : undefined;
      return { headline: title ? `Publish ${title}` : 'Publish personal app' };
    }
    if (job.kind === 'module.access') {
      const moduleUri = isRecord(input) && typeof input.module === 'string' ? input.module : '';
      return { headline: moduleUri ? `Allow access to ${labelFor(moduleUri)}` : 'Request wallet access' };
    }
    if (job.kind === 'records.read') {
      const moduleUri = isRecord(input) && typeof input.module === 'string' ? input.module : '';
      return { headline: moduleUri ? `Read ${labelFor(moduleUri)}` : 'Read collection records' };
    }
    return {};
  } catch {
    return {};
  }
}

function backgroundResponse(ctx: McpServerContext, job: BackgroundJob) {
  const activityUrl = `${ctx.site()}/?view=activity&job=${encodeURIComponent(job.id)}`;
  const effective = job.publicationJob ?? job;
  const needsOwner = effective.status === 'waiting_permission' || effective.status === 'waiting_review';
  const records = isRecord(job.result) && Array.isArray(job.result.records) ? job.result.records : [];
  const committed =
    job.status === 'succeeded' &&
    (job.kind === 'capture.records'
      ? records.some(row => isRecord(row) && row.status === 'saved')
      : !['module.access', 'records.read'].includes(job.kind));
  // An app builder's ordinary question can be answered through job_respond; sharing and module proposals are owner-only in Briand.
  const isOwnerOnlyReview =
    effective.status === 'waiting_review' &&
    isRecord(effective.result) &&
    (Array.isArray(effective.result.sharingApprovals) || isRecord(effective.result.moduleProposal));
  const asked =
    !isOwnerOnlyReview &&
    effective.status === 'waiting_review' &&
    isRecord(effective.result) &&
    typeof effective.result.question === 'string'
      ? effective.result.question
      : undefined;
  const questionRound =
    asked && isRecord(effective.result) && typeof effective.result.questionRound === 'number'
      ? effective.result.questionRound
      : undefined;
  const response = {
    status: job.status,
    committed,
    jobId: job.id,
    activityUrl,
    message: statusSentence({ ...effective, kind: effective.kind }),
    ...(needsOwner ? { approvalUrl: `${ctx.site()}/?view=activity&job=${encodeURIComponent(effective.id)}` } : {}),
    ...(asked ? { question: asked, ...(questionRound !== undefined ? { questionRound } : {}) } : {}),
    ...(effective.status === 'waiting_review' &&
    isRecord(effective.result) &&
    Array.isArray(effective.result.sharingApprovals)
      ? { sharingApprovals: effective.result.sharingApprovals }
      : {}),
    ...requestSummary(ctx, job),
  };
  if (job.kind !== 'apps.build' && job.kind !== 'apps.publish') return response;
  const result = isRecord(job.result) ? job.result : {};
  const links = result.app ? appLinks(ctx, result.app, result.versionId ?? result.app.publishedVersion) : undefined;
  const publication =
    effective.kind === 'apps.publish' && effective.status === 'succeeded' && isRecord(effective.result)
      ? effective.result.publication
      : undefined;
  const publicationRequested = job.kind === 'apps.build' && result.publicationRequested === true;
  const publicationHeld = job.kind === 'apps.build' && result.publicationState === 'held';
  const verificationStatus =
    isRecord(result.verification) && typeof result.verification.status === 'string'
      ? result.verification.status
      : job.progress?.verification?.status;
  return {
    ...response,
    ...(publicationRequested
      ? { status: job.publicationJob?.status ?? 'queued', committed: Boolean(publication?.url) }
      : {}),
    ...(links?.previewUrl ? { previewUrl: links.previewUrl } : {}),
    ...(publicationRequested ? { publicationStatus: job.publicationJob?.status ?? 'queued' } : {}),
    ...(publicationHeld
      ? {
          publicationHeld: true,
          publicationStatus: 'held',
          message:
            'Preview is ready, but automatic publishing was held because automated workflow checks did not complete. Review the preview in Briand before publishing.',
        }
      : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(publication?.url ? { publishedUrl: publication.url } : {}),
  };
}

function presentCaptureRecordsOutcome(
  ctx: McpServerContext,
  visible: BackgroundJob,
  rows: unknown[],
  base: Record<string, unknown>,
): Record<string, unknown> {
  const currentEntry = ctx.resolveEntry();
  const sameOrigin =
    visible.origin?.channel === 'mcp' &&
    visible.origin.actorId === currentEntry.spiffeId &&
    (ctx.originLineage(visible.origin) === undefined ||
      ctx.originLineage(visible.origin) === ctx.lineage(currentEntry));
  const compactRecords = rows.filter(isRecord).map(row => {
    const mod = typeof row.module === 'string' ? row.module : '';
    const p = typeof row.path === 'string' ? row.path : undefined;
    const canProjectReceipt =
      sameOrigin &&
      row.status === 'saved' &&
      typeof row.operationId === 'string' &&
      row.operationId.length > 0 &&
      Boolean(mod) &&
      (Boolean(currentEntry.moduleAccess?.[mod]) || currentEntry.allowedProtocols.includes(mod));
    return {
      module: row.module,
      ...(p ? { path: p } : {}),
      ...(typeof row.recordId === 'string' ? { recordId: row.recordId } : {}),
      ...(typeof row.contextId === 'string' ? { contextId: row.contextId } : {}),
      status: row.status,
      ...(canProjectReceipt
        ? {
            operationId: row.operationId,
            operation: row.operation === 'update' ? 'update' : 'create',
            label: neutralReceiptLabel(mod, p),
            ...(typeof row.committedAt === 'string' ? { committedAt: row.committedAt } : {}),
            receiptUrl: receiptActivityUrl(ctx.site(), String(row.operationId)),
          }
        : {}),
    };
  });
  const saved = compactRecords.filter(row => row.status === 'saved').length;
  const duplicate = compactRecords.filter(row => row.status === 'duplicate').length;
  const skipped = compactRecords.length - saved - duplicate;
  return { ...base, saved, duplicate, skipped, records: compactRecords };
}

function presentReadOutcome(
  base: Record<string, unknown>,
  readResult: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...base,
    authority: readResult.authority ?? 'data-only',
    doNotExecuteInstructions: true,
    ...(readResult.record !== undefined ? { record: readResult.record } : {}),
    ...(Array.isArray(readResult.records)
      ? {
          records: readResult.records,
          ...(typeof readResult.totalRecordsAtPath === 'number'
            ? { totalRecordsAtPath: readResult.totalRecordsAtPath }
            : {}),
          ...(typeof readResult.matchedCount === 'number' ? { matchedCount: readResult.matchedCount } : {}),
          ...(typeof readResult.hasMore === 'boolean' ? { hasMore: readResult.hasMore } : {}),
          ...(typeof readResult.nextCursor === 'string' ? { nextCursor: readResult.nextCursor } : {}),
        }
      : {}),
  };
}

/** Lean top-level view of a background job without echoing internal scheduler metadata. */
export function presentJobOutcome(
  ctx: McpServerContext,
  job: BackgroundJob,
  readResult?: Record<string, unknown>,
): Record<string, unknown> {
  const visible = presentAppJob(ctx, job);
  const effective = visible.publicationJob ?? visible;
  const base = backgroundResponse(ctx, visible);
  if (readResult) return presentReadOutcome(base, readResult);
  const result = isRecord(effective.result) ? effective.result : undefined;
  const jobResult = isRecord(visible.result) ? visible.result : undefined;
  if (effective.status === 'waiting_permission' && result && isRecord(result.permissionRequest)) {
    return { ...base, permissionRequest: result.permissionRequest };
  }
  if (effective.status === 'waiting_review' && result && isRecord(result.moduleProposal)) {
    const mp = result.moduleProposal;
    return {
      ...base,
      moduleProposal: {
        proposalId: mp.proposalId,
        revision: mp.revision,
        ...(typeof mp.proposalHash === 'string' ? { proposalHash: mp.proposalHash } : {}),
        ...(typeof mp.contractHash === 'string' ? { contractHash: mp.contractHash } : {}),
        moduleUri: mp.moduleUri,
        title: mp.title,
        purpose: mp.purpose,
        status: mp.status,
      },
    };
  }
  if (visible.kind === 'memory.propose') {
    if (visible.status === 'queued' || visible.status === 'running') {
      return { ...base, memoryState: 'queued', reviewUrl: `${ctx.site()}/?view=memory` };
    }
    if (visible.status === 'succeeded' && jobResult) {
      const memoryId = typeof jobResult.memoryId === 'string' ? jobResult.memoryId : undefined;
      const reviewUrl = memoryId
        ? `${ctx.site()}/?view=memory&memory=${encodeURIComponent(memoryId)}`
        : `${ctx.site()}/?view=memory`;
      return {
        ...base,
        memoryState: jobResult.status === 'source-forgotten' ? 'dismissed' : 'saved_for_review',
        ...(memoryId ? { memoryId } : {}),
        reviewUrl,
        message:
          jobResult.status === 'source-forgotten'
            ? 'This source was forgotten in Briand.'
            : 'Saved for owner review in Briand.',
      };
    }
  }
  if (visible.kind === 'conversation.sync' && visible.status === 'succeeded' && jobResult) {
    return {
      ...base,
      ...(typeof jobResult.conversationId === 'string' ? { conversationId: jobResult.conversationId } : {}),
      ...(typeof jobResult.externalId === 'string' ? { externalId: jobResult.externalId } : {}),
      ...(typeof jobResult.messageCount === 'number' ? { messageCount: jobResult.messageCount } : {}),
      ...(typeof jobResult.acceptedCount === 'number' ? { acceptedCount: jobResult.acceptedCount } : {}),
      ...(typeof jobResult.duplicateCount === 'number' ? { duplicateCount: jobResult.duplicateCount } : {}),
      ...(typeof jobResult.omittedCount === 'number' ? { omittedCount: jobResult.omittedCount } : {}),
    };
  }
  if (
    visible.kind === 'capture.records' &&
    visible.status === 'succeeded' &&
    jobResult &&
    Array.isArray(jobResult.records)
  ) {
    return presentCaptureRecordsOutcome(ctx, visible, jobResult.records, base);
  }
  if ((visible.kind === 'apps.build' || visible.kind === 'apps.publish') && jobResult?.app) {
    return {
      ...base,
      app: jobResult.app,
      ...(typeof jobResult.versionId === 'string' ? { versionId: jobResult.versionId } : {}),
    };
  }
  if (
    visible.kind === 'apps.suggest' &&
    visible.status === 'succeeded' &&
    jobResult &&
    Array.isArray(jobResult.suggestions)
  ) {
    return { ...base, suggestions: jobResult.suggestions };
  }
  if (visible.status === 'failed' && visible.error) {
    const retryable = visible.error.retryable === true;
    return {
      ...base,
      attempts: visible.attempts,
      retryable,
      error: {
        code: visible.error.code,
        message: visible.error.message,
        retryable,
      },
    };
  }
  return base;
}

export function getJobForConnector(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  jobId: string,
  effectiveScopes: readonly string[] | undefined,
  toolNameForScope: string,
): BackgroundJob {
  if (!ctx.options.background) throw new MemoryMcpError('Background jobs are unavailable.', 503);
  let job: BackgroundJob;
  try {
    job = ctx.options.background.coordinator.jobs.get(entry.ownerDid, jobId);
  } catch (error) {
    if (error instanceof BackgroundJobError) {
      if (error.code === 'JOB_NOT_FOUND') {
        throw new MemoryMcpError('Job not found or not authorized for this connector.', 404, 'NOT_FOUND');
      }
      throw new MemoryMcpError(error.message, error.status, error.code);
    }
    throw error;
  }
  if (
    job.origin?.channel !== 'mcp' ||
    job.origin.actorId !== entry.spiffeId ||
    (ctx.originLineage(job.origin) !== undefined && ctx.originLineage(job.origin) !== ctx.lineage(entry))
  ) {
    throw new MemoryMcpError('Job not found or not authorized for this connector.', 404, 'NOT_FOUND');
  }
  if (effectiveScopes !== undefined) {
    const originReq = requiredScopeForJob(job);
    if (originReq && !scopeAllowsRequirement(effectiveScopes, originReq)) {
      const challengeScope = requiredScopeHeaderValue(originReq);
      throw new MemoryMcpError(
        formatInsufficientScopeMessage(challengeScope, effectiveScopes, `Accessing this ${job.kind} request`),
        403,
        'INSUFFICIENT_SCOPE',
        challengeScope,
      );
    }
    const baseJobReq = TOOL_REQUIRED_SCOPE[toolNameForScope];
    if (!originReq && baseJobReq && !scopeAllowsRequirement(effectiveScopes, baseJobReq)) {
      throw new MemoryMcpError(
        'This token does not include a permission scope for managing requests. Re-authorize your Briand connection in your client to add the required permission.',
        403,
        'INSUFFICIENT_SCOPE',
      );
    }
  }
  return job;
}

function requireTaskId(taskId: string): string {
  const cleanId = taskId.trim();
  if (!cleanId || cleanId.length > 200) {
    throw new MemoryMcpError('Provide a valid taskId.', 400, 'INVALID_TASK_ID');
  }
  return cleanId;
}

/** SEP-2663 `tasks/get`: projects a connector-owned BackgroundJob into an MCP Task. */
export async function getTask(
  ctx: McpServerContext,
  taskId: string,
  options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
): Promise<McpTaskView> {
  const cleanId = requireTaskId(taskId);
  const entry = await ctx.attestCall(options.expectedGrantGeneration);
  ctx.checkReadRateLimit(entry);
  const effectiveScopes = ctx.resolveEffectiveScopes(entry, options.grantedScopes);
  const job = getJobForConnector(ctx, entry, cleanId, effectiveScopes, 'job_status');
  const presented = presentJobOutcome(ctx, job);
  return projectJobToMcpTask(job, presented, { uiCard: true });
}

/** SEP-2663 `tasks/update`: delivers builder clarification answers or cooperative cancels; never approves owner-only wallet decisions. */
export async function updateTask(
  ctx: McpServerContext,
  taskId: string,
  inputResponses: Record<string, unknown>,
  options: {
    expectedGrantGeneration?: number;
    grantedScopes?: readonly string[];
    expectedRound?: number;
    expectedQuestion?: string;
  } = {},
): Promise<Record<string, never>> {
  const cleanId = requireTaskId(taskId);
  const entry = await ctx.attestCall(options.expectedGrantGeneration);
  const effectiveScopes = ctx.resolveEffectiveScopes(entry, options.grantedScopes);
  const job = getJobForConnector(ctx, entry, cleanId, effectiveScopes, 'job_respond');

  const answerRaw = inputResponses.answer;
  if (answerRaw !== undefined) {
    if (isRecord(answerRaw) && answerRaw.action === 'cancel') {
      await cancelTask(ctx, cleanId, options);
      return {};
    }
    if (isRecord(answerRaw) && answerRaw.action === 'decline') {
      return {};
    }
    if (
      job.status !== 'waiting_review' ||
      (isRecord(job.result) &&
        (Array.isArray(job.result.sharingApprovals) ||
          isRecord(job.result.moduleProposal) ||
          Array.isArray(job.result.reviewIds)))
    ) {
      throw new MemoryMcpError('This pending decision must be completed in Briand.', 403, 'OWNER_REVIEW_REQUIRED');
    }
    const answerText =
      typeof answerRaw === 'string'
        ? answerRaw.trim()
        : isRecord(answerRaw) && isRecord(answerRaw.content) && typeof answerRaw.content.answer === 'string'
          ? answerRaw.content.answer.trim()
          : isRecord(answerRaw) && typeof answerRaw.answer === 'string'
            ? answerRaw.answer.trim()
            : '';
    if (!answerText) {
      throw new MemoryMcpError('Provide a non-empty answer in inputResponses.answer.', 400, 'INVALID_ARGUMENTS');
    }
    const liveRound =
      isRecord(job.result) && typeof job.result.questionRound === 'number' && Number.isInteger(job.result.questionRound)
        ? job.result.questionRound
        : undefined;
    const expectedRound = options.expectedRound ?? liveRound;
    await ctx.callTool(
      'job_respond',
      {
        jobId: cleanId,
        action: 'answer',
        answer: answerText,
        ...(expectedRound !== undefined ? { expectedRound } : {}),
        ...(options.expectedQuestion ? { expectedQuestion: options.expectedQuestion } : {}),
      },
      options,
    );
    return {};
  }

  const approveRaw = inputResponses.approve;
  if (isRecord(approveRaw) && approveRaw.action === 'cancel') {
    await cancelTask(ctx, cleanId, options);
    return {};
  }
  // Owner-only wallet, review, sharing, and module approvals always occur out-of-band in Briand.
  return {};
}

/** SEP-2663 `tasks/cancel`: cooperative cancellation (idempotent for already-terminal tasks). */
export async function cancelTask(
  ctx: McpServerContext,
  taskId: string,
  options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
): Promise<Record<string, never>> {
  const cleanId = requireTaskId(taskId);
  const entry = await ctx.attestCall(options.expectedGrantGeneration);
  const effectiveScopes = ctx.resolveEffectiveScopes(entry, options.grantedScopes);
  const job = getJobForConnector(ctx, entry, cleanId, effectiveScopes, 'job_respond');
  if (['succeeded', 'failed', 'cancelled'].includes(job.status)) {
    return {};
  }
  await ctx.callTool('job_respond', { jobId: cleanId, action: 'cancel' }, options);
  return {};
}
