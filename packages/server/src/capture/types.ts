import { createHash } from 'node:crypto';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { TracePolicyAudit, TraceUsage } from '@briand/shared/traces';
import type {
  CaptureCandidate,
  CaptureEvidence,
  CaptureFileLink,
  CaptureFileRequest,
  CapturePolicy,
  CaptureSourceAttachment,
  CaptureUncertainField,
  CaptureValidationIssue,
} from '@briand/shared/workspace-protocol';
import { JobWaitError, type JobExecutionContext } from '../background-job-runner.js';
import type { InferenceProvider } from '../inference.js';
import type { SafetyChecker } from '../safety-classifier.js';
import type { validateImportedSchema } from '../schema-validation.js';

export const MAX_CAPTURE_BATCH_RECORDS = 50;
/** Leaves headroom for a newly created parent record alongside a full child batch. */
export const MAX_CAPTURE_CANDIDATES = MAX_CAPTURE_BATCH_RECORDS + 10;
/** How many records of one request are saved at once. Each is several round trips to the account's worker. */
export const SAVE_CONCURRENCY = 4;

export type AccessLevel = 'read' | 'write' | 'delete';
export const ACCESS_RANK: Record<AccessLevel, number> = { read: 0, write: 1, delete: 2 };

export interface Listing {
  rows: Map<string, BackgroundDataRecord>;
  loadedAt: number;
}

export interface CaptureRunOptions {
  directRequest?: boolean;
  /** Always require explicit owner review regardless of routine/automatic module policy (e.g., first batch for a new private collection). */
  requireReview?: boolean;
  /** Pre-loaded owner state from an active chat turn to avoid duplicate DWN queries. */
  prefetched?: {
    directory?: DirectoryModule[];
    purgeRows?: BackgroundDataRecord[];
    status?: BackgroundDataResult;
  };
  /** True only when the candidates were already vetted by GuardedInferenceProvider at tool-call time. */
  preVetted?: boolean;
}

export interface CaptureInput {
  source: CaptureEvidence['source'];
  sourceId: string;
  text: string;
  timeZone?: string;
  conversationId?: string;
  messageId?: string;
  actorId?: string;
  recentContext?: Array<{ role: 'user' | 'assistant'; content: string }>;
  mcpRequestDigest?: string;
  candidates?: Array<{
    operation?: 'save' | 'update' | 'delete';
    replaceData?: boolean;
    module: string;
    path: string;
    data: Record<string, unknown>;
    recordId?: string;
    parentContextId?: string;
    parentCandidateId?: string;
    key?: string;
    parentKey?: string;
    excerpt?: string;
    confidence?: number;
    ambiguous?: boolean;
    defaultedFields?: string[];
    expectedDataCid?: string;
    requireReview?: boolean;
    fileLinks?: CaptureFileLink[];
    fileRequests?: CaptureFileRequest[];
    uncertainFields?: CaptureUncertainField[];
    sourceAttachments?: CaptureSourceAttachment[];
    keepOriginalFiles?: boolean;
  }>;
}

export type BackgroundDataExecutor = (
  owner: string,
  request: BackgroundDataOperation,
  context?: JobExecutionContext,
) => Promise<BackgroundDataResult>;

export interface CaptureServiceOptions {
  data: BackgroundDataExecutor;
  inference?: InferenceProvider;
  safety?: SafetyChecker;
  requireSafety?: boolean;
  checkRequester?: (context: JobExecutionContext, module: string, access?: 'read' | 'write') => string | undefined;
  /** Called when a list the Inbox or Apps page reads (reviews, receipts, apps) changed. */
  onListingChange?: (owner: string, module: string, path: string) => void;
}

interface CaptureResult {
  candidateId: string;
  operationId?: string;
  module: string;
  path?: string;
  recordId?: string;
  contextId?: string;
  operation?: 'create' | 'update' | 'delete';
  committedAt?: string;
  status: 'saved' | 'deleted' | 'duplicate' | 'disabled';
}

export interface ResolvedCandidate {
  candidateDigest: string;
  data: Record<string, unknown>;
  before?: Record<string, unknown>;
  recordId?: string;
  expectedDataCid?: string;
  contextId?: string;
}

export interface CaptureCheckpointTrace {
  model?: string;
  usage?: TraceUsage;
  generationId?: string;
  finishReason?: string;
  reasoningDetails?: unknown[];
  policy?: TracePolicyAudit;
  rawOutput?: string;
  rejectedCandidates?: Array<{ module?: string; path?: string; reason: string }>;
}

export interface CaptureCheckpoint {
  candidates: CaptureCandidate[];
  results: CaptureResult[];
  resolved: Record<string, ResolvedCandidate>;
  /** Separately checkpointed portable files resolved/promoted before record commit (Plan 17). */
  promotedFiles?: Record<string, PortableFileRef>;
  trace?: CaptureCheckpointTrace;
}

