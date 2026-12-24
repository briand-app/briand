import type { BackgroundJob } from '@briand/shared/background-jobs';
import { detectCredentialLeak, isSecretFieldKey } from '@briand/shared/memory';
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
import { browserData } from './enbox';

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

export function jobConversationId(job: BackgroundJob): string | undefined {
  const res = isRecord(job.result) ? job.result : undefined;
  return (
    str(job.appContext?.conversationId) ??
    (isRecord(job.progress?.conversation) ? str(job.progress.conversation.id) : undefined) ??
    (isRecord(res?.conversation) ? str(res.conversation.id) : undefined) ??
    str(res?.conversationId)
  );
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
  return (
    (isRecord(job.result.app) ? str(job.result.app.appId) : undefined) ??
    (isRecord(job.result.publication) ? str(job.result.publication.appId) : undefined)
  );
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

/** Collects traces belonging to a conversation: assistant turns, captures, and linked app jobs. */
export async function collectConversationTraces(
  owner: string,
  conversationId: string | undefined,
  messages: readonly Message[],
  jobs: readonly BackgroundJob[] = [],
  extraTraceIds: readonly string[] = [],
): Promise<AnyTraceRecord[]> {
  const allRaw =
    typeof browserData.allTraces === 'function'
      ? await browserData.allTraces(owner).catch(() => [] as AnyTraceRecord[])
      : conversationId
        ? ((await browserData.runs(conversationId, owner).catch(() => [])) as AnyTraceRecord[])
        : [];
  const all = Array.isArray(allRaw) ? allRaw : [];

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
    const appId = jobAppId(job);
    if (appId) linkedAppIds.add(appId);
  }

  const matches = (trace: AnyTraceRecord): boolean => {
    const traceId = trace.traceId || trace.id || '';
    const parentJobId = 'parentJobId' in trace ? str(trace.parentJobId) : undefined;
    const appId = 'appId' in trace ? str(trace.appId) : undefined;
    const msgId =
      ('messageId' in trace ? str(trace.messageId) : undefined) ??
      ('userMessageId' in trace ? str(trace.userMessageId) : undefined);
    return (
      Boolean(conversationId && trace.conversationId === conversationId) ||
      (traceId !== '' && linkedTraceIds.has(traceId)) ||
      Boolean(parentJobId && linkedTraceIds.has(parentJobId)) ||
      Boolean(msgId && messageIds.has(msgId)) ||
      Boolean(appId && linkedAppIds.has(appId))
    );
  };

  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const trace of all) {
      if (!matches(trace)) continue;
      const traceId = trace.traceId || trace.id || '';
      if (traceId && !linkedTraceIds.has(traceId)) {
        linkedTraceIds.add(traceId);
        changed = true;
      }
      const appId = 'appId' in trace ? str(trace.appId) : undefined;
      if (appId && !linkedAppIds.has(appId)) {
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
    if (!matches(trace)) continue;
    const key = trace.traceId || trace.id || `${trace.kind}:${trace.createdAt}:${seen.size}`;
    seen.set(key, trace);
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
  const safeList = async (path: 'app' | 'appVersion' | 'review' | 'receipt') =>
    typeof browserData.listBriandPath === 'function'
      ? browserData.listBriandPath<Record<string, unknown>>(path, owner).catch(() => [])
      : [];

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
  const linkedAppIds = new Set<string>();
  for (const m of messages) {
    if (m.runId) traceIds.add(m.runId);
    for (const id of m.appBuildJobIds ?? []) traceIds.add(id);
    for (const id of m.appPublishJobIds ?? []) traceIds.add(id);
  }
  for (const trace of traces) {
    if ('appId' in trace && typeof trace.appId === 'string') linkedAppIds.add(trace.appId);
  }

  const linkedJobs = jobs.filter(job => {
    const jobMsgId = jobUserMessageId(job);
    const appId = jobAppId(job);
    return (
      Boolean(conversationId && jobConversationId(job) === conversationId) ||
      Boolean(jobMsgId && messageIds.has(jobMsgId)) ||
      traceIds.has(job.id) ||
      Boolean(job.publicationJob?.id && traceIds.has(job.publicationJob.id)) ||
      Boolean(appId && linkedAppIds.has(appId))
    );
  });
  for (const job of linkedJobs) {
    traceIds.add(job.id);
    if (job.publicationJob?.id) traceIds.add(job.publicationJob.id);
    const appId = jobAppId(job);
    if (appId) linkedAppIds.add(appId);
  }

  const linkedApps = appRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(row => {
      const appId = str(row.appId);
      const buildJobId = str(row.buildJobId);
      return Boolean((appId && linkedAppIds.has(appId)) || (buildJobId && traceIds.has(buildJobId)));
    });
  for (const app of linkedApps) {
    const appId = str(app.appId);
    if (appId) linkedAppIds.add(appId);
  }

  const linkedAppVersions = appVersionRows
    .map(row => ({ id: row.id, ...row.data }) as Record<string, unknown>)
    .filter(row => Boolean(str(row.appId) && linkedAppIds.has(str(row.appId)!)));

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

const REDACTED = '[redacted]';
const INLINE_SECRET_TOKEN_RE =
  /\b(?:sk-(?:proj-|or-v1-|or-|ant-)?[\w-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{32,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g;
const INLINE_BEARER_RE =
  /\bBearer\s+(?:(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{16,})/gi;
const INLINE_AUTH_BASIC_RE = /((?:proxy-)?authorization\s*[:=]\s*["']?Basic\s+)(?!\[redacted\])[A-Za-z0-9+/=_-]{4,}/gi;
const INLINE_BASIC_RE = /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[0-9+/=]|(?:[A-Za-z0-9+/=]+[A-Z]){2})[A-Za-z0-9+/=]{8,}/g;
const INLINE_URL_AUTH_RE = /\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^/\s:@"'<>]+):([^/\s@"'<>]*)@/gi;
const INLINE_URL_QUERY_RE =
  /([?&#](?:token|access_token|refresh_token|id_token|auth_token|session_token|api[_-]?key|apikey|key|code|secret|password|sig|signature)=)(?!\[redacted\](?=$|[&#\s"'<>)}\]]))[^&#\s"'<>)}\]]+/gi;
const INLINE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const INLINE_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const INLINE_QUOTED_SECRET_RE = /"([A-Za-z0-9_.-]{2,64})"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const INLINE_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|ACCESS_TOKEN|REFRESH_TOKEN|PASSWORD|PASSPHRASE))(\s*[:=]\s*)(?!\[redacted\](?=$|[\s"'&;,}\]]))[^\s"'&;,}\]]+/gi;
const INLINE_JWK_KTY_RE = /"kty"\s*:\s*"(?:OKP|EC|RSA|oct)"/;
const INLINE_JWK_RSA_KTY_RE = /"kty"\s*:\s*"RSA"/;
const INLINE_JWK_PRIV_RE = /"([dk])"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const INLINE_JWK_RSA_PRIV_RE = /"(p|q|dp|dq|qi)"\s*:\s*"(?:\\.|[^"\\])+(?:"|$)/g;
const SINGULAR_TOKEN_KEY_RE = /^(?:.*[_-])?token$/i;
const CAMEL_TOKEN_KEY_RE = /[a-z0-9]Token$/;

function isRedactedKey(key: string): boolean {
  return isSecretFieldKey(key) || SINGULAR_TOKEN_KEY_RE.test(key) || CAMEL_TOKEN_KEY_RE.test(key);
}

function redactString(text: string, depth = 0, seen = new WeakSet<object>()): string {
  if (!text) return text;
  const trimmed = text.trim();
  if (depth < 30 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') {
        return JSON.stringify(redactBundleValue(parsed, depth + 1, seen));
      }
    } catch {
      /* Not standalone valid JSON; fall through to inline redaction. */
    }
  }
  let next = text
    .replace(INLINE_PEM_RE, REDACTED)
    .replace(INLINE_SECRET_TOKEN_RE, REDACTED)
    .replace(INLINE_BEARER_RE, `Bearer ${REDACTED}`)
    .replace(INLINE_AUTH_BASIC_RE, `$1${REDACTED}`)
    .replace(INLINE_BASIC_RE, `$1${REDACTED}`)
    .replace(INLINE_URL_AUTH_RE, `$1${REDACTED}@`)
    .replace(INLINE_URL_QUERY_RE, `$1${REDACTED}`)
    .replace(INLINE_JWT_RE, REDACTED)
    .replace(INLINE_QUOTED_SECRET_RE, (match, key: string) => (isRedactedKey(key) ? `"${key}":"${REDACTED}"` : match))
    .replace(INLINE_ASSIGN_RE, `$1$2${REDACTED}`);
  if (INLINE_JWK_KTY_RE.test(next)) {
    next = next.replace(INLINE_JWK_PRIV_RE, `"$1":"${REDACTED}"`);
    if (INLINE_JWK_RSA_KTY_RE.test(next)) {
      next = next.replace(INLINE_JWK_RSA_PRIV_RE, `"$1":"${REDACTED}"`);
    }
  }
  return detectCredentialLeak(next.replaceAll(REDACTED, 'x ')).leaked ? REDACTED : next;
}

function redactBundleValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, depth, seen);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 30 || typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => redactBundleValue(item, depth + 1, seen));
    }
    const obj = value as Record<string, unknown>;
    const looksLikeJwk = typeof obj.kty === 'string';
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(obj)) {
      if (
        isRedactedKey(key) ||
        (looksLikeJwk &&
          (key === 'd' ||
            key === 'k' ||
            (obj.kty === 'RSA' && (key === 'p' || key === 'q' || key === 'dp' || key === 'dq' || key === 'qi'))))
      ) {
        out[key] = REDACTED;
        continue;
      }
      out[key] = redactBundleValue(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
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

  const bundle = redactBundleValue(rawBundle) as SharedFeedbackBundle;
  const compactBytes = new TextEncoder().encode(JSON.stringify(bundle)).byteLength;
  bundle.summary.approxBytes = compactBytes;
  const json = JSON.stringify(bundle, null, 2);
  return { bundle, json, bytes: compactBytes + String(compactBytes).length - 1 };
}
