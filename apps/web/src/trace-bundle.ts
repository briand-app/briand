import type { BackgroundJob } from '@briand/shared/background-jobs';
import { sha256Hex } from '@briand/shared/capability-contract';
import { isRecord } from '@briand/shared/record-schema';
import type {
  AnyTraceRecord,
  FeedbackBundleSummary,
  FeedbackFailureContext,
  FeedbackIncludedSections,
  FeedbackRating,
  SharedFeedbackBundle,
} from '@briand/shared/traces';
import type { Conversation, Memory, Message } from './api';
import { browserData } from './enbox-client';

export function jobConversationId(job: BackgroundJob): string | undefined {
  if (typeof job.appContext?.conversationId === 'string' && job.appContext.conversationId) {
    return job.appContext.conversationId;
  }
  if (
    isRecord(job.progress?.conversation) &&
    typeof job.progress.conversation.id === 'string' &&
    job.progress.conversation.id
  ) {
    return job.progress.conversation.id;
  }
  if (isRecord(job.result)) {
    if (
      isRecord(job.result.conversation) &&
      typeof job.result.conversation.id === 'string' &&
      job.result.conversation.id
    ) {
      return job.result.conversation.id;
    }
    if (typeof job.result.conversationId === 'string' && job.result.conversationId) {
      return job.result.conversationId;
    }
  }
  return undefined;
}

export function jobUserMessageId(job: BackgroundJob): string | undefined {
  if (typeof job.appContext?.messageId === 'string' && job.appContext.messageId) {
    return job.appContext.messageId;
  }
  if (
    isRecord(job.progress?.userMessage) &&
    typeof job.progress.userMessage.id === 'string' &&
    job.progress.userMessage.id
  ) {
    return job.progress.userMessage.id;
  }
  if (
    isRecord(job.result) &&
    isRecord(job.result.userMessage) &&
    typeof job.result.userMessage.id === 'string' &&
    job.result.userMessage.id
  ) {
    return job.result.userMessage.id;
  }
  return undefined;
}

function sanitizeMessageForBundle(message: Message): Record<string, unknown> {
  const { attachments, ...rest } = message;
  if (!attachments?.length) return { ...rest };
  return {
    ...rest,
    // Keep file metadata & extracted analysis text; never include raw attachment blobs.
    attachments: attachments.map(att => ({
      recordId: att.recordId,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size,
      sha256: att.sha256,
      ...(att.analysis ? { analysis: att.analysis } : {}),
    })),
  };
}

/**
 * Collects every trace belonging to a conversation: assistant turns, linked
 * passive captures, and any personal app build/publish runs started in that chat.
 */
