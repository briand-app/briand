import type { AttachmentRef } from './attachments.js';
import type { WebSource } from './web-sources.js';
import type { JobProgressStep, TurnPlanPreview } from './background-jobs.js';

export interface TraceUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost?: number;
}

export interface TraceToolRun {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  arguments: Record<string, unknown>;
  result?: unknown;
  error?: string;
  durationMs?: number;
  usage?: TraceUsage;
}

export interface TraceAgentRun {
  id: string;
  role: string;
  task: string;
  status: 'running' | 'completed' | 'failed';
  content?: string;
  reasoningDetails?: unknown[];
  usage?: TraceUsage;
  durationMs?: number;
  generationId?: string;
}

export interface TracePolicyAudit {
  version: string;
  model: string;
  decisions: { stage: string; allowed: boolean; categories: string[]; durationMs: number }[];
  usage: TraceUsage;
  contextQuarantined?: boolean;
  blocked?: boolean;
}

export interface InferenceRoundTrace {
  round: number;
  phase: 'research' | 'act' | 'final';
  model: string;
  generationId?: string;
  finishReason: string;
  durationMs: number;
  usage: TraceUsage;
  reasoningDetails: unknown[];
  assistantText?: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  toolRuns: TraceToolRun[];
  subagents: TraceAgentRun[];
}

export interface TraceErrorInfo {
  code?: string;
  message: string;
  at?: string;
}

export interface TurnPassTrace {
  pass: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: 'completed' | 'waiting_permission' | 'waiting_review' | 'failed' | 'blocked' | 'cancelled';
  waitCode?: string;
  model?: string;
  finishReason?: string;
  generationIds?: string[];
  usage?: TraceUsage;
  rounds?: InferenceRoundTrace[];
  reasoningDetails?: unknown[];
  toolRuns?: TraceToolRun[];
  subagents?: TraceAgentRun[];
  policy?: TracePolicyAudit;
  partialContent?: string;
  error?: TraceErrorInfo;
}

export interface TraceReferencedRecord {
  module: string;
  moduleLabel?: string;
  path: string;
  recordId: string;
  title?: string;
  action: 'read' | 'saved' | 'updated' | 'deleted' | 'duplicate';
  operationId?: string;
}

export interface TraceRecalledMemorySource {
  conversationId?: string;
  sourceMessageId?: string;
  sourceType?: string;
  displayName?: string;
  verifiedOrigin?: string;
  protocol?: string;
  path?: string;
  recordId?: string;
}

export interface AssistantTurnTrace {
  schemaVersion: 1;
  traceId: string;
  logicalId?: string;
  kind: 'assistant.turn';
  conversationId: string;
  userMessageId?: string;
  assistantMessageId?: string;
  status: 'completed' | 'waiting_permission' | 'waiting_review' | 'failed' | 'blocked' | 'cancelled';
  model?: string;
  usage?: TraceUsage;
  durationMs?: number;
  generationIds?: string[];
  finishReason?: string;
  userTimeZone?: string;
  systemPrompt?: string;
  recalledMemoryIds?: string[];
  recalledMemories?: Array<{
    id: string;
    content: string;
    kind?: string;
    originClass?: string;
    status?: string;
    matchReason?: 'lexical' | 'semantic' | 'core';
    updatedAt?: string;
    source?: TraceRecalledMemorySource;
  }>;
  referencedRecords?: TraceReferencedRecord[];
  steerings?: Array<{ id: string; text: string; createdAt: string; appliedAt?: string }>;
  plan?: TurnPlanPreview;
  attachments?: AttachmentRef[];
  steps?: JobProgressStep[];
  reasoningDetails?: Array<Record<string, unknown> & { text?: string; summary?: string }>;
  toolRuns?: TraceToolRun[];
  subagents?: TraceAgentRun[];
  rounds?: InferenceRoundTrace[];
  passes?: TurnPassTrace[];
  policy?: TracePolicyAudit;
  sources?: WebSource[];
  saves?: Record<string, unknown>;
  queuedApps?: Array<{ jobId: string; kind?: 'apps.build' | 'apps.publish'; buildJobId?: string }>;
  error?: TraceErrorInfo;
  createdAt: string;
  updatedAt?: string;
}

