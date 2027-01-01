import type { BackgroundJob } from '@briand/shared/background-jobs';
import { redactSecrets, redactSecretText } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import type {
  AnyTraceRecord,
  FeedbackBundleSummary,
  FeedbackFailureContext,
  FeedbackIncludedSections,
  FeedbackRating,
  FeedbackUploadDiagnosticsSummary,
  FeedbackUploadFullBundle,
  FeedbackUploadJobStepSummary,
  FeedbackUploadJobSummary,
  FeedbackUploadPayload,
  FeedbackUploadReviewSummary,
  FeedbackUploadTraceSummary,
  SharedFeedbackBundle,
} from '@briand/shared/traces';
import type { Conversation, Memory, Message } from './api';
import { browserData } from './enbox';

export const MAX_FEEDBACK_NOTE_CHARS = 4000;
export const MAX_FEEDBACK_SOURCE_CHARS = 64;
export const MAX_FEEDBACK_VERSION_CHARS = 64;
export const MAX_FEEDBACK_FULL_BUNDLE_BYTES = 900 * 1024;
export const MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES = 1_048_576;

const MAX_FEEDBACK_ERROR_MESSAGE_CHARS = 500;
const MAX_FEEDBACK_SUMMARY_ITEMS = 50;
const INLINE_DATA_URL_RE =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,\s"']+)*;base64,[A-Za-z0-9+/=\s]{64,}/gi;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UTF8_ENCODER = new TextEncoder();

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

export function buildJobFailureContext(
  job: BackgroundJob,
  options: {
    source: 'chat-job' | 'background-job';
    errorMessage: string;
    promptPreview?: string;
  },
): FeedbackFailureContext {
  return {
    source: options.source,
    title: job.title,
    jobId: job.id,
    jobKind: job.kind,
    jobStatus: job.status,
    jobStage: job.stage,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    ...(job.error?.code ? { errorCode: job.error.code } : {}),
    errorMessage: options.errorMessage,
    ...(options.promptPreview ? { promptPreview: options.promptPreview.slice(0, 400) } : {}),
    ...(job.progress?.steps?.length ? { steps: job.progress.steps } : {}),
    occurredAt: job.completedAt || job.updatedAt,
  };
}

export function jobConversationId(job: BackgroundJob): string | undefined {
  const res = isRecord(job.result) ? job.result : undefined;
  return (
    str(job.appContext?.conversationId) ??
    (isRecord(job.progress?.conversation) ? str(job.progress.conversation.id) : undefined) ??
    str(job.progress?.mediaProgress?.conversationId) ??
    (isRecord(res?.conversation) ? str(res.conversation.id) : undefined) ??
    str(res?.conversationId)
  );
}

function jobParentJobId(job: BackgroundJob): string | undefined {
  const raw = job as unknown as Record<string, unknown>;
  return str(raw.parentJobId) ?? str(job.appContext?.buildJobId);
}

function jobUserMessageId(job: BackgroundJob): string | undefined {
  return (
    str(job.appContext?.messageId) ??
    (isRecord(job.progress?.userMessage) ? str(job.progress.userMessage.id) : undefined) ??
    (isRecord(job.result) && isRecord(job.result.userMessage) ? str(job.result.userMessage.id) : undefined)
  );
}

function jobAppId(job: BackgroundJob): string | undefined {
  if (!isRecord(job.result)) return undefined;
  return isRecord(job.result.app) ? str(job.result.app.appId) : undefined;
}

function jobAppVersionId(job: BackgroundJob): string | undefined {
  if (!isRecord(job.result)) return undefined;
  return str(job.result.versionId) ?? (isRecord(job.result.app) ? str(job.result.app.currentVersion) : undefined);
}

function sanitizeMessageForBundle(message: Message): Record<string, unknown> {
  const { attachments, ...rest } = message;
  if (!attachments?.length) return { ...rest };
  return {
    ...rest,
    attachments: attachments.map(({ recordId, filename, mimeType, size, sha256, analysis }) => ({
      recordId,
      filename,
      mimeType,
      size,
      sha256,
      ...(analysis ? { analysis } : {}),
    })),
  };
}

export type FeedbackScope =
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'job'; jobId: string; conversationId?: null }
  | { kind: 'general'; conversationId?: null };

export interface FeedbackMemoryAndRecordCounts {
  memoryCount: number;
  candidateRecordCount: number;
  routineCount: number;
  briefingCount: number;
  toolPayloadCount: number;
}

const REVIEW_SAFE_KEYS = new Set([
  'id',
  'schemaVersion',
  'reviewId',
  'jobId',
  'status',
  'waitCode',
  'reason',
  'createdAt',
  'updatedAt',
  'committedRecordId',
  'requiredAccess',
  'reviewedDataCid',
  'validationIssues',
  'module',
  'path',
  'operation',
]);

const REVIEW_CANDIDATE_SAFE_KEYS = new Set([
  'id',
  'operation',
  'replaceData',
  'module',
  'path',
  'recordId',
  'parentContextId',
  'parentCandidateId',
  'confidence',
  'ambiguous',
  'expectedDataCid',
  'requireReview',
  'keepOriginalFiles',
]);

const RECEIPT_SAFE_KEYS = new Set([
  'id',
  'schemaVersion',
  'operationId',
  'operation',
  'module',
  'path',
  'recordId',
  'parentContextId',
  'afterDataCid',
  'createdAt',
  'undoneAt',
  'status',
]);

const REFERENCED_RECORD_SAFE_KEYS = new Set(['module', 'moduleLabel', 'path', 'recordId', 'action', 'operationId']);

/**
 * Explicit fail-closed allowlist of built-in tools whose full arguments and results contain
 * zero user-private records, memories, routines, briefings, files, or notes, and may remain
 * intact in full diagnostic uploads when `includeMemoriesAndRecords` is false.
 * Every other tool (including routines, records, notebooks, files, memory, sandbox, media,
 * and any newly added or unrecognized future tool) is stripped down to safe diagnostic metadata
 * unless the user explicitly checks the extra-data sub-opt-in.
 */
export const SAFE_DIAGNOSTIC_TOOL_NAMES: ReadonlySet<string> = new Set([
  'module_directory',
  'app_module_details',
  'web_search',
]);

const ROUTINE_TOOL_NAMES = new Set(['routines_list', 'routine_save', 'routine_delete']);

const TOOL_RUN_SAFE_KEYS = new Set(['id', 'name', 'status', 'durationMs', 'usage', 'error']);
const TOOL_CALL_SAFE_KEYS = new Set(['id', 'name']);

const TOOL_ARG_SAFE_KEYS = new Set([
  'module',
  'path',
  'operation',
  'recordId',
  'parentContextId',
  'contextId',
  'limit',
  'offset',
  'cursor',
  'replaceData',
  'keepOriginalFiles',
  'shared',
  'mode',
  'format',
  'attachmentId',
  'mimeType',
]);

const TOOL_RESULT_SAFE_KEYS = new Set([
  'ok',
  'status',
  'code',
  'module',
  'path',
  'operation',
  'recordId',
  'reviewId',
  'reviewIds',
  'receiptId',
  'receiptIds',
  'operationId',
  'count',
  'total',
  'totalCount',
  'unreadCount',
  'truncated',
  'hasMore',
  'nextCursor',
  'exitCode',
  'timedOut',
  'durationMs',
  'savedCount',
  'updatedCount',
  'deletedCount',
  'duplicateCount',
  'pendingCount',
  'waitCode',
]);

const TOOL_RESULT_STRING_ARRAY_KEYS = new Set(['reviewIds', 'receiptIds']);

function isSafeDiagnosticTool(name: unknown): boolean {
  return typeof name === 'string' && SAFE_DIAGNOSTIC_TOOL_NAMES.has(name);
}

interface ConversationTraceGraph {
  traces: AnyTraceRecord[];
  messageIds: Set<string>;
  traceIds: Set<string>;
  linkedAppIds: Set<string>;
  linkedVersionsByApp: Map<string, Set<string>>;
  linkedJobs: BackgroundJob[];
}

function resolveBundleScope(params: {
  scope?: FeedbackScope;
  conversation?: Conversation;
  messages?: Message[];
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
}): {
  scope: FeedbackScope;
  conversation?: Conversation;
  messages: Message[];
  conversationId?: string;
  extraTraceIds: string[];
  jobOnly: boolean;
} {
  const scope: FeedbackScope =
    params.scope ??
    (params.conversation
      ? { kind: 'conversation', conversationId: params.conversation.id }
      : params.failure?.jobId
        ? { kind: 'job', jobId: params.failure.jobId, conversationId: null }
        : { kind: 'general', conversationId: null });

  if (scope.kind === 'job') {
    const extraTraceIds = [
      ...new Set([scope.jobId, params.targetTraceId, params.failure?.jobId].filter((id): id is string => Boolean(id))),
    ];
    return {
      scope,
      conversation: undefined,
      messages: [],
      conversationId: undefined,
      extraTraceIds,
      jobOnly: true,
    };
  }

  if (scope.kind === 'general') {
    const extraTraceIds = [
      ...new Set([params.targetTraceId, params.failure?.jobId].filter((id): id is string => Boolean(id))),
    ];
    return {
      scope,
      conversation: undefined,
      messages: [],
      conversationId: undefined,
      extraTraceIds,
      jobOnly: true,
    };
  }

  const conversation = params.conversation?.id === scope.conversationId ? params.conversation : undefined;
  const messages = (params.messages ?? []).filter(m => !m.conversationId || m.conversationId === scope.conversationId);
  const extraTraceIds = [
    ...new Set([params.targetTraceId, params.failure?.jobId].filter((id): id is string => Boolean(id))),
  ];
  return {
    scope,
    conversation,
    messages,
    conversationId: scope.conversationId,
    extraTraceIds,
    jobOnly: false,
  };
}