export async function collectConversationTraces(
  owner: string,
  conversationId: string | undefined,
  messages: readonly Message[],
  jobs: readonly BackgroundJob[] = [],
  extraTraceIds: readonly string[] = [],
): Promise<AnyTraceRecord[]> {
  // `allTraces` already reads every `'trace'` record once; only fall back to `runs`
  // when a test/minimal client does not expose `allTraces`.
  const allRaw =
    typeof browserData.allTraces === 'function'
      ? await browserData.allTraces(owner).catch(() => [] as AnyTraceRecord[])
      : conversationId
        ? ((await browserData.runs(conversationId, owner).catch(() => [])) as AnyTraceRecord[])
        : [];
  const merged = new Map<string, AnyTraceRecord>();
  for (const t of Array.isArray(allRaw) ? allRaw : []) merged.set(t.traceId || t.id || `${merged.size}`, t);
  const all = [...merged.values()];

  const messageIds = new Set(messages.map(m => m.id));
  const linkedTraceIds = new Set<string>(extraTraceIds.filter(Boolean));
  const linkedAppIds = new Set<string>();

  for (const m of messages) {
    if (m.runId) linkedTraceIds.add(m.runId);
    for (const id of m.appBuildJobIds ?? []) linkedTraceIds.add(id);
    for (const id of m.appPublishJobIds ?? []) linkedTraceIds.add(id);
  }
  for (const job of jobs) {
    const jobMsgId = jobUserMessageId(job);
    const inConv =
      Boolean(conversationId && jobConversationId(job) === conversationId) ||
      Boolean(jobMsgId && messageIds.has(jobMsgId)) ||
      linkedTraceIds.has(job.id);
    if (!inConv) continue;
    linkedTraceIds.add(job.id);
    if (job.publicationJob?.id) linkedTraceIds.add(job.publicationJob.id);
    if (isRecord(job.result)) {
      if (isRecord(job.result.app) && typeof job.result.app.appId === 'string') {
        linkedAppIds.add(job.result.app.appId);
      }
      if (isRecord(job.result.publication) && typeof job.result.publication.appId === 'string') {
        linkedAppIds.add(job.result.publication.appId);
      }
    }
  }

  const traceMatches = (trace: AnyTraceRecord): boolean => {
    const traceId = trace.traceId || trace.id || '';
    const parentJobId = 'parentJobId' in trace ? trace.parentJobId : undefined;
    const appId = 'appId' in trace ? trace.appId : undefined;
    const traceMessageId =
      ('messageId' in trace ? trace.messageId : undefined) ??
      ('userMessageId' in trace ? trace.userMessageId : undefined);
    return (
      Boolean(conversationId && trace.conversationId === conversationId) ||
      (traceId !== '' && linkedTraceIds.has(traceId)) ||
      (typeof parentJobId === 'string' && linkedTraceIds.has(parentJobId)) ||
      (typeof traceMessageId === 'string' && messageIds.has(traceMessageId)) ||
      (typeof appId === 'string' && linkedAppIds.has(appId))
    );
  };

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const trace of all) {
      if (!traceMatches(trace)) continue;
      const traceId = trace.traceId || trace.id || '';
      const appId = 'appId' in trace ? trace.appId : undefined;
      if (traceId && !linkedTraceIds.has(traceId)) {
        linkedTraceIds.add(traceId);
        changed = true;
      }
      if (typeof appId === 'string' && !linkedAppIds.has(appId)) {
        linkedAppIds.add(appId);
        changed = true;
      }
      if (trace.kind === 'assistant.turn' && Array.isArray(trace.queuedApps)) {
        for (const q of trace.queuedApps) {
          if (q.jobId && !linkedTraceIds.has(q.jobId)) {
            linkedTraceIds.add(q.jobId);
            changed = true;
          }
          if (q.buildJobId && !linkedTraceIds.has(q.buildJobId)) {
            linkedTraceIds.add(q.buildJobId);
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
    const key = trace.traceId || trace.id || '';
    const dedupKey = key || `${trace.kind}:${trace.createdAt}:${seen.size}`;
    seen.set(dedupKey, trace);
  }

  return [...seen.values()].sort(
    (a, b) =>
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      String(a.id ?? a.traceId ?? '').localeCompare(String(b.id ?? b.traceId ?? '')),
  );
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

export interface AssembledConversationBundle extends SerializedConversationBundle {
  digest: string;
}

/** Fetches all DWN data needed for a feedback bundle once when the dialog opens. */
export async function fetchConversationBundleData(params: {
  owner: string;
  conversation?: Conversation;
  messages?: Message[];
  jobs: BackgroundJob[];
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
}): Promise<ConversationBundleSources> {
  const { owner, conversation, jobs } = params;
  const messages = params.messages ?? [];
  const conversationId = conversation?.id;
  const extraTraceIds = [params.targetTraceId, params.failure?.jobId].filter((id): id is string => Boolean(id));
  const safeList = async <T extends Record<string, unknown>>(path: 'app' | 'appVersion' | 'review' | 'receipt') =>
    typeof browserData.listBriandPath === 'function' ? browserData.listBriandPath<T>(path, owner).catch(() => []) : [];

  const [traces, appRows, appVersionRows, allMemories, reviewRows, receiptRows] = await Promise.all([
    collectConversationTraces(owner, conversationId, messages, jobs, extraTraceIds),
    safeList('app'),
    safeList('appVersion'),
    browserData.memories(owner).catch(() => [] as Memory[]),
    safeList('review'),
    safeList('receipt'),
  ]);

  const messageIds = new Set(messages.map(m => m.id));
  const traceIds = new Set<string>([...extraTraceIds, ...traces.map(t => t.traceId).filter(Boolean)]);
  for (const m of messages) {
    if (m.runId) traceIds.add(m.runId);
    for (const id of m.appBuildJobIds ?? []) traceIds.add(id);
    for (const id of m.appPublishJobIds ?? []) traceIds.add(id);
  }

  const linkedAppIds = new Set<string>();
  for (const trace of traces) {
    if ('appId' in trace && typeof trace.appId === 'string') linkedAppIds.add(trace.appId);
  }
  const linkedJobs = jobs.filter(job => {
    const jobMsgId = jobUserMessageId(job);
    return (
      Boolean(conversationId && jobConversationId(job) === conversationId) ||
      Boolean(jobMsgId && messageIds.has(jobMsgId)) ||
      traceIds.has(job.id) ||
      Boolean(job.publicationJob?.id && traceIds.has(job.publicationJob.id)) ||
      (isRecord(job.result) &&
        isRecord(job.result.app) &&
        typeof job.result.app.appId === 'string' &&
        linkedAppIds.has(job.result.app.appId))
    );
  });
  for (const job of linkedJobs) {
    traceIds.add(job.id);
    if (job.publicationJob?.id) traceIds.add(job.publicationJob.id);
    if (isRecord(job.result) && isRecord(job.result.app) && typeof job.result.app.appId === 'string') {
      linkedAppIds.add(job.result.app.appId);
    }
  }

  const linkedApps = appRows
    .map(row => ({ id: row.id, ...row.data }))
    .filter(row => {
      const appId =
        typeof (row as Record<string, unknown>).appId === 'string'
          ? String((row as Record<string, unknown>).appId)
          : undefined;
      const buildJobId =
        typeof (row as Record<string, unknown>).buildJobId === 'string'
          ? String((row as Record<string, unknown>).buildJobId)
          : undefined;
      return (appId && linkedAppIds.has(appId)) || (buildJobId && traceIds.has(buildJobId));
    });
  for (const app of linkedApps) {
    const appId = (app as Record<string, unknown>).appId;
    if (typeof appId === 'string') linkedAppIds.add(appId);
  }

  const linkedAppVersions = appVersionRows
    .map(row => ({ id: row.id, ...row.data }))
    .filter(row => {
      const appId =
        typeof (row as Record<string, unknown>).appId === 'string'
          ? String((row as Record<string, unknown>).appId)
          : '';
      return linkedAppIds.has(appId);
    });

  const recalledMemIds = new Set<string>();
  for (const trace of traces) {
    if (trace.kind === 'assistant.turn') {
      for (const id of trace.recalledMemoryIds ?? []) recalledMemIds.add(id);
    }
  }
  const linkedMemories = allMemories.filter(mem => {
    const rec = mem as unknown as Record<string, unknown>;
    if (recalledMemIds.has(mem.id)) return true;
    if (conversationId && rec.conversationId === conversationId) return true;
    const ev = isRecord(rec.evidence) ? rec.evidence : undefined;
    if (!ev) return false;
    if (conversationId && ev.conversationId === conversationId) return true;
    if (conversationId && Array.isArray(ev.sourceConversationIds) && ev.sourceConversationIds.includes(conversationId))
      return true;
    return false;
  });

  const linkedReviews = reviewRows
    .map(row => ({ id: row.id, ...row.data }))
    .filter(row => {
      const data = row as Record<string, unknown>;
      if (typeof data.jobId === 'string' && traceIds.has(data.jobId)) return true;
      const cand = isRecord(data.candidate) && isRecord(data.candidate.evidence) ? data.candidate.evidence : undefined;
      if (conversationId && cand?.conversationId === conversationId) return true;
      if (typeof cand?.messageId === 'string' && messageIds.has(cand.messageId)) return true;
      return false;
    });

  const linkedReceipts = receiptRows
    .map(row => ({ id: row.id, ...row.data }))
    .filter(row => {
      const data = row as Record<string, unknown>;
      const ev = isRecord(data.evidence) ? data.evidence : undefined;
      if (conversationId && ev?.conversationId === conversationId) return true;
      if (typeof ev?.messageId === 'string' && messageIds.has(ev.messageId)) return true;
      return false;
    });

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

/** Pure client-side filtering & serialization from pre-fetched DWN sources (zero I/O). */
export function buildConversationBundle(
  sources: ConversationBundleSources,
  params: {
    briandVersion?: string;
    rating: FeedbackRating;
    note?: string;
    targetMessageId?: string;
    targetTraceId?: string;
    failure?: FeedbackFailureContext;
    includedSections: FeedbackIncludedSections;
    feedbackId?: string;
    submittedAt?: string;
  },
): SerializedConversationBundle {
  const { includedSections } = params;
  const feedbackId = params.feedbackId ?? `fb-${crypto.randomUUID()}`;
  const submittedAt = params.submittedAt ?? new Date().toISOString();
  const trimmedNote = params.note?.trim();

  const summary: FeedbackBundleSummary = {
    conversationTitle:
      sources.conversation?.title ||
      params.failure?.title ||
      (params.failure?.jobKind ? `Failed ${params.failure.jobKind}` : 'Issue report'),
    messageCount: includedSections.messages ? sources.safeMessages.length : 0,
    traceCount: includedSections.traces ? sources.traces.length : 0,
    appCount: includedSections.apps ? sources.linkedApps.length : 0,
    appVersionCount: includedSections.apps ? sources.linkedAppVersions.length : 0,
    memoryCount: includedSections.memoriesAndReceipts ? sources.linkedMemories.length : 0,
    reviewCount: includedSections.memoriesAndReceipts ? sources.linkedReviews.length : 0,
    receiptCount: includedSections.memoriesAndReceipts ? sources.linkedReceipts.length : 0,
    jobCount: includedSections.traces ? sources.linkedJobs.length : 0,
    approxBytes: 0,
  };

  const bundle: SharedFeedbackBundle = {
    schemaVersion: 1,
    feedbackId,
    submittedAt,
    ...(params.briandVersion ? { briandVersion: params.briandVersion } : {}),
    ownerDid: sources.owner,
    rating: params.rating,
    ...(trimmedNote ? { note: trimmedNote.slice(0, 4000) } : {}),
    ...(params.targetMessageId ? { targetMessageId: params.targetMessageId } : {}),
    ...(params.targetTraceId ? { targetTraceId: params.targetTraceId } : {}),
    ...(params.failure ? { failure: params.failure } : {}),
    includedSections,
    summary,
    ...(includedSections.messages
      ? {
          ...(sources.conversation ? { conversation: sources.conversation as unknown as Record<string, unknown> } : {}),
          messages: sources.safeMessages,
        }
      : {}),
    ...(includedSections.traces
      ? {
          traces: sources.traces,
          jobs: sources.linkedJobs as unknown as Array<Record<string, unknown>>,
        }
      : {}),
    ...(includedSections.apps
      ? {
          apps: sources.linkedApps,
          appVersions: sources.linkedAppVersions,
        }
      : {}),
    ...(includedSections.memoriesAndReceipts
      ? {
          memories: sources.linkedMemories as unknown as Array<Record<string, unknown>>,
          reviews: sources.linkedReviews,
          receipts: sources.linkedReceipts,
        }
      : {}),
  };

  const compactBytes = new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
  bundle.summary.approxBytes = compactBytes;
  const json = JSON.stringify(bundle, null, 2);
  const bytes = compactBytes + String(compactBytes).length - 1;
  return { bundle, json, bytes };
}

export async function assembleConversationBundle(params: {
  owner: string;
  conversation?: Conversation;
  messages?: Message[];
  jobs: BackgroundJob[];
  briandVersion?: string;
  rating: FeedbackRating;
  note?: string;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  includedSections: FeedbackIncludedSections;
  feedbackId?: string;
}): Promise<AssembledConversationBundle> {
  const sources = await fetchConversationBundleData(params);
  const built = buildConversationBundle(sources, params);
  const digest = await sha256Hex(built.json);
  return { ...built, digest };
}