export interface AppPlanningAttemptTrace {
  attempt: number;
  startedAt: string;
  durationMs: number;
  model: string;
  generationIds?: string[];
  finishReason?: string;
  usage?: TraceUsage;
  request?: string;
  clarifications?: string[];
  modules?: string[];
  systemPrompt?: string;
  promptMessages?: Array<{ role: string; content: string }>;
  rounds?: InferenceRoundTrace[];
  reasoningDetails?: unknown[];
  toolRuns?: TraceToolRun[];
  policy?: TracePolicyAudit;
  rawContent?: string;
  parsedWorkflow?: unknown;
  parsedDesign?: unknown;
  question?: string;
  consents?: Array<{ key: string; field: string; collection: string; host: string }>;
  diagnostics?: string;
  outcome: 'planned' | 'clarification' | 'sharing_consent' | 'failed';
}

export interface AppVisualQaIssueTrace {
  severity: 'blocking' | 'minor';
  screenshotId: string;
  category: 'contrast' | 'overlap' | 'clipping' | 'map' | 'layout' | 'splash' | 'styling';
  message: string;
}

export interface AppVisualQaTrace {
  pass: boolean;
  skipped?: boolean;
  summary: string;
  model?: string;
  durationMs: number;
  usage?: TraceUsage;
  issues: AppVisualQaIssueTrace[];
}

export interface AppCodeAttemptTrace {
  attempt: number;
  kind: 'initial' | 'format_repair' | 'source_repair';
  startedAt: string;
  durationMs: number;
  model: string;
  generationId?: string;
  finishReason?: string;
  usage?: TraceUsage;
  reasoningDetails?: unknown[];
  policy?: TracePolicyAudit;
  repairDiagnostics?: string;
  rawContent?: string;
  source?: { tsx: string; css: string };
  buildCheck?: { ok: boolean; code?: string; diagnostics?: string };
  visualQa?: AppVisualQaTrace;
  error?: TraceErrorInfo;
}

export interface AppBuildTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'apps.build';
  conversationId?: string;
  messageId?: string;
  appId: string;
  versionId?: string;
  parentJobId?: string;
  status: 'completed' | 'waiting_review' | 'waiting_permission' | 'waiting_configuration' | 'failed' | 'cancelled';
  request?: string;
  modules?: string[];
  model?: string;
  buildModels?: { appPlanning: string; appCode: string };
  durationMs?: number;
  usage?: TraceUsage;
  planningAttempts: AppPlanningAttemptTrace[];
  codeAttempts: AppCodeAttemptTrace[];
  question?: string;
  error?: TraceErrorInfo;
  createdAt: string;
  updatedAt?: string;
}

export interface AppPublishTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'apps.publish';
  conversationId?: string;
  messageId?: string;
  parentJobId?: string;
  appId: string;
  versionId: string;
  status: 'completed' | 'waiting_configuration' | 'failed' | 'cancelled';
  url?: string;
  deploymentId?: string;
  durationMs?: number;
  error?: TraceErrorInfo;
  createdAt: string;
  updatedAt?: string;
}

export interface CaptureTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'capture.records';
  conversationId?: string;
  messageId?: string;
  source: string;
  sourceId: string;
  status: 'completed' | 'waiting_permission' | 'waiting_review' | 'failed' | 'cancelled';
  model?: string;
  usage?: TraceUsage;
  durationMs?: number;
  generationId?: string;
  finishReason?: string;
  reasoningDetails?: unknown[];
  policy?: TracePolicyAudit;
  rawOutput?: string;
  extractedCount?: number;
  rejectedCandidates?: Array<{ module?: string; path?: string; reason: string }>;
  reviewIds?: string[];
  receiptIds?: string[];
  outcomes?: unknown[];
  error?: TraceErrorInfo;
  createdAt: string;
  updatedAt?: string;
}