export interface ReviewWait {
  code: string;
  message: string;
  reviewId: string;
  issues?: unknown;
  requiredAccess?: Record<string, AccessLevel>;
}

/**
 * Structural host interface wired to the `CaptureService` instance so internal helpers
 * invoke public service methods dynamically (preserving test monkey-patches on `directory`/`records`).
 */
export interface CaptureHost {
  readonly options: CaptureServiceOptions;
  listed(owner: string, module: string, path: string): Promise<BackgroundDataRecord[]>;
  records(
    owner: string,
    module: string,
    path: string,
    context?: JobExecutionContext,
    tags?: Record<string, string>,
    parentContextId?: string,
    options?: { maxRecords?: number; truncate?: boolean },
  ): Promise<BackgroundDataRecord[]>;
  readRecordById(
    owner: string,
    module: string,
    path: string,
    recordId: string,
    context?: JobExecutionContext,
    parentContextId?: string,
  ): Promise<BackgroundDataRecord | undefined>;
  directory(owner: string, context?: JobExecutionContext): Promise<DirectoryModule[]>;
  upsert(
    owner: string,
    path: string,
    key: string,
    data: Record<string, unknown>,
    operationId: string,
    context?: JobExecutionContext,
    known?: BackgroundDataRecord | null,
  ): Promise<string>;
  upsertModule(
    owner: string,
    module: string,
    path: string,
    key: string,
    data: Record<string, unknown>,
    operationId: string,
    context?: JobExecutionContext,
    known?: BackgroundDataRecord | null,
  ): Promise<string>;
  policies(owner: string, context?: JobExecutionContext): Promise<CapturePolicy[]>;
}

export interface CandidateExecutionContext {
  host: CaptureHost;
  owner: string;
  input: CaptureInput;
  options: CaptureRunOptions;
  directory: DirectoryModule[];
  context: JobExecutionContext;
  checkpoint: CaptureCheckpoint;
  reviewWaits: ReviewWait[];
  permissionModules: Map<string, { connectorName?: string; access: AccessLevel }>;
  isMcpChannel: boolean;
  isFreshReceiptWrite: boolean;
  safetyPrechecked: Set<string>;
  addPermissionWait(module: string, access: AccessLevel, connectorName?: string): void;
  hasDeleteAccess(module: string): Promise<boolean>;
  waitForReview(
    code: string,
    message: string,
    reviewId: string,
    issues?: unknown,
    requiredAccess?: Record<string, AccessLevel>,
  ): void;
  policies(): Promise<CapturePolicy[]>;
  worker(): Promise<BackgroundDataResult>;
  getReviewRecord(reviewId: string): Promise<BackgroundDataRecord | undefined>;
  collection(candidate: CaptureCandidate, shared: boolean): Promise<BackgroundDataRecord[]>;
  invalidateCollection(module?: string, path?: string, parentContextId?: string): void;
  validate: typeof validateImportedSchema;
}

export const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

export const asData = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

export function safetyKey(operation: string, candidateId: string, payload: unknown): string {
  return `${operation}:${candidateId}:${hash(canonicalJson(payload))}`;
}

export function toValidationIssues(
  errors: readonly { instancePath?: string; message?: string; keyword?: string }[],
): CaptureValidationIssue[] {
  const seen = new Set<string>();
  const issues: CaptureValidationIssue[] = [];
  for (const err of errors) {
    const path = (err.instancePath ?? '').replace(/^\//, '').replace(/\//g, '.');
    const message = err.message ?? err.keyword ?? 'Invalid value';
    const key = `${path}:${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ path, message });
    if (issues.length >= 8) break;
  }
  return issues;
}

export function mergeCaptureUsage(total: TraceUsage | undefined, part: TraceUsage | undefined): TraceUsage | undefined {
  if (!part) return total;
  if (!total) return { ...part };
  return {
    promptTokens: total.promptTokens + part.promptTokens,
    completionTokens: total.completionTokens + part.completionTokens,
    totalTokens: total.totalTokens + part.totalTokens,
    ...(total.cost !== undefined || part.cost !== undefined ? { cost: (total.cost ?? 0) + (part.cost ?? 0) } : {}),
  };
}

export function extractPermissionRequest(error: unknown): Record<string, unknown> | undefined {
  return error instanceof JobWaitError &&
    error.status === 'waiting_permission' &&
    isRecord(error.result) &&
    isRecord(error.result.permissionRequest)
    ? error.result.permissionRequest
    : undefined;
}

export function mergeAccessLevel(target: Record<string, AccessLevel>, module: string, level: AccessLevel): void {
  const previous = target[module];
  if (!previous || ACCESS_RANK[level] > ACCESS_RANK[previous]) target[module] = level;
}
