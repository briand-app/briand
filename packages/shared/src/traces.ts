import type { AttachmentRef } from './attachments.js';
import type { WebSource } from './web-sources.js';
import type { JobProgressStep, TurnPlanPreview } from './background-jobs.js';

export interface TraceUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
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

interface TraceRecalledMemorySource {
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
  rounds?: InferenceRoundTrace[];
  passes?: TurnPassTrace[];
  policy?: TracePolicyAudit;
  sources?: WebSource[];
  saves?: Record<string, unknown>;
  queuedApps?: Array<{ jobId: string; kind?: 'apps.build'; buildJobId?: string }>;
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

export interface CaptureTrace {
  schemaVersion: 1;
  traceId: string;
  kind: 'capture.records';
  conversationId?: string;
  messageId?: string;
  source: string;
  sourceId: string;
  status: 'completed' | 'waiting_permission' | 'waiting_review' | 'failed' | 'cancelled';
  durationMs?: number;
  extractedCount?: number;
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

export type AnyTraceRecord = (
  | AssistantTurnTrace
  | AppBuildTrace
  | CaptureTrace
  | MemoryExtractTrace
  | MemoryDreamTrace
) & {
  id?: string;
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
  truncated?: boolean;
}

export interface FeedbackUploadJobStepSummary {
  id: string;
  status: string;
  stage?: string;
}

export interface FeedbackUploadJobSummary {
  id: string;
  kind: string;
  status: string;
  stage?: string;
  errorCode?: string;
  errorMessage?: string;
  attempts?: number;
  durationMs?: number;
  steps?: FeedbackUploadJobStepSummary[];
}

export interface FeedbackUploadTraceSummary {
  id: string;
  kind: string;
  model?: string;
  status?: string;
  errorCode?: string;
  durationMs?: number;
  toolNames?: string[];
}

export interface FeedbackUploadReviewSummary {
  reviewId: string;
  module: string;
  path: string;
  operation: string;
  status: string;
  waitCode?: string;
}

export interface FeedbackUploadDiagnosticsSummary {
  briandVersion?: string;
  conversationId?: string;
  messageId?: string;
  jobs?: FeedbackUploadJobSummary[];
  traces?: FeedbackUploadTraceSummary[];
  reviewSummary?: FeedbackUploadReviewSummary[];
  clientError?: string;
}

export type FeedbackUploadFullBundle = Omit<SharedFeedbackBundle, 'ownerDid'>;

export interface FeedbackUploadDiagnostics {
  mode: 'sanitized' | 'full';
  summary: FeedbackUploadDiagnosticsSummary;
  fullBundle?: FeedbackUploadFullBundle;
}

export interface FeedbackUploadPayload {
  rating: FeedbackRating;
  note: string;
  source: string;
  appVersion?: string;
  includeFullDiagnostics: boolean;
  diagnostics?: FeedbackUploadDiagnostics;
}

export interface FeedbackUploadResponse {
  ok: true;
  id: string;
  receivedAt: string;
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