export interface MemoryExtractTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'memory.extract';
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  status: 'completed' | 'failed' | 'blocked';
  model?: string;
  usage?: TraceUsage;
  durationMs?: number;
  reasoningDetails?: unknown[];
  policy?: TracePolicyAudit;
  extractedCount?: number;
  savedCount?: number;
  error?: TraceErrorInfo;
  createdAt: string;
}

export interface MemoryDreamActionRecord {
  type: 'added' | 'merged' | 'reconciled' | 'archived' | 'enriched' | 'flagged_conflict' | 'staged_review';
  memoryId?: string;
  supersededMemoryIds?: string[];
  content?: string;
  previousContent?: string;
  slotKey?: string;
  keywords?: string[];
  reason: string;
  applied: boolean;
}

export interface MemoryDreamTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'memory.dream';
  conversationId?: string;
  status: 'completed' | 'skipped' | 'waiting_permission' | 'failed' | 'cancelled';
  skipReason?: string;
  mode: 'auto' | 'review';
  trigger: 'schedule' | 'manual';
  conversationsScanned: number;
  memoriesScanned: number;
  recordsScanned: number;
  skippedBlockedConversations?: number;
  actions: MemoryDreamActionRecord[];
  summary: string;
  model?: string;
  usage?: TraceUsage;
  durationMs?: number;
  error?: TraceErrorInfo;
  createdAt: string;
  updatedAt?: string;
}

export interface TraceChunkRecord {
  schemaVersion: 1;
  traceId: string;
  kind: 'trace.chunk';
  parentTraceId: string;
  conversationId?: string;
  appId?: string;
  partIndex: number;
  totalParts: number;
  payload: string;
  createdAt: string;
}

export type AnyTraceRecord = (
  | AssistantTurnTrace
  | AppBuildTrace
  | AppPublishTrace
  | CaptureTrace
  | MemoryExtractTrace
  | MemoryDreamTrace
) & {
  id?: string;
  chunked?: boolean;
  chunkIds?: string[];
  pendingSync?: boolean;
};

export type FeedbackRating = 'up' | 'down' | 'note';

export interface FeedbackFailureContext {
  source: 'chat-job' | 'chat-turn' | 'background-job' | 'error-banner';
  title?: string;
  jobId?: string;
  jobKind?: string;
  jobStatus?: string;
  jobStage?: string;
  attempts?: number;
  maxAttempts?: number;
  errorCode?: string;
  errorMessage: string;
  promptPreview?: string;
  steps?: Array<{ id: string; label: string; status: string; detail?: string }>;
  occurredAt?: string;
}

export interface FeedbackIncludedSections {
  messages: boolean;
  traces: boolean;
  apps: boolean;
  memoriesAndReceipts: boolean;
}

export interface FeedbackBundleSummary {
  conversationTitle?: string;
  messageCount: number;
  traceCount: number;
  appCount: number;
  appVersionCount: number;
  memoryCount: number;
  reviewCount: number;
  receiptCount: number;
  jobCount: number;
  approxBytes: number;
}

export interface SharedFeedbackBundle {
  schemaVersion: 1;
  feedbackId: string;
  submittedAt: string;
  briandVersion?: string;
  ownerDid?: string;
  rating: FeedbackRating;
  note?: string;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  includedSections: FeedbackIncludedSections;
  summary: FeedbackBundleSummary;
  conversation?: Record<string, unknown>;
  messages?: Array<Record<string, unknown>>;
  traces?: AnyTraceRecord[];
  apps?: Array<Record<string, unknown>>;
  appVersions?: Array<Record<string, unknown>>;
  jobs?: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  reviews?: Array<Record<string, unknown>>;
  receipts?: Array<Record<string, unknown>>;
}

export interface FeedbackRecord {
  schemaVersion: 1;
  feedbackId: string;
  serverSubmissionId?: string;
  conversationId: string;
  targetMessageId?: string;
  targetTraceId?: string;
  rating: FeedbackRating;
  note?: string;
  includedSections: FeedbackIncludedSections;
  summary: FeedbackBundleSummary;
  bundleDigest: string;
  bytes: number;
  createdAt: string;
}