async function collectConversationTraceGraph(
  owner: string,
  conversationId: string | undefined,
  messages: readonly Message[],
  jobs: readonly BackgroundJob[] = [],
  extraTraceIds: readonly string[] = [],
  options?: { jobOnly?: boolean },
): Promise<ConversationTraceGraph> {
  const jobOnly = Boolean(options?.jobOnly);
  const allRaw =
    typeof browserData.allTraces === 'function'
      ? await browserData.allTraces(owner).catch(() => [] as AnyTraceRecord[])
      : conversationId
        ? ((await browserData.runs(conversationId, owner).catch(() => [])) as AnyTraceRecord[])
        : [];
  const all = Array.isArray(allRaw) ? allRaw : [];

  const messageIds = new Set(jobOnly ? [] : messages.map(m => m.id));
  const traceIds = new Set<string>(extraTraceIds.filter(Boolean));
  const linkedAppIds = new Set<string>();
  const linkedVersionsByApp = new Map<string, Set<string>>();

  if (!jobOnly) {
    for (const m of messages) {
      if (m.runId) traceIds.add(m.runId);
      for (const id of m.appBuildJobIds ?? []) traceIds.add(id);
    }
  }

  const recordAppLink = (appId: string | undefined, versionId: string | undefined): void => {
    if (!appId) return;
    linkedAppIds.add(appId);
    if (versionId) {
      let versions = linkedVersionsByApp.get(appId);
      if (!versions) {
        versions = new Set<string>();
        linkedVersionsByApp.set(appId, versions);
      }
      versions.add(versionId);
    }
  };

  const jobMatches = (job: BackgroundJob): boolean => {
    const parentId = jobParentJobId(job);
    if (jobOnly) {
      return traceIds.has(job.id) || Boolean(parentId && traceIds.has(parentId));
    }
    const jobConvId = jobConversationId(job);
    // Reject jobs explicitly owned by another conversation first; never admit via shared appId.
    if (conversationId && jobConvId && jobConvId !== conversationId) return false;
    const jobMsgId = jobUserMessageId(job);
    return (
      Boolean(conversationId && jobConvId === conversationId) ||
      Boolean(jobMsgId && messageIds.has(jobMsgId)) ||
      traceIds.has(job.id) ||
      Boolean(parentId && traceIds.has(parentId))
    );
  };

  const traceMatches = (trace: AnyTraceRecord): boolean => {
    const traceId = trace.traceId || trace.id || '';
    const parentJobId = 'parentJobId' in trace ? str(trace.parentJobId) : undefined;
    if (jobOnly) {
      return (traceId !== '' && traceIds.has(traceId)) || Boolean(parentJobId && traceIds.has(parentJobId));
    }
    const traceConvId = str(trace.conversationId);
    // Reject traces explicitly owned by another conversation first; never admit via shared appId.
    if (conversationId && traceConvId && traceConvId !== conversationId) return false;
    const msgId =
      ('messageId' in trace ? str(trace.messageId) : undefined) ??
      ('userMessageId' in trace ? str(trace.userMessageId) : undefined);
    const assistantMsgId = 'assistantMessageId' in trace ? str(trace.assistantMessageId) : undefined;
    return (
      Boolean(conversationId && traceConvId === conversationId) ||
      (traceId !== '' && traceIds.has(traceId)) ||
      Boolean(parentJobId && traceIds.has(parentJobId)) ||
      Boolean(msgId && messageIds.has(msgId)) ||
      Boolean(assistantMsgId && messageIds.has(assistantMsgId))
    );
  };

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const job of jobs) {
      if (!jobMatches(job)) continue;
      if (!traceIds.has(job.id)) {
        traceIds.add(job.id);
        changed = true;
      }
      if (job.publicationJob?.id) {
        const pubConvId = jobConversationId(job.publicationJob);
        if ((!conversationId || !pubConvId || pubConvId === conversationId) && !traceIds.has(job.publicationJob.id)) {
          traceIds.add(job.publicationJob.id);
          changed = true;
        }
      }
      recordAppLink(jobAppId(job), jobAppVersionId(job));
    }
    for (const trace of all) {
      if (!traceMatches(trace)) continue;
      const traceId = trace.traceId || trace.id || '';
      if (traceId && !traceIds.has(traceId)) {
        traceIds.add(traceId);
        changed = true;
      }
      const appId = 'appId' in trace ? str(trace.appId) : undefined;
      const versionId = 'versionId' in trace ? str(trace.versionId) : undefined;
      recordAppLink(appId, versionId);
      if (trace.kind === 'assistant.turn' && Array.isArray(trace.queuedApps)) {
        for (const q of trace.queuedApps) {
          if (q.jobId && !traceIds.has(q.jobId)) {
            traceIds.add(q.jobId);
            changed = true;
          }
          if (q.buildJobId && !traceIds.has(q.buildJobId)) {
            traceIds.add(q.buildJobId);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  const seen = new Map<string, AnyTraceRecord>();
  for (const trace of all) {
    if (!traceMatches(trace)) continue;
    const key = trace.traceId || trace.id || `${trace.kind}:${trace.createdAt}:${seen.size}`;
    seen.set(key, trace);
  }
  const traces = [...seen.values()].sort(
    (a, b) =>
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      String(a.id ?? a.traceId ?? '').localeCompare(String(b.id ?? b.traceId ?? '')),
  );
  const linkedJobs = jobs.filter(jobMatches);
  for (const job of linkedJobs) {
    traceIds.add(job.id);
    recordAppLink(jobAppId(job), jobAppVersionId(job));
  }

  return { traces, messageIds, traceIds, linkedAppIds, linkedVersionsByApp, linkedJobs };
}

/** Collects traces belonging to a conversation: assistant turns, captures, and linked app jobs. */
export async function collectConversationTraces(
  owner: string,
  conversationId: string | undefined,
  messages: readonly Message[],
  jobs: readonly BackgroundJob[] = [],
  extraTraceIds: readonly string[] = [],
): Promise<AnyTraceRecord[]> {
  return (await collectConversationTraceGraph(owner, conversationId, messages, jobs, extraTraceIds)).traces;
}

export interface ConversationBundleSources {
  owner: string;
  conversation?: Conversation;
  safeMessages: Array<Record<string, unknown>>;
  traces: AnyTraceRecord[];
  linkedJobs: BackgroundJob[];
  linkedApps: Array<Record<string, unknown>>;
  linkedAppVersions: Array<Record<string, unknown>>;
  linkedMemories: Memory[];
  linkedReviews: Array<Record<string, unknown>>;
  linkedReceipts: Array<Record<string, unknown>>;
}

export interface SerializedConversationBundle {
  bundle: SharedFeedbackBundle;
  json: string;
  bytes: number;
}

export async function fetchConversationBundleData(params: {
  owner: string;
  scope?: FeedbackScope;
  conversation?: Conversation;
  messages?: Message[];
  jobs: BackgroundJob[];
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
}): Promise<ConversationBundleSources> {
  const { owner, jobs } = params;
  const resolved = resolveBundleScope(params);
  const { conversation, messages, conversationId, extraTraceIds, jobOnly } = resolved;
  const safeList = async (path: 'app' | 'appVersion' | 'review' | 'receipt') =>
    typeof browserData.listBriandPath === 'function'
      ? browserData.listBriandPath<Record<string, unknown>>(path, owner).catch(() => [])
      : [];

  const [graph, appRows, appVersionRows, allMemories, reviewRows, receiptRows] = await Promise.all([
    collectConversationTraceGraph(owner, conversationId, messages, jobs, extraTraceIds, { jobOnly }),
    safeList('app'),
    safeList('appVersion'),
    jobOnly ? Promise.resolve([] as Memory[]) : browserData.memories(owner).catch(() => [] as Memory[]),
    safeList('review'),
    jobOnly ? Promise.resolve([] as Array<{ id: string; data: Record<string, unknown> }>) : safeList('receipt'),
  ]);
  const { traces, messageIds, traceIds, linkedAppIds, linkedVersionsByApp, linkedJobs } = graph;

  const rawLinkedApps = appRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(row => {
      const appId = str(row.appId);
      const buildJobId = str(row.buildJobId);
      return Boolean((appId && linkedAppIds.has(appId)) || (buildJobId && traceIds.has(buildJobId)));
    });
  for (const app of rawLinkedApps) {
    const appId = str(app.appId);
    if (appId) linkedAppIds.add(appId);
  }

  // Only include app versions attributable to this report: either explicitly pinned by a scoped
  // trace/job, or (for legacy completed builds lacking a recorded versionId) the app's current
  // version when a scoped completed apps.build trace/job matches both app.buildJobId and appId.
  const allowedVersionsByApp = new Map<string, Set<string>>();
  for (const [appId, versions] of linkedVersionsByApp) {
    if (versions.size > 0) allowedVersionsByApp.set(appId, new Set(versions));
  }
  for (const app of rawLinkedApps) {
    const appId = str(app.appId);
    const buildJobId = str(app.buildJobId);
    const currentVersion = str(app.currentVersion);
    if (!appId || !buildJobId || !currentVersion || !traceIds.has(buildJobId)) continue;
    const hasExplicitVersionForBuild =
      traces.some(
        t =>
          t.kind === 'apps.build' &&
          (str(t.traceId) ?? str(t.id)) === buildJobId &&
          str(t.appId) === appId &&
          Boolean(str(t.versionId)),
      ) ||
      linkedJobs.some(
        j => j.kind === 'apps.build' && j.id === buildJobId && jobAppId(j) === appId && Boolean(jobAppVersionId(j)),
      );
    if (hasExplicitVersionForBuild) continue;
    const hasNonCompletedTraceForBuild = traces.some(
      t =>
        t.kind === 'apps.build' &&
        (str(t.traceId) ?? str(t.id)) === buildJobId &&
        str(t.appId) === appId &&
        t.status !== 'completed',
    );
    const hasCompletedBuildInScope =
      traces.some(
        t =>
          t.kind === 'apps.build' &&
          t.status === 'completed' &&
          (str(t.traceId) ?? str(t.id)) === buildJobId &&
          str(t.appId) === appId,
      ) ||
      (!hasNonCompletedTraceForBuild &&
        linkedJobs.some(
          j => j.kind === 'apps.build' && j.status === 'succeeded' && j.id === buildJobId && jobAppId(j) === appId,
        ));
    if (hasCompletedBuildInScope) {
      let allowed = allowedVersionsByApp.get(appId);
      if (!allowed) {
        allowed = new Set<string>();
        allowedVersionsByApp.set(appId, allowed);
      }
      allowed.add(currentVersion);
    }
  }

  const linkedApps = rawLinkedApps.map(row => {
    // An unscoped current version also owns the live name, description, manifest, verification,
    // and publication metadata; return only stable app identifiers unless the live state is in scope.
    const appId = str(row.appId);
    const buildJobId = str(row.buildJobId);
    const currentVersion = str(row.currentVersion);
    const versions = appId ? allowedVersionsByApp.get(appId) : undefined;
    const publishedVersion = str(row.publishedVersion);
    const publicationJobId = str(row.publicationJobId);
    const currentVersionOutOfScope = Boolean(currentVersion && !versions?.has(currentVersion));
    const unversionedOutOfScope = Boolean(
      !currentVersion &&
        ((publishedVersion && !versions?.has(publishedVersion)) ||
          (buildJobId && !traceIds.has(buildJobId)) ||
          (!buildJobId && (!versions || versions.size === 0))),
    );
    if (currentVersionOutOfScope || unversionedOutOfScope) {
      return (appId ? { id: row.id, appId } : { id: row.id }) as Record<string, unknown>;
    }
    const copy: Record<string, unknown> = { ...row };
    if (buildJobId && !traceIds.has(buildJobId)) delete copy.buildJobId;
    if (!publishedVersion || !versions?.has(publishedVersion)) {
      delete copy.publishedVersion;
      delete copy.publishedUrl;
      delete copy.publishedAt;
      delete copy.publicationJobId;
    } else if (publicationJobId && !traceIds.has(publicationJobId)) {
      delete copy.publicationJobId;
    }
    return copy;
  });

  const linkedAppVersions = appVersionRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(row => {
      const appId = str(row.appId);
      const versionId = str(row.versionId);
      if (!appId || !versionId || !linkedAppIds.has(appId)) return false;
      return Boolean(allowedVersionsByApp.get(appId)?.has(versionId));
    })
    .map(row => {
      if (!('parentVersion' in row)) return row;
      const appId = str(row.appId);
      const parentVersion = str(row.parentVersion);
      if (parentVersion && appId && allowedVersionsByApp.get(appId)?.has(parentVersion)) return row;
      const { parentVersion: _omittedParentVersion, ...scoped } = row;
      return scoped;
    });

  const recalledMemIds = new Set<string>();
  for (const trace of traces) {
    if (trace.kind === 'assistant.turn') {
      for (const id of trace.recalledMemoryIds ?? []) recalledMemIds.add(id);
    }
  }
  const linkedMemories = allMemories.filter(mem => {
    const rec = mem as unknown as Record<string, unknown>;
    if (recalledMemIds.has(mem.id) || (conversationId && rec.conversationId === conversationId)) return true;
    const ev = isRecord(rec.evidence) ? rec.evidence : undefined;
    return Boolean(
      ev &&
        conversationId &&
        (ev.conversationId === conversationId ||
          (Array.isArray(ev.sourceConversationIds) && ev.sourceConversationIds.includes(conversationId))),
    );
  });

  const matchesEvidence = (ev: unknown) =>
    isRecord(ev) &&
    !(conversationId && str(ev.conversationId) && str(ev.conversationId) !== conversationId) &&
    Boolean(
      (conversationId && ev.conversationId === conversationId) ||
        (typeof ev.messageId === 'string' && messageIds.has(ev.messageId)),
    );

  const linkedReviews = reviewRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(
      row =>
        (typeof row.jobId === 'string' && traceIds.has(row.jobId)) ||
        (isRecord(row.candidate) && matchesEvidence(row.candidate.evidence)),
    );
  const linkedReceipts = receiptRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(row => matchesEvidence(row.evidence));

  return {
    owner,
    conversation,
    safeMessages: messages.map(sanitizeMessageForBundle),
    traces,
    linkedJobs,
    linkedApps,
    linkedAppVersions,
    linkedMemories,
    linkedReviews,
    linkedReceipts,
  };
}

export function buildConversationBundle(
  sources: ConversationBundleSources,
  params: {
    briandVersion?: string;
    rating: FeedbackRating;
    note?: string;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
    includeDiagnostics: boolean;
    feedbackId?: string;
    submittedAt?: string;
  },
): SerializedConversationBundle {
  const on = params.includeDiagnostics;
  const includedSections: FeedbackIncludedSections = {
    messages: on,
    traces: on,
    apps: on,
    memoriesAndReceipts: on,
  };
  const trimmedNote = params.note?.trim();
  const summary: FeedbackBundleSummary = {
    conversationTitle:
      sources.conversation?.title ||
      params.failure?.title ||
      (params.failure?.jobKind ? `Failed ${params.failure.jobKind}` : 'Issue report'),
    messageCount: on ? sources.safeMessages.length : 0,
    traceCount: on ? sources.traces.length : 0,
    appCount: on ? sources.linkedApps.length : 0,
    appVersionCount: on ? sources.linkedAppVersions.length : 0,
    memoryCount: on ? sources.linkedMemories.length : 0,
    reviewCount: on ? sources.linkedReviews.length : 0,
    receiptCount: on ? sources.linkedReceipts.length : 0,
    jobCount: on ? sources.linkedJobs.length : 0,
    approxBytes: 0,
  };

  const rawBundle: SharedFeedbackBundle = {
    schemaVersion: 1,
    feedbackId: params.feedbackId ?? `fb-${crypto.randomUUID()}`,
    submittedAt: params.submittedAt ?? new Date().toISOString(),
    ...(params.briandVersion ? { briandVersion: params.briandVersion } : {}),
    ownerDid: sources.owner,
    rating: params.rating,
    ...(trimmedNote ? { note: trimmedNote.slice(0, 4000) } : {}),
    ...(params.targetMessageId ? { targetMessageId: params.targetMessageId } : {}),
    ...(params.targetTraceId ? { targetTraceId: params.targetTraceId } : {}),
    ...(params.failure ? { failure: params.failure } : {}),
    includedSections,
    summary,
    ...(on
      ? {
          ...(sources.conversation ? { conversation: sources.conversation as unknown as Record<string, unknown> } : {}),
          messages: sources.safeMessages,
          traces: sources.traces,
          jobs: sources.linkedJobs as unknown as Array<Record<string, unknown>>,
          apps: sources.linkedApps,
          appVersions: sources.linkedAppVersions,
          memories: sources.linkedMemories as unknown as Array<Record<string, unknown>>,
          reviews: sources.linkedReviews,
          receipts: sources.linkedReceipts,
        }
      : {}),
  };

  const bundle = redactSecrets(rawBundle);
  const compactBytes = utf8ByteLength(JSON.stringify(bundle));
  bundle.summary.approxBytes = compactBytes;
  const json = JSON.stringify(bundle, null, 2);
  return { bundle, json, bytes: compactBytes + String(compactBytes).length - 1 };
}

export function createFallbackBundleSources(params: {
  owner: string;
  scope?: FeedbackScope;
  conversation?: Conversation;
  messages?: Message[];
  jobs?: BackgroundJob[];
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
}): ConversationBundleSources {
  const resolved = resolveBundleScope(params);
  const targetIds = new Set(resolved.extraTraceIds);
  const messageIds = new Set(resolved.messages.map(m => m.id));
  const linkedJobs = (params.jobs ?? []).filter(job => {
    const parentId = jobParentJobId(job);
    if (resolved.jobOnly) return targetIds.has(job.id) || Boolean(parentId && targetIds.has(parentId));
    const jobConvId = jobConversationId(job);
    if (resolved.conversationId && jobConvId && jobConvId !== resolved.conversationId) return false;
    const jobMsgId = jobUserMessageId(job);
    return (
      Boolean(resolved.conversationId && jobConvId === resolved.conversationId) ||
      Boolean(jobMsgId && messageIds.has(jobMsgId)) ||
      targetIds.has(job.id) ||
      Boolean(parentId && targetIds.has(parentId))
    );
  });
  return {
    owner: params.owner,
    conversation: resolved.conversation,
    safeMessages: resolved.messages.map(sanitizeMessageForBundle),
    traces: [],
    linkedJobs,
    linkedApps: [],
    linkedAppVersions: [],
    linkedMemories: [],
    linkedReviews: [],
    linkedReceipts: [],
  };
}

function pickKeys(source: Record<string, unknown>, allowed: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (allowed.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

function stripReviewCandidatePayloads(review: Record<string, unknown>): Record<string, unknown> {
  const out = pickKeys(review, REVIEW_SAFE_KEYS);
  if (isRecord(review.candidate)) {
    out.candidate = pickKeys(review.candidate, REVIEW_CANDIDATE_SAFE_KEYS);
  }
  return out;
}

function stripReceiptRecordPayloads(receipt: Record<string, unknown>): Record<string, unknown> {
  return pickKeys(receipt, RECEIPT_SAFE_KEYS);
}

function isSafeToolScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function pickSafeToolKeys(
  source: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  stringArrayKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!allowed.has(key) || value === undefined) continue;
    if (isSafeToolScalar(value)) {
      out[key] = value;
    } else if (stringArrayKeys?.has(key) && Array.isArray(value)) {
      out[key] = value.filter((item): item is string => typeof item === 'string');
    }
  }
  return out;
}

function sanitizeToolArguments(rawArgs: unknown): Record<string, unknown> {
  if (!isRecord(rawArgs)) return { omittedPayload: true };
  const out = pickSafeToolKeys(rawArgs, TOOL_ARG_SAFE_KEYS);
  if (Array.isArray(rawArgs.candidates)) {
    out.candidateCount = rawArgs.candidates.length;
    out.candidates = rawArgs.candidates.filter(isRecord).map(c => pickSafeToolKeys(c, REVIEW_CANDIDATE_SAFE_KEYS));
  }
  if (Array.isArray(rawArgs.records)) out.recordCount = rawArgs.records.length;
  if (Array.isArray(rawArgs.items)) out.itemCount = rawArgs.items.length;
  if (Array.isArray(rawArgs.ids)) out.idCount = rawArgs.ids.length;
  out.omittedPayload = true;
  return out;
}

function sanitizeToolResult(rawResult: unknown): Record<string, unknown> {
  if (Array.isArray(rawResult)) return { count: rawResult.length, omittedPayload: true };
  if (!isRecord(rawResult)) return { omittedPayload: true };
  const out = pickSafeToolKeys(rawResult, TOOL_RESULT_SAFE_KEYS, TOOL_RESULT_STRING_ARRAY_KEYS);
  if (Array.isArray(rawResult.records)) out.recordCount = rawResult.records.length;
  if (Array.isArray(rawResult.items)) out.itemCount = rawResult.items.length;
  if (Array.isArray(rawResult.files)) out.fileCount = rawResult.files.length;
  if (Array.isArray(rawResult.pages)) out.pageCount = rawResult.pages.length;
  if (Array.isArray(rawResult.memories)) out.memoryCount = rawResult.memories.length;
  if (Array.isArray(rawResult.matches)) out.matchCount = rawResult.matches.length;
  if (Array.isArray(rawResult.results)) out.resultCount = rawResult.results.length;
  if (Array.isArray(rawResult.outcomes)) out.outcomeCount = rawResult.outcomes.length;
  if (Array.isArray(rawResult.routines)) out.routineCount = rawResult.routines.length;
  if (Array.isArray(rawResult.recentBriefings)) out.briefingCount = rawResult.recentBriefings.length;
  else if (Array.isArray(rawResult.briefings)) out.briefingCount = rawResult.briefings.length;
  if (Array.isArray(rawResult.apps)) out.appCount = rawResult.apps.length;
  out.omittedPayload = true;
  return out;
}

function stripToolRunMemoriesAndRecords(run: unknown): unknown {
  if (!isRecord(run) || isSafeDiagnosticTool(run.name)) return run;
  const out = pickKeys(run, TOOL_RUN_SAFE_KEYS);
  out.arguments = sanitizeToolArguments(run.arguments);
  if (run.result !== undefined) {
    out.result = sanitizeToolResult(run.result);
  }
  return out;
}

function stripToolRunsMemoriesAndRecords(toolRuns: unknown): unknown {
  if (!Array.isArray(toolRuns)) return toolRuns;
  return toolRuns.map(stripToolRunMemoriesAndRecords);
}

function stripToolCallMemoriesAndRecords(call: unknown): unknown {
  if (!isRecord(call) || isSafeDiagnosticTool(call.name)) return call;
  const out = pickKeys(call, TOOL_CALL_SAFE_KEYS);
  if (typeof call.arguments === 'string') {
    try {
      const parsed: unknown = JSON.parse(call.arguments);
      out.arguments = isRecord(parsed) ? JSON.stringify(sanitizeToolArguments(parsed)) : '[omitted-tool-payload]';
    } catch {
      out.arguments = '[omitted-tool-payload]';
    }
  } else {
    out.arguments = JSON.stringify(sanitizeToolArguments(call.arguments));
  }
  return out;
}

function stripRoundsMemoriesAndRecords(rounds: unknown): unknown {
  if (!Array.isArray(rounds)) return rounds;
  return rounds.map(round => {
    if (!isRecord(round)) return round;
    const copy: Record<string, unknown> = { ...round };
    if (Array.isArray(copy.toolCalls)) {
      copy.toolCalls = copy.toolCalls.map(stripToolCallMemoriesAndRecords);
    }
    if (Array.isArray(copy.toolRuns)) {
      copy.toolRuns = stripToolRunsMemoriesAndRecords(copy.toolRuns);
    }
    if (Array.isArray(copy.subagents)) {
      copy.subagents = copy.subagents.map(sub => {
        if (!isRecord(sub)) return sub;
        const subCopy: Record<string, unknown> = { ...sub };
        if (Array.isArray(subCopy.toolCalls)) {
          subCopy.toolCalls = subCopy.toolCalls.map(stripToolCallMemoriesAndRecords);
        }
        if (Array.isArray(subCopy.toolRuns)) subCopy.toolRuns = stripToolRunsMemoriesAndRecords(subCopy.toolRuns);
        if (Array.isArray(subCopy.rounds)) subCopy.rounds = stripRoundsMemoriesAndRecords(subCopy.rounds);
        return subCopy;
      });
    }
    return copy;
  });
}

function stripTraceMemoriesAndRecords(trace: AnyTraceRecord): AnyTraceRecord {
  const copy: Record<string, unknown> = { ...(trace as unknown as Record<string, unknown>) };
  delete copy.recalledMemories;
  delete copy.saves;
  delete copy.outcomes;
  delete copy.candidateData;
  if (Array.isArray(copy.referencedRecords)) {
    copy.referencedRecords = copy.referencedRecords
      .filter(isRecord)
      .map(rec => pickKeys(rec, REFERENCED_RECORD_SAFE_KEYS));
  }
  if (copy.kind === 'memory.dream' && Array.isArray(copy.actions)) {
    copy.actions = copy.actions.map(action => {
      if (!isRecord(action)) return action;
      const { content: _c, previousContent: _pc, keywords: _kw, ...rest } = action;
      return rest;
    });
  }
  if (Array.isArray(copy.toolCalls)) {
    copy.toolCalls = copy.toolCalls.map(stripToolCallMemoriesAndRecords);
  }
  if (Array.isArray(copy.toolRuns)) {
    copy.toolRuns = stripToolRunsMemoriesAndRecords(copy.toolRuns);
  }
  if (Array.isArray(copy.rounds)) {
    copy.rounds = stripRoundsMemoriesAndRecords(copy.rounds);
  }
  if (Array.isArray(copy.passes)) {
    copy.passes = copy.passes.map(pass => {
      if (!isRecord(pass)) return pass;
      const passCopy: Record<string, unknown> = { ...pass };
      delete passCopy.recalledMemories;
      delete passCopy.saves;
      delete passCopy.outcomes;
      delete passCopy.candidateData;
      if (Array.isArray(passCopy.toolCalls)) {
        passCopy.toolCalls = passCopy.toolCalls.map(stripToolCallMemoriesAndRecords);
      }
      if (Array.isArray(passCopy.toolRuns)) passCopy.toolRuns = stripToolRunsMemoriesAndRecords(passCopy.toolRuns);
      if (Array.isArray(passCopy.rounds)) passCopy.rounds = stripRoundsMemoriesAndRecords(passCopy.rounds);
      return passCopy;
    });
  }
  if (Array.isArray(copy.planningAttempts)) {
    copy.planningAttempts = copy.planningAttempts.map(attempt => {
      if (!isRecord(attempt)) return attempt;
      const attemptCopy: Record<string, unknown> = { ...attempt };
      if (Array.isArray(attemptCopy.toolCalls)) {
        attemptCopy.toolCalls = attemptCopy.toolCalls.map(stripToolCallMemoriesAndRecords);
      }
      if (Array.isArray(attemptCopy.toolRuns)) {
        attemptCopy.toolRuns = stripToolRunsMemoriesAndRecords(attemptCopy.toolRuns);
      }
      if (Array.isArray(attemptCopy.rounds)) {
        attemptCopy.rounds = stripRoundsMemoriesAndRecords(attemptCopy.rounds);
      }
      return attemptCopy;
    });
  }
  return copy as unknown as AnyTraceRecord;
}

function stripJobMemoriesAndRecords(job: Record<string, unknown>): Record<string, unknown> {
  const jobCopy: Record<string, unknown> = { ...job };
  if (jobCopy.kind === 'routine.run') {
    delete jobCopy.title;
  }
  if (!isRecord(jobCopy.result)) return jobCopy;
  const resultCopy: Record<string, unknown> = { ...jobCopy.result };
  delete resultCopy.recalledMemories;
  delete resultCopy.memories;
  delete resultCopy.saves;
  delete resultCopy.outcomes;
  delete resultCopy.candidateData;
  delete resultCopy.records;
  delete resultCopy.record;
  delete resultCopy.routines;
  delete resultCopy.routine;
  delete resultCopy.briefings;
  delete resultCopy.recentBriefings;
  delete resultCopy.briefing;
  if (jobCopy.kind === 'routine.run') {
    delete resultCopy.summary;
    delete resultCopy.headline;
    delete resultCopy.markdown;
  }
  if (isRecord(resultCopy.run)) {
    resultCopy.run = stripTraceMemoriesAndRecords(resultCopy.run as unknown as AnyTraceRecord);
  }
  if (Array.isArray(resultCopy.reviews)) {
    resultCopy.reviews = resultCopy.reviews.map(item => (isRecord(item) ? stripReviewCandidatePayloads(item) : item));
  }
  if (isRecord(resultCopy.review)) {
    resultCopy.review = stripReviewCandidatePayloads(resultCopy.review);
  }
  if (Array.isArray(resultCopy.receipts)) {
    resultCopy.receipts = resultCopy.receipts.map(item => (isRecord(item) ? stripReceiptRecordPayloads(item) : item));
  }
  if (isRecord(resultCopy.receipt)) {
    resultCopy.receipt = stripReceiptRecordPayloads(resultCopy.receipt);
  }
  return { ...jobCopy, result: resultCopy };
}

function stripMemoriesAndRecordPayloads(bundle: FeedbackUploadFullBundle): void {
  delete bundle.memories;
  bundle.includedSections = {
    ...bundle.includedSections,
    memoriesAndReceipts: false,
  };
  if (bundle.traces) {
    bundle.traces = bundle.traces.map(stripTraceMemoriesAndRecords);
  }
  if (bundle.jobs) {
    bundle.jobs = bundle.jobs.map(stripJobMemoriesAndRecords);
  }
  if (bundle.reviews) {
    bundle.reviews = bundle.reviews.map(stripReviewCandidatePayloads);
  }
  if (bundle.receipts) {
    bundle.receipts = bundle.receipts.map(stripReceiptRecordPayloads);
  }
}

function hasStrippedToolArgs(rawArgs: unknown): boolean {
  if (rawArgs === undefined || rawArgs === null) return false;
  if (!isRecord(rawArgs)) return true;
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    if (key === 'candidates' && Array.isArray(value)) {
      for (const item of value) {
        if (!isRecord(item)) return true;
        for (const [ck, cv] of Object.entries(item)) {
          if (cv === undefined) continue;
          if (!REVIEW_CANDIDATE_SAFE_KEYS.has(ck) || !isSafeToolScalar(cv)) return true;
        }
      }
      continue;
    }
    if (!TOOL_ARG_SAFE_KEYS.has(key) || !isSafeToolScalar(value)) {
      if (Array.isArray(value) && value.length === 0) continue;
      return true;
    }
  }
  return false;
}

function hasStrippedToolResult(rawResult: unknown): boolean {
  if (rawResult === undefined || rawResult === null) return false;
  if (Array.isArray(rawResult)) return rawResult.length > 0;
  if (!isRecord(rawResult)) return true;
  for (const [key, value] of Object.entries(rawResult)) {
    if (value === undefined) continue;
    if (TOOL_RESULT_SAFE_KEYS.has(key)) {
      if (isSafeToolScalar(value)) continue;
      if (TOOL_RESULT_STRING_ARRAY_KEYS.has(key) && Array.isArray(value) && value.every(v => typeof v === 'string')) {
        continue;
      }
      return true;
    }
    if (Array.isArray(value) && value.length === 0) continue;
    return true;
  }
  return false;
}

function parseToolCallArgs(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function collectExtraToolPayloadCounts(
  traceObj: Record<string, unknown>,
  prefix: string,
  routineKeys: Set<string>,
  briefingKeys: Set<string>,
  toolPayloadKeys: Set<string>,
): void {
  const seenToolRunIds = new Set<string>();

  const inspectToolRun = (item: unknown, pathKey: string): void => {
    if (!isRecord(item)) return;
    const name = str(item.name) ?? '';
    const runId = str(item.id);
    if (runId) seenToolRunIds.add(runId);
    if (isSafeDiagnosticTool(name)) return;
    const dedupeKey = runId ? `id:${runId}` : pathKey;

    if (ROUTINE_TOOL_NAMES.has(name)) {
      let countedRoutineFromResult = false;
      if (isRecord(item.result)) {
        if (Array.isArray(item.result.routines)) {
          for (let i = 0; i < item.result.routines.length; i++) {
            const r = item.result.routines[i];
            const key = isRecord(r) ? (str(r.id) ?? str(r.name) ?? `${dedupeKey}:r:${i}`) : `${dedupeKey}:r:${i}`;
            routineKeys.add(key);
          }
          if (item.result.routines.length > 0) countedRoutineFromResult = true;
        }
        if (isRecord(item.result.routine)) {
          const r = item.result.routine;
          routineKeys.add(str(r.id) ?? str(r.name) ?? `${dedupeKey}:r`);
          countedRoutineFromResult = true;
        }
        const briefings = Array.isArray(item.result.recentBriefings)
          ? item.result.recentBriefings
          : Array.isArray(item.result.briefings)
            ? item.result.briefings
            : undefined;
        if (briefings) {
          for (let i = 0; i < briefings.length; i++) {
            const b = briefings[i];
            const key = isRecord(b) ? (str(b.id) ?? `${dedupeKey}:b:${i}`) : `${dedupeKey}:b:${i}`;
            briefingKeys.add(key);
          }
        }
      }
      if (
        !countedRoutineFromResult &&
        isRecord(item.arguments) &&
        (typeof item.arguments.prompt === 'string' || typeof item.arguments.name === 'string')
      ) {
        routineKeys.add(str(item.arguments.routineId) ?? str(item.arguments.name) ?? `${dedupeKey}:r-arg`);
      }
      return;
    }

    if (hasStrippedToolArgs(item.arguments) || hasStrippedToolResult(item.result)) {
      toolPayloadKeys.add(dedupeKey);
    }
  };

  const inspectToolCall = (item: unknown, pathKey: string): void => {
    if (!isRecord(item)) return;
    const runId = str(item.id);
    if (runId && seenToolRunIds.has(runId)) return;
    const name = str(item.name) ?? '';
    if (isSafeDiagnosticTool(name)) return;
    const dedupeKey = runId ? `id:${runId}` : pathKey;
    const parsedArgs = parseToolCallArgs(item.arguments);
    if (ROUTINE_TOOL_NAMES.has(name)) {
      if (isRecord(parsedArgs) && (typeof parsedArgs.prompt === 'string' || typeof parsedArgs.name === 'string')) {
        routineKeys.add(str(parsedArgs.routineId) ?? str(parsedArgs.name) ?? `${dedupeKey}:r-call`);
      }
      return;
    }
    if (hasStrippedToolArgs(parsedArgs)) {
      toolPayloadKeys.add(dedupeKey);
    }
  };

  const inspectRounds = (rounds: unknown, roundsPrefix: string): void => {
    if (!Array.isArray(rounds)) return;
    for (let r = 0; r < rounds.length; r++) {
      const round = rounds[r];
      if (!isRecord(round)) continue;
      if (Array.isArray(round.toolRuns)) {
        for (let i = 0; i < round.toolRuns.length; i++) {
          inspectToolRun(round.toolRuns[i], `${roundsPrefix}:r${r}:tr${i}`);
        }
      }
      if (Array.isArray(round.toolCalls)) {
        for (let i = 0; i < round.toolCalls.length; i++) {
          inspectToolCall(round.toolCalls[i], `${roundsPrefix}:r${r}:tc${i}`);
        }
      }
      if (Array.isArray(round.subagents)) {
        for (let s = 0; s < round.subagents.length; s++) {
          const sub = round.subagents[s];
          if (!isRecord(sub)) continue;
          if (Array.isArray(sub.toolRuns)) {
            for (let i = 0; i < sub.toolRuns.length; i++) {
              inspectToolRun(sub.toolRuns[i], `${roundsPrefix}:r${r}:sub${s}:tr${i}`);
            }
          }
          if (Array.isArray(sub.toolCalls)) {
            for (let i = 0; i < sub.toolCalls.length; i++) {
              inspectToolCall(sub.toolCalls[i], `${roundsPrefix}:r${r}:sub${s}:tc${i}`);
            }
          }
          inspectRounds(sub.rounds, `${roundsPrefix}:r${r}:sub${s}`);
        }
      }
    }
  };

  if (Array.isArray(traceObj.toolRuns)) {
    for (let i = 0; i < traceObj.toolRuns.length; i++) inspectToolRun(traceObj.toolRuns[i], `${prefix}:tr${i}`);
  }
  if (Array.isArray(traceObj.toolCalls)) {
    for (let i = 0; i < traceObj.toolCalls.length; i++) inspectToolCall(traceObj.toolCalls[i], `${prefix}:tc${i}`);
  }
  inspectRounds(traceObj.rounds, `${prefix}:rounds`);
  if (Array.isArray(traceObj.passes)) {
    for (let p = 0; p < traceObj.passes.length; p++) {
      const pass = traceObj.passes[p];
      if (!isRecord(pass)) continue;
      if (Array.isArray(pass.toolRuns)) {
        for (let i = 0; i < pass.toolRuns.length; i++) inspectToolRun(pass.toolRuns[i], `${prefix}:p${p}:tr${i}`);
      }
      if (Array.isArray(pass.toolCalls)) {
        for (let i = 0; i < pass.toolCalls.length; i++) inspectToolCall(pass.toolCalls[i], `${prefix}:p${p}:tc${i}`);
      }
      inspectRounds(pass.rounds, `${prefix}:p${p}:rounds`);
    }
  }
  if (Array.isArray(traceObj.planningAttempts)) {
    for (let a = 0; a < traceObj.planningAttempts.length; a++) {
      const attempt = traceObj.planningAttempts[a];
      if (!isRecord(attempt)) continue;
      if (Array.isArray(attempt.toolRuns)) {
        for (let i = 0; i < attempt.toolRuns.length; i++) {
          inspectToolRun(attempt.toolRuns[i], `${prefix}:pa${a}:tr${i}`);
        }
      }
      if (Array.isArray(attempt.toolCalls)) {
        for (let i = 0; i < attempt.toolCalls.length; i++) {
          inspectToolCall(attempt.toolCalls[i], `${prefix}:pa${a}:tc${i}`);
        }
      }
      inspectRounds(attempt.rounds, `${prefix}:pa${a}:rounds`);
    }
  }
}

export function countUploadMemoriesAndCandidateRecords(
  sources: ConversationBundleSources,
): FeedbackMemoryAndRecordCounts {
  const memoryKeys = new Set<string>();
  const routineKeys = new Set<string>();
  const briefingKeys = new Set<string>();
  const toolPayloadKeys = new Set<string>();
  for (let i = 0; i < sources.linkedMemories.length; i++) {
    const mem = sources.linkedMemories[i] as unknown as Record<string, unknown>;
    memoryKeys.add(str(mem.id) ?? `linked:${i}`);
  }
  for (let t = 0; t < sources.traces.length; t++) {
    const trace = sources.traces[t] as unknown as Record<string, unknown>;
    if (Array.isArray(trace.recalledMemories)) {
      for (let i = 0; i < trace.recalledMemories.length; i++) {
        const item = trace.recalledMemories[i];
        const id = isRecord(item) ? str(item.id) : undefined;
        memoryKeys.add(id ?? `trace:${t}:recalled:${i}`);
      }
    }
    if (trace.kind === 'memory.dream' && Array.isArray(trace.actions)) {
      for (let i = 0; i < trace.actions.length; i++) {
        const action = trace.actions[i];
        if (isRecord(action) && (typeof action.content === 'string' || typeof action.previousContent === 'string')) {
          memoryKeys.add(str(action.memoryId) ?? `trace:${t}:dream:${i}`);
        }
      }
    }
    collectExtraToolPayloadCounts(trace, `trace:${t}`, routineKeys, briefingKeys, toolPayloadKeys);
  }
  for (let j = 0; j < sources.linkedJobs.length; j++) {
    const job = sources.linkedJobs[j]!;
    if (!isRecord(job.result)) continue;
    if (
      job.kind === 'routine.run' &&
      (typeof job.result.summary === 'string' ||
        typeof job.result.headline === 'string' ||
        typeof job.result.markdown === 'string')
    ) {
      briefingKeys.add(str(job.result.briefingId) ?? `job:${job.id}`);
    }
    if (isRecord(job.result.run)) {
      collectExtraToolPayloadCounts(job.result.run, `job:${j}`, routineKeys, briefingKeys, toolPayloadKeys);
    }
  }

  let candidateRecordCount = 0;
  for (const review of sources.linkedReviews) {
    const candidate = isRecord(review.candidate) ? review.candidate : undefined;
    const hasCandidateData =
      (candidate &&
        (candidate.data !== undefined ||
          candidate.candidateData !== undefined ||
          (isRecord(candidate.evidence) &&
            typeof candidate.evidence.excerpt === 'string' &&
            candidate.evidence.excerpt.length > 0))) ||
      review.before !== undefined ||
      review.after !== undefined ||
      review.data !== undefined ||
      review.candidateData !== undefined ||
      (Array.isArray(review.recordChoices) && review.recordChoices.length > 0) ||
      (Array.isArray(review.parentChoices) && review.parentChoices.length > 0);
    if (hasCandidateData) candidateRecordCount += 1;
  }
  for (const receipt of sources.linkedReceipts) {
    const hasRecordPayload =
      receipt.before !== undefined ||
      receipt.after !== undefined ||
      receipt.data !== undefined ||
      receipt.candidateData !== undefined ||
      receipt.detail !== undefined ||
      receipt.title !== undefined ||
      (isRecord(receipt.evidence) &&
        typeof receipt.evidence.excerpt === 'string' &&
        receipt.evidence.excerpt.length > 0);
    if (hasRecordPayload) candidateRecordCount += 1;
  }

  return {
    memoryCount: memoryKeys.size,
    candidateRecordCount,
    routineCount: routineKeys.size,
    briefingCount: briefingKeys.size,
    toolPayloadCount: toolPayloadKeys.size,
  };
}

function scrubUploadString(text: string, ownerDid: string | undefined, stripDataUrls: boolean): string {
  let out = stripDataUrls ? text.replace(INLINE_DATA_URL_RE, '[binary-omitted]') : text;
  if (ownerDid && ownerDid.length >= 8 && out.includes(ownerDid)) {
    out = out.split(ownerDid).join('[redacted-owner]');
  }
  return out;
}

function isBinaryLike(value: unknown): boolean {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
  return false;
}

function scrubUploadValueInternal(
  value: unknown,
  ownerDid: string | undefined,
  stripDataUrls: boolean,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubUploadString(value, ownerDid, stripDataUrls);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (isBinaryLike(value)) return '[binary-omitted]';
  if (depth > 30 || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => scrubUploadValueInternal(item, ownerDid, stripDataUrls, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (DANGEROUS_KEYS.has(key) || key.toLowerCase() === 'ownerdid') continue;
      const scrubbed = scrubUploadValueInternal(item, ownerDid, stripDataUrls, depth + 1, seen);
      if (scrubbed !== undefined) out[key] = scrubbed;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function scrubUploadValue<T>(value: T, ownerDid: string | undefined, stripDataUrls: boolean): T {
  return scrubUploadValueInternal(value, ownerDid, stripDataUrls, 0, new WeakSet<object>()) as T;
}

function sanitizeUploadText(
  text: string | undefined,
  ownerDid: string | undefined,
  maxChars: number,
): string | undefined {
  if (!text) return undefined;
  const cleaned = redactSecretText(scrubUploadString(text, ownerDid, true)).trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

function sanitizeJobSteps(rawSteps: unknown): FeedbackUploadJobStepSummary[] | undefined {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return undefined;
  const out: FeedbackUploadJobStepSummary[] = [];
  for (const step of rawSteps) {
    if (!isRecord(step)) continue;
    const id = str(step.id);
    const status = str(step.status);
    if (!id || !status) continue;
    const stage = str(step.stage);
    out.push({ id, status, ...(stage ? { stage } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function computeDurationMs(startedAt: unknown, endedAt: unknown): number | undefined {
  if (typeof startedAt !== 'string' || typeof endedAt !== 'string') return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

function sanitizeJobSummary(job: BackgroundJob, ownerDid: string | undefined): FeedbackUploadJobSummary {
  const errorCode = str(job.error?.code);
  const errorMessage = sanitizeUploadText(job.error?.message, ownerDid, MAX_FEEDBACK_ERROR_MESSAGE_CHARS);
  const durationMs = computeDurationMs(job.createdAt, job.completedAt || job.updatedAt);
  const steps = sanitizeJobSteps(job.progress?.steps);
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    ...(job.stage ? { stage: job.stage } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(typeof job.attempts === 'number' && Number.isFinite(job.attempts) ? { attempts: job.attempts } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(steps ? { steps } : {}),
  };
}

function collectToolNamesFromList(list: unknown, out: Set<string>): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (!isRecord(item)) continue;
    const name = str(item.name);
    if (name) out.add(name);
  }
}

function collectToolNamesFromRounds(rounds: unknown, out: Set<string>): void {
  if (!Array.isArray(rounds)) return;
  for (const round of rounds) {
    if (!isRecord(round)) continue;
    collectToolNamesFromList(round.toolRuns, out);
    collectToolNamesFromList(round.toolCalls, out);
  }
}

function collectToolNamesFromTrace(trace: AnyTraceRecord): string[] | undefined {
  const names = new Set<string>();
  const rec = trace as unknown as Record<string, unknown>;
  collectToolNamesFromList(rec.toolRuns, names);
  collectToolNamesFromRounds(rec.rounds, names);
  if (Array.isArray(rec.passes)) {
    for (const pass of rec.passes) {
      if (!isRecord(pass)) continue;
      collectToolNamesFromList(pass.toolRuns, names);
      collectToolNamesFromRounds(pass.rounds, names);
    }
  }
  if (Array.isArray(rec.planningAttempts)) {
    for (const attempt of rec.planningAttempts) {
      if (!isRecord(attempt)) continue;
      collectToolNamesFromList(attempt.toolRuns, names);
      collectToolNamesFromRounds(attempt.rounds, names);
    }
  }
  return names.size > 0 ? [...names] : undefined;
}

function extractModelFromTrace(trace: AnyTraceRecord): string | undefined {
  const rec = trace as unknown as Record<string, unknown>;
  const direct = str(rec.model);
  if (direct) return direct;
  if (isRecord(rec.buildModels)) {
    const codeModel = str(rec.buildModels.appCode) ?? str(rec.buildModels.appPlanning);
    if (codeModel) return codeModel;
  }
  if (Array.isArray(rec.rounds)) {
    for (const round of rec.rounds) {
      if (isRecord(round) && str(round.model)) return str(round.model);
    }
  }
  if (Array.isArray(rec.passes)) {
    for (const pass of rec.passes) {
      if (isRecord(pass) && str(pass.model)) return str(pass.model);
    }
  }
  if (Array.isArray(rec.codeAttempts)) {
    for (const attempt of rec.codeAttempts) {
      if (isRecord(attempt) && str(attempt.model)) return str(attempt.model);
    }
  }
  if (Array.isArray(rec.planningAttempts)) {
    for (const attempt of rec.planningAttempts) {
      if (isRecord(attempt) && str(attempt.model)) return str(attempt.model);
    }
  }
  return undefined;
}

function sanitizeTraceSummary(trace: AnyTraceRecord): FeedbackUploadTraceSummary {
  const id = trace.traceId || trace.id || '';
  const model = extractModelFromTrace(trace);
  const status = str(trace.status);
  const errorCode = str(trace.error?.code);
  const durationMs =
    typeof trace.durationMs === 'number' && Number.isFinite(trace.durationMs) && trace.durationMs >= 0
      ? Math.round(trace.durationMs)
      : undefined;
  const toolNames = collectToolNamesFromTrace(trace);
  return {
    id,
    kind: trace.kind,
    ...(model ? { model } : {}),
    ...(status ? { status } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolNames ? { toolNames } : {}),
  };
}

function sanitizeReviewSummary(row: Record<string, unknown>): FeedbackUploadReviewSummary | undefined {
  const candidate = isRecord(row.candidate) ? row.candidate : undefined;
  const reviewId = str(row.reviewId) ?? str(row.id);
  const module = str(candidate?.module) ?? str(row.module);
  const path = str(candidate?.path) ?? str(row.path);
  if (!reviewId || !module || !path) return undefined;
  const operation = str(candidate?.operation) ?? str(row.operation) ?? 'create';
  const status = str(row.status) ?? 'unknown';
  const waitCode = str(row.waitCode);
  return {
    reviewId,
    module,
    path,
    operation,
    status,
    ...(waitCode ? { waitCode } : {}),
  };
}

function keepRecentWithPinned<T>(items: readonly T[], limit: number, isPinned: (item: T) => boolean): T[] {
  if (items.length <= limit) return [...items];
  const tail = items.slice(items.length - limit);
  const tailSet = new Set(tail);
  const pinnedMissing = items.filter(item => isPinned(item) && !tailSet.has(item));
  if (pinnedMissing.length === 0) return tail;
  const kept = [...pinnedMissing, ...tail];
  return kept.slice(0, limit);
}

function buildSanitizedDiagnosticsSummary(
  sources: ConversationBundleSources,
  params: {
    briandVersion?: string;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
  },
): FeedbackUploadDiagnosticsSummary {
  const normalizedVersion = params.briandVersion?.trim().slice(0, MAX_FEEDBACK_VERSION_CHARS) || undefined;
  const pinnedJobIds = new Set([params.targetTraceId, params.failure?.jobId].filter((id): id is string => Boolean(id)));

  const jobSummaries = sources.linkedJobs.map(job => sanitizeJobSummary(job, sources.owner));
  if (params.failure?.jobId && !jobSummaries.some(j => j.id === params.failure?.jobId)) {
    const failErrorMessage = sanitizeUploadText(
      params.failure.errorMessage,
      sources.owner,
      MAX_FEEDBACK_ERROR_MESSAGE_CHARS,
    );
    const failSteps = sanitizeJobSteps(params.failure.steps);
    jobSummaries.push({
      id: params.failure.jobId,
      kind: params.failure.jobKind || 'unknown',
      status: params.failure.jobStatus || 'failed',
      ...(params.failure.jobStage ? { stage: params.failure.jobStage } : {}),
      ...(params.failure.errorCode ? { errorCode: params.failure.errorCode } : {}),
      ...(failErrorMessage ? { errorMessage: failErrorMessage } : {}),
      ...(typeof params.failure.attempts === 'number' && Number.isFinite(params.failure.attempts)
        ? { attempts: params.failure.attempts }
        : {}),
      ...(failSteps ? { steps: failSteps } : {}),
    });
  }
  const jobs = keepRecentWithPinned(jobSummaries, MAX_FEEDBACK_SUMMARY_ITEMS, j => pinnedJobIds.has(j.id));

  const traceSummaries = sources.traces.map(sanitizeTraceSummary);
  const traces = keepRecentWithPinned(traceSummaries, MAX_FEEDBACK_SUMMARY_ITEMS, t => pinnedJobIds.has(t.id));

  const reviewSummaryAll = sources.linkedReviews
    .map(sanitizeReviewSummary)
    .filter((item): item is FeedbackUploadReviewSummary => Boolean(item));
  const reviewSummary = reviewSummaryAll.slice(-MAX_FEEDBACK_SUMMARY_ITEMS);

  let clientError: string | undefined;
  if (params.failure) {
    const rawMsg = params.failure.errorMessage?.trim() ?? '';
    const code = params.failure.errorCode?.trim();
    const combined = code && rawMsg && !rawMsg.startsWith(code) ? `${code}: ${rawMsg}` : rawMsg || code || undefined;
    clientError = sanitizeUploadText(combined, sources.owner, MAX_FEEDBACK_ERROR_MESSAGE_CHARS);
  }

  const rawSummary: FeedbackUploadDiagnosticsSummary = {
    ...(normalizedVersion ? { briandVersion: normalizedVersion } : {}),
    ...(sources.conversation?.id ? { conversationId: sources.conversation.id } : {}),
    ...(params.targetMessageId ? { messageId: params.targetMessageId } : {}),
    ...(jobs.length > 0 ? { jobs } : {}),
    ...(traces.length > 0 ? { traces } : {}),
    ...(reviewSummary.length > 0 ? { reviewSummary } : {}),
    ...(clientError ? { clientError } : {}),
  };

  return scrubUploadValue(redactSecrets(rawSummary), sources.owner, true);
}

function truncateLongStringsInternal(value: unknown, maxChars: number, depth: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= maxChars) return value;
    const suffix = '… [truncated]';
    const keep = Math.max(0, maxChars - suffix.length);
    return value.slice(0, keep) + suffix;
  }
  if (!value || typeof value !== 'object' || depth > 24) return value;
  if (Array.isArray(value)) {
    return value.map(item => truncateLongStringsInternal(item, maxChars, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = truncateLongStringsInternal(v, maxChars, depth + 1);
  }
  return out;
}

function syncFullBundleSummaryCounts(bundle: FeedbackUploadFullBundle): number {
  bundle.summary.messageCount = bundle.messages?.length ?? 0;
  bundle.summary.traceCount = bundle.traces?.length ?? 0;
  bundle.summary.appCount = bundle.apps?.length ?? 0;
  bundle.summary.appVersionCount = bundle.appVersions?.length ?? 0;
  bundle.summary.memoryCount = bundle.memories?.length ?? 0;
  bundle.summary.reviewCount = bundle.reviews?.length ?? 0;
  bundle.summary.receiptCount = bundle.receipts?.length ?? 0;
  bundle.summary.jobCount = bundle.jobs?.length ?? 0;
  bundle.summary.approxBytes = 0;
  const baseBytes = utf8ByteLength(JSON.stringify(bundle));
  bundle.summary.approxBytes = baseBytes;
  return utf8ByteLength(JSON.stringify(bundle));
}

function stripAppSnapshotPublicationFields(app: Record<string, unknown>): void {
  delete app.publishedVersion;
  delete app.publishedUrl;
  delete app.publishedAt;
  delete app.publicationJobId;
}

function stripToolRunEmbeddedJobSnapshots(toolRuns: unknown, seen: WeakSet<object>): void {
  if (!Array.isArray(toolRuns)) return;
  for (const run of toolRuns) {
    if (isRecord(run) && isRecord(run.result) && isRecord(run.result.job)) {
      stripJobAppSnapshotPublication(run.result.job, seen);
    }
  }
}

function stripRoundsEmbeddedJobSnapshots(rounds: unknown, seen: WeakSet<object>): void {
  if (!Array.isArray(rounds)) return;
  for (const round of rounds) {
    if (!isRecord(round)) continue;
    stripToolRunEmbeddedJobSnapshots(round.toolRuns, seen);
    if (Array.isArray(round.subagents)) {
      for (const sub of round.subagents) {
        if (!isRecord(sub)) continue;
        stripToolRunEmbeddedJobSnapshots(sub.toolRuns, seen);
        stripRoundsEmbeddedJobSnapshots(sub.rounds, seen);
      }
    }
  }
}

function stripTraceEmbeddedJobSnapshots(trace: Record<string, unknown>, seen = new WeakSet<object>()): void {
  if (seen.has(trace)) return;
  seen.add(trace);
  stripToolRunEmbeddedJobSnapshots(trace.toolRuns, seen);
  stripRoundsEmbeddedJobSnapshots(trace.rounds, seen);
  if (Array.isArray(trace.passes)) {
    for (const pass of trace.passes) {
      if (!isRecord(pass)) continue;
      stripToolRunEmbeddedJobSnapshots(pass.toolRuns, seen);
      stripRoundsEmbeddedJobSnapshots(pass.rounds, seen);
    }
  }
  if (Array.isArray(trace.planningAttempts)) {
    for (const attempt of trace.planningAttempts) {
      if (!isRecord(attempt)) continue;
      stripToolRunEmbeddedJobSnapshots(attempt.toolRuns, seen);
      stripRoundsEmbeddedJobSnapshots(attempt.rounds, seen);
    }
  }
}

function stripJobAppSnapshotPublication(job: Record<string, unknown>, seen = new WeakSet<object>()): void {
  if (seen.has(job)) return;
  seen.add(job);
  if (isRecord(job.result)) {
    if (isRecord(job.result.app)) {
      stripAppSnapshotPublicationFields(job.result.app);
    }
    if (isRecord(job.result.run)) {
      stripTraceEmbeddedJobSnapshots(job.result.run, seen);
    }
  }
  if (isRecord(job.progress) && isRecord(job.progress.app)) {
    stripAppSnapshotPublicationFields(job.progress.app);
  }
  if (isRecord(job.publicationJob)) {
    stripJobAppSnapshotPublication(job.publicationJob, seen);
  }
}

function buildCappedFullBundle(
  sources: ConversationBundleSources,
  params: {
    briandVersion?: string;
    rating: FeedbackRating;
    note?: string;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
    feedbackId?: string;
    submittedAt?: string;
    includeMemoriesAndRecords?: boolean;
  },
  maxBytes: number,
): { fullBundle: FeedbackUploadFullBundle; truncated: boolean } {
  const { bundle: localBundle } = buildConversationBundle(sources, {
    briandVersion: params.briandVersion,
    rating: params.rating,
    note: params.note,
    targetMessageId: params.targetMessageId,
    targetTraceId: params.targetTraceId,
    failure: params.failure,
    includeDiagnostics: true,
    feedbackId: params.feedbackId,
    submittedAt: params.submittedAt,
  });
  const { ownerDid: _omittedOwnerDid, ...withoutOwner } = localBundle;
  const bundle: FeedbackUploadFullBundle = redactSecrets(scrubUploadValue(withoutOwner, sources.owner, true));

  // Publication metadata belongs in the scoped top-level apps list. Embedded app snapshots
  // inside job payloads (including fallback bundles and embedded tool-run jobs) can retain
  // an earlier out-of-scope publication from another conversation.
  if (bundle.jobs) {
    for (const job of bundle.jobs) {
      stripJobAppSnapshotPublication(job);
    }
  }
  if (bundle.traces) {
    for (const trace of bundle.traces) {
      stripTraceEmbeddedJobSnapshots(trace as unknown as Record<string, unknown>);
    }
  }

  if (!params.includeMemoriesAndRecords) {
    stripMemoriesAndRecordPayloads(bundle);
  }

  if (syncFullBundleSummaryCounts(bundle) <= maxBytes) {
    return { fullBundle: bundle, truncated: false };
  }

  bundle.truncated = true;

  const trimArrayOldest = <T>(arr: T[] | undefined, isProtected?: (item: T) => boolean): boolean => {
    if (!arr || arr.length === 0) return false;
    let changed = false;
    while (arr.length > 0 && syncFullBundleSummaryCounts(bundle) > maxBytes) {
      const removableIndices: number[] = [];
      for (let i = 0; i < arr.length; i++) {
        if (!isProtected || !isProtected(arr[i]!)) removableIndices.push(i);
      }
      if (removableIndices.length === 0) break;
      // Drop oldest chunk aggressively when many items exist to keep truncation O(log N) fast.
      const dropCount = removableIndices.length > 8 ? Math.ceil(removableIndices.length / 2) : 1;
      const toRemove = new Set(removableIndices.slice(0, dropCount));
      const next = arr.filter((_, idx) => !toRemove.has(idx));
      arr.splice(0, arr.length, ...next);
      changed = true;
    }
    return changed;
  };

  // Stage 1: Drop oldest traces (preserving targetTraceId first).
  trimArrayOldest(
    bundle.traces,
    params.targetTraceId ? t => t.traceId === params.targetTraceId || t.id === params.targetTraceId : undefined,
  );
  // Stage 2: Drop oldest messages (preserving targetMessageId first).
  trimArrayOldest(bundle.messages, params.targetMessageId ? m => str(m.id) === params.targetMessageId : undefined);
  // Stage 3: Drop oldest auxiliary records.
  trimArrayOldest(bundle.appVersions);
  trimArrayOldest(bundle.apps);
  trimArrayOldest(bundle.memories);
  trimArrayOldest(bundle.receipts);
  trimArrayOldest(bundle.reviews);
  trimArrayOldest(bundle.jobs);

  // Stage 4: If a single oversized item still pushes us past maxBytes, truncate long string fields cleanly.
  for (const charCap of [16_384, 4_096, 1_024, 256]) {
    if (syncFullBundleSummaryCounts(bundle) <= maxBytes) break;
    if (bundle.traces) {
      bundle.traces = truncateLongStringsInternal(bundle.traces, charCap, 0) as AnyTraceRecord[];
    }
    if (bundle.messages) {
      bundle.messages = truncateLongStringsInternal(bundle.messages, charCap, 0) as Array<Record<string, unknown>>;
    }
    if (bundle.jobs) {
      bundle.jobs = truncateLongStringsInternal(bundle.jobs, charCap, 0) as Array<Record<string, unknown>>;
    }
    if (bundle.failure) {
      bundle.failure = truncateLongStringsInternal(bundle.failure, charCap, 0) as FeedbackFailureContext;
    }
    if (bundle.conversation) {
      bundle.conversation = truncateLongStringsInternal(bundle.conversation, charCap, 0) as Record<string, unknown>;
    }
  }

  // Stage 5: Last resort if target trace/message alone is still structurally > maxBytes.
  if (syncFullBundleSummaryCounts(bundle) > maxBytes) {
    trimArrayOldest(bundle.traces);
    trimArrayOldest(bundle.messages);
  }
  if (syncFullBundleSummaryCounts(bundle) > maxBytes) {
    delete bundle.traces;
    delete bundle.messages;
    delete bundle.jobs;
    delete bundle.apps;
    delete bundle.appVersions;
    delete bundle.memories;
    delete bundle.reviews;
    delete bundle.receipts;
    delete bundle.conversation;
    delete bundle.failure;
    syncFullBundleSummaryCounts(bundle);
  }

  return { fullBundle: bundle, truncated: true };
}

export interface SerializedFeedbackUploadPayload {
  payload: FeedbackUploadPayload;
  json: string;
  bytes: number;
  truncated: boolean;
}

export function buildUploadFeedbackPayload(
  sources: ConversationBundleSources,
  params: {
    rating: FeedbackRating;
    note?: string;
    source?: string;
    appVersion?: string;
    briandVersion?: string;
    attachDiagnostics: boolean;
    includeFullDiagnostics: boolean;
    includeMemoriesAndRecords?: boolean;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
    feedbackId?: string;
    submittedAt?: string;
    maxFullBundleBytes?: number;
  },
): SerializedFeedbackUploadPayload {
  const version = (params.appVersion ?? params.briandVersion)?.trim().slice(0, MAX_FEEDBACK_VERSION_CHARS) || undefined;
  const normalizedSource = params.source?.trim().slice(0, MAX_FEEDBACK_SOURCE_CHARS) || 'feedback_dialog';
  const noteText = sanitizeUploadText(params.note ?? '', sources.owner, MAX_FEEDBACK_NOTE_CHARS) ?? '';
  const includeFull = Boolean(params.attachDiagnostics && params.includeFullDiagnostics);

  if (!params.attachDiagnostics) {
    const payload: FeedbackUploadPayload = {
      rating: params.rating,
      note: noteText,
      source: normalizedSource,
      ...(version ? { appVersion: version } : {}),
      includeFullDiagnostics: false,
    };
    const json = JSON.stringify(payload);
    return { payload, json, bytes: utf8ByteLength(json), truncated: false };
  }

  const summary = buildSanitizedDiagnosticsSummary(sources, {
    briandVersion: version,
    targetMessageId: params.targetMessageId,
    targetTraceId: params.targetTraceId,
    failure: params.failure,
  });

  if (!includeFull) {
    const payload: FeedbackUploadPayload = {
      rating: params.rating,
      note: noteText,
      source: normalizedSource,
      ...(version ? { appVersion: version } : {}),
      includeFullDiagnostics: false,
      diagnostics: {
        mode: 'sanitized',
        summary,
      },
    };
    const json = JSON.stringify(payload);
    return { payload, json, bytes: utf8ByteLength(json), truncated: false };
  }

  const basePayload: FeedbackUploadPayload = {
    rating: params.rating,
    note: noteText,
    source: normalizedSource,
    ...(version ? { appVersion: version } : {}),
    includeFullDiagnostics: true,
    diagnostics: {
      mode: 'full',
      summary,
    },
  };
  const overheadBytes = utf8ByteLength(JSON.stringify(basePayload));
  const requestedCap = params.maxFullBundleBytes ?? MAX_FEEDBACK_FULL_BUNDLE_BYTES;
  const effectiveBudget = Math.max(
    1024,
    Math.min(requestedCap, MAX_FEEDBACK_UPLOAD_PAYLOAD_BYTES - overheadBytes - 64),
  );

  const { fullBundle, truncated } = buildCappedFullBundle(
    sources,
    {
      briandVersion: version,
      rating: params.rating,
      note: noteText,
      targetMessageId: params.targetMessageId,
      targetTraceId: params.targetTraceId,
      failure: params.failure,
      feedbackId: params.feedbackId,
      submittedAt: params.submittedAt,
      includeMemoriesAndRecords: Boolean(params.includeMemoriesAndRecords),
    },
    effectiveBudget,
  );

  const payload: FeedbackUploadPayload = {
    ...basePayload,
    diagnostics: {
      mode: 'full',
      summary,
      fullBundle,
    },
  };
  const json = JSON.stringify(payload);
  return { payload, json, bytes: utf8ByteLength(json), truncated };
}
