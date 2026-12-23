import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundDataResult } from '@briand/shared/background-data';
import type { JobProgressStep, TurnPlanPreview } from '@briand/shared/background-jobs';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { isRecord } from '@briand/shared/record-schema';
import type { AssistantTurnTrace, TraceReferencedRecord, TurnPassTrace } from '@briand/shared/traces';
import { type JobExecutionContext, type JobOutcome, JobWaitError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { CaptureInput, CaptureRunOptions } from '../capture/index.js';
import type { CodeSandboxRunner } from '../code-sandbox.js';
import type { ImageGenerator } from '../image-generation.js';
import type { InferenceResult, InferenceTool } from '../inference.js';
import type { AttachmentAnalyzer } from '../media-analysis.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import type { SafetyChecker } from '../safety-classifier.js';

export interface DerivedAttachmentEntry {
  sourceRecordId: string;
  kind: 'id-portrait';
  documentType?: string;
  ref: AttachmentRef;
  portablePortraitRef?: PortableFileRef;
  portableSourceRef?: PortableFileRef;
}

export interface BackgroundChatInput {
  text: string;
  /** The IANA zone of the browser that sent the message, so that "9am" means the owner's 9am. */
  timeZone?: string;
  conversationId?: string;
  conversationKey: string;
  attachments?: AttachmentRef[];
  /** True when the turn comes from live voice mode so replies are concise and natural aloud. */
  voiceMode?: boolean;
  /** True for zero-prompt multimodal quick capture turns (extract attached files into a review card). */
  quickCapture?: boolean;
  /** True when the message came from voice dictation (supports multi-module batch splits). */
  voiceDump?: boolean;
  /** Controls editable plan previews for compound multi-step turns (default 'never' for headless compatibility). */
  planPreview?: 'auto' | 'always' | 'never';
}

export interface PendingAppBuildIntent {
  id: string;
  request?: string;
  explicitModules?: string[];
  writeModules?: string[];
  appId?: string;
  publish: boolean;
  /** Keys in `state.saves` relevant to this app build intent. */
  saveKeys: string[];
  /** True when this build depends on an explicit save from this turn that has not occurred yet. */
  requiresSave?: boolean;
  status: 'pending' | 'queued' | 'skipped_dismissed' | 'blocked_missing_modules' | 'failed';
  jobId?: string;
  idempotencyKey: string;
  resolvedModules?: string[];
  missingModules?: string[];
  failureReason?: string;
}

export interface StoredChatRecord {
  id: string;
  data: Record<string, unknown>;
}

export interface ChatSaveEntry {
  input: CaptureInput;
  checkpoint?: unknown;
  outcome?: JobOutcome;
}

export interface QueuedAppEntry {
  jobId: string;
  kind?: 'apps.build' | 'apps.publish';
  buildJobId?: string;
}

export interface ChatNotebookWriteEntry {
  mode: 'create' | 'append' | 'replace';
  pageContextId: string;
  title?: string;
  pass: number;
  result: Record<string, unknown>;
}

export interface ChatCheckpoint {
  conversation?: StoredChatRecord;
  userMessage?: StoredChatRecord;
  userCreatedAt?: string;
  attachments?: AttachmentRef[];
  derivedAttachments?: DerivedAttachmentEntry[];
  generatedAttachments?: AttachmentRef[];
  generatedImageCount?: number;
  codeRunCount?: number;
  attachmentInspectCount?: number;
  timeoutRetries?: number;
  answer?: InferenceResult;
  answerCreatedAt?: string;
  assistantMessage?: StoredChatRecord;
  queuedApps?: QueuedAppEntry[];
  pendingAppBuilds?: PendingAppBuildIntent[];
  partialText?: string;
  answerReady?: boolean;
  activity?: string;
  steps?: JobProgressStep[];
  /** What the model had found and written when the turn stopped to wait for the owner, and the sources it cited. */
  draft?: { content: string; sources?: InferenceResult['sources'] };
  /** True once a pass has paused for owner review/permission so resume skips redundant research even if draft is empty. */
  resumedFromWait?: boolean;
  saves?: Record<string, ChatSaveEntry>;
  /** Completed notebook writes in this turn, used to prevent duplicate appends/creates on resumed passes. */
  notebookWrites?: Record<string, ChatNotebookWriteEntry>;
  postTurnMemoryDone?: boolean;
  recentContext?: Array<{ role: 'user' | 'assistant'; content: string }>;
  passes?: TurnPassTrace[];
  recalledMemories?: AssistantTurnTrace['recalledMemories'];
  referencedRecords?: TraceReferencedRecord[];
  appliedSteerings?: Array<{ id: string; text: string; createdAt: string; appliedAt: string }>;
  plan?: TurnPlanPreview;
  systemPrompt?: string;
}

export interface BackgroundChatServiceOptions {
  safety?: Pick<SafetyChecker, 'check'>;
  semanticIndex?: MemorySemanticIndex;
  attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
  imageGenerator?: Pick<ImageGenerator, 'model' | 'generate'>;
  codeSandbox?: CodeSandboxRunner;
  webFetchTool?: () => InferenceTool;
  searchTools?: () => readonly InferenceTool[];
  geocodeFetch?: typeof fetch;
}

export type ChatStepNotifier = (
  id: string,
  label: string,
  status: JobProgressStep['status'],
  stage?: string,
  detail?: string,
) => void;

export type ChatSaveRecordsFn = (
  key: string,
  candidates?: CaptureInput['candidates'],
  runOpts?: Pick<CaptureRunOptions, 'preVetted' | 'directRequest' | 'requireReview'> & {
    /** Keep `state.saves[key]` on non-wait errors when resuming an already-persisted save entry. */
    preserveOnError?: boolean;
  },
) => Promise<JobOutcome>;

/** Shared mutable turn-pass context replacing the closure inside `BackgroundChatService.run()`. */
export interface ChatTurnContext {
  readonly workspace: BackgroundWorkspace;
  readonly options: BackgroundChatServiceOptions;
  readonly owner: string;
  readonly input: BackgroundChatInput;
  readonly isQuickCapture: boolean;
  readonly context: JobExecutionContext;
  readonly state: ChatCheckpoint;
  /** True when the turn's inference provider is wrapped by `GuardedInferenceProvider`. */
  readonly inTurnPreVetted: boolean;
  /** True when any prior message in this conversation already recorded `appBuildJobIds`. */
  readonly hasHistoryAppBuilds: boolean;
  /** All conversation attachments (unbounded; mutated in place when tools save generated files or images). */
  readonly knownAttachments: Map<string, AttachmentRef>;
  /** Waits accumulated across tool calls in this pass; combined once via `combinedWait` after inference. */
  readonly waits: JobWaitError[];
  /** Schema-correction retries already asked in this pass (shared by `records_save` and `records_update`, capped at 2). */
  correctionsAsked: number;
  /**
   * Build intent IDs already queued before the current inference pass started.
   * Populated after pre-pass reconciliation and read at tool-execution time (never snapshot at tool creation).
   */
  priorQueuedAppBuildIds: ReadonlySet<string>;
  persist(stage: string): void;
  noteStep: ChatStepNotifier;
  saveRecords: ChatSaveRecordsFn;
  /** Lazily fetches and caches the module directory for this pass while keeping prefetched state in sync. */
  getDirectory(): Promise<DirectoryModule[]>;
  /** Lazily fetches and caches wallet module-access status for this pass. */
  getAccessStatus(): Promise<BackgroundDataResult>;
  /** Modules saved earlier in this conversation (from assistant message metadata or receipts fallback). */
  getRecentModules(): Promise<string[]>;
  /** Upserts a referenced record into `state.referencedRecords` (capped at 40 entries). */
  recordReferenced(entry: TraceReferencedRecord): void;
}

/** Captures a `JobWaitError` into `ctx.waits` and returns a standardized tool result, rethrowing non-wait errors. */
export function captureToolWait(
  ctx: ChatTurnContext,
  error: unknown,
  message: string | ((wait: JobWaitError) => string),
  options?: { includeResult?: boolean },
): { result: Record<string, unknown> } {
  if (!(error instanceof JobWaitError)) throw error;
  ctx.waits.push(error);
  return {
    result: {
      status: error.status,
      message: typeof message === 'function' ? message(error) : message,
      ...(options?.includeResult !== false && isRecord(error.result) ? error.result : {}),
    },
  };
}

/** Concatenates the user's turn message with any applied mid-flight steering notes. */
export function userTurnText(ctx: ChatTurnContext): string {
  return [ctx.input.text, ...(ctx.state.appliedSteerings ?? []).map(item => item.text)].filter(Boolean).join('\n');
}

/** Builds a strict JSON-schema `InferenceTool` matching the chat function-calling contract. */
export function defineChatTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[],
  execute: InferenceTool['execute'],
): InferenceTool {
  return {
    definition: {
      type: 'function',
      function: {
        name,
        description,
        parameters: { type: 'object', properties, required: [...required], additionalProperties: false },
      },
    },
    execute,
  };
}