/** Formats OpenRouter/model `reasoningDetails` entries into plain display text. */
export function formatReasoningDetails(details: unknown, options?: { fallbackJson?: boolean }): string | undefined {
  if (!Array.isArray(details) || !details.length) return undefined;
  const text = details
    .map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') return rec.text;
        if (typeof rec.summary === 'string') return rec.summary;
        if (options?.fallbackJson) {
          try {
            return JSON.stringify(rec);
          } catch {
            return '';
          }
        }
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
  return text || undefined;
}

/** Stitches `kind: 'trace.chunk'` overflow records back into full traces while preserving DWN record IDs. */
export function reassembleTraceChunks(rows: readonly Record<string, unknown>[]): AnyTraceRecord[] {
  const chunksByParent = new Map<
    string,
    Array<{ id?: string; partIndex: number; totalParts?: number; payload: string }>
  >();
  const parents: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (row && typeof row === 'object' && row.kind === 'trace.chunk' && typeof row.parentTraceId === 'string') {
      if (typeof row.partIndex !== 'number' || !Number.isInteger(row.partIndex) || row.partIndex < 0) continue;
      const list = chunksByParent.get(row.parentTraceId) ?? [];
      list.push({
        ...(typeof row.id === 'string' ? { id: row.id } : {}),
        partIndex: row.partIndex,
        ...(typeof row.totalParts === 'number' && Number.isInteger(row.totalParts) && row.totalParts > 0
          ? { totalParts: row.totalParts }
          : {}),
        payload: typeof row.payload === 'string' ? row.payload : '',
      });
      chunksByParent.set(row.parentTraceId, list);
    } else if (row && typeof row === 'object') {
      parents.push(row);
    }
  }
  const output: AnyTraceRecord[] = [];
  for (const row of parents) {
    if (row.chunked === true && typeof row.traceId === 'string') {
      const allChunks = chunksByParent.get(row.traceId);
      if (allChunks?.length) {
        const expectedIds = Array.isArray(row.chunkIds)
          ? row.chunkIds.filter((id): id is string => typeof id === 'string')
          : [];
        const matched =
          expectedIds.length && allChunks.some(chunk => chunk.id && expectedIds.includes(chunk.id))
            ? allChunks.filter(chunk => chunk.id && expectedIds.includes(chunk.id))
            : expectedIds.length && allChunks.some(chunk => typeof chunk.id === 'string')
              ? []
              : allChunks;
        const reportedTotals = new Set(
          matched
            .map(chunk => chunk.totalParts)
            .filter((total): total is number => typeof total === 'number' && Number.isInteger(total) && total > 0),
        );
        const inferredTotal = reportedTotals.size === 1 ? [...reportedTotals][0] : undefined;
        const expectedTotal = expectedIds.length || inferredTotal || 0;
        if (expectedTotal > 0) {
          const byIndex = new Map<number, string>();
          for (const chunk of matched) {
            if (chunk.partIndex < 0 || chunk.partIndex >= expectedTotal) continue;
            if (!byIndex.has(chunk.partIndex)) byIndex.set(chunk.partIndex, chunk.payload);
          }
          if (byIndex.size === expectedTotal) {
            const payloads: string[] = [];
            let complete = true;
            for (let i = 0; i < expectedTotal; i++) {
              const part = byIndex.get(i);
              if (part === undefined) {
                complete = false;
                break;
              }
              payloads.push(part);
            }
            if (complete) {
              try {
                const parsed = JSON.parse(payloads.join('')) as Record<string, unknown>;
                output.push({
                  ...parsed,
                  ...(typeof row.id === 'string' ? { id: row.id } : {}),
                  ...(row.pendingSync === true ? { pendingSync: true } : {}),
                } as AnyTraceRecord);
                continue;
              } catch {
                // Fall through to stub if chunk assembly fails.
              }
            }
          }
        }
      }
    }
    output.push({
      ...row,
      kind: typeof row.kind === 'string' ? row.kind : 'assistant.turn',
    } as AnyTraceRecord);
  }
  return output.sort(
    (a, b) =>
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      String(a.id ?? a.traceId ?? '').localeCompare(String(b.id ?? b.traceId ?? '')),
  );
}
