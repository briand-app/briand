import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundDataResult } from '@briand/shared/background-data';
import type { JobProgressStep, TurnPlanPreview } from '@briand/shared/background-jobs';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import type { ModuleProposalCheckpoint } from '@briand/shared/module-proposal';
import type { AssistantTurnTrace, TraceReferencedRecord, TurnPassTrace } from '@briand/shared/traces';
import type { JobExecutionContext, JobOutcome, JobWaitError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { CaptureInput, CaptureRunOptions } from '../capture-service.js';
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
  /** Optional allowlisted app-builder A/B variant selected by browser flag. */
  appModelVariant?: string;
  /** True when the turn comes from live voice mode so replies are concise and natural aloud. */
  voiceMode?: boolean;
  /** True for zero-prompt multimodal quick capture turns (extract attached files into a review card). */
  quickCapture?: boolean;
  /** True when the message came from voice dictation (supports multi-module batch splits). */
  voiceDump?: boolean;
  /** Controls editable plan previews for compound multi-step turns (default 'never' for headless compatibility). */
  planPreview?: 'auto' | 'always' | 'never';
  /** Explicit owner opt-in allowing Briand to propose a new private collection when built-ins fall short. */
  allowModuleAuthoring?: boolean;
}

export interface PendingAppBuildIntent {
  id: string;
  request?: string;
  explicitModules?: string[];
  writeModules?: string[];
  appId?: string;
  publish: boolean;
  modelVariant?: string;
  /** Keys in `state.saves` relevant to this app build intent. */
  saveKeys: string[];
  /** Set when `app_build` ran before `records_save` in a save+build request so reconciliation happens after the pass. */
  awaitEndOfPass?: boolean;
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

export interface ChatCheckpoint {
  conversation?: StoredChatRecord;
  userMessage?: StoredChatRecord;
  userCreatedAt?: string;
  attachments?: AttachmentRef[];
  derivedAttachments?: DerivedAttachmentEntry[];
  generatedAttachments?: AttachmentRef[];
  codeRunCount?: number;
  attachmentInspectCount?: number;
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
  /** Private durable state for a proposed custom collection (never logged or exposed as raw rows). */
  moduleProposal?: ModuleProposalCheckpoint;
  moduleProposalRepairs?: number;
  directCaptureDone?: boolean;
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
  runOpts?: Pick<CaptureRunOptions, 'preVetted' | 'directRequest' | 'requireReview'>,
) => Promise<JobOutcome>;

/** Minimal context needed when resuming a pending or approved module proposal before history loads. */
export interface ModuleProposalReplayContext {
  readonly workspace: BackgroundWorkspace;
  readonly owner: string;
  readonly input: BackgroundChatInput;
  readonly context: JobExecutionContext;
  readonly state: ChatCheckpoint;
  persist(stage: string): void;
  noteStep: ChatStepNotifier;
  ensureUserMessage(): Promise<StoredChatRecord>;
  saveRecords: ChatSaveRecordsFn;
  /** Fetches a fresh module directory from the worker and syncs cached/prefetched directory state. */
  refreshDirectory(): Promise<DirectoryModule[]>;
}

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
  /** Fetches a fresh module directory (e.g. under the module-authoring lock) and updates cached/prefetched state. */
  refreshDirectory(): Promise<DirectoryModule[]>;
  /** Lazily fetches and caches wallet module-access status for this pass. */
  getAccessStatus(): Promise<BackgroundDataResult>;
  /** Modules saved earlier in this conversation (from assistant message metadata or receipts fallback). */
  getRecentModules(): Promise<string[]>;
  /** Upserts a referenced record into `state.referencedRecords` (capped at 40 entries). */
  recordReferenced(entry: TraceReferencedRecord): void;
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
