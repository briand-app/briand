import { createHash } from 'node:crypto';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import { moduleTitle, type DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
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
import type { SafetyChecker } from '../safety-classifier.js';
import type { validateImportedSchema } from '../schema-validation.js';
import type { CaptureService } from './service.js';

export const MAX_CAPTURE_BATCH_RECORDS = 50;
/** Leaves headroom for a newly created parent record alongside a full child batch. */
export const MAX_CAPTURE_CANDIDATES = MAX_CAPTURE_BATCH_RECORDS + 10;
/** How many records of one request are saved at once. Each is several round trips to the account's worker. */
export const SAVE_CONCURRENCY = 4;

export type AccessLevel = 'read' | 'write' | 'delete';
export const ACCESS_RANK: Record<AccessLevel, number> = { read: 0, write: 1, delete: 2 };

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
  mcpRequestDigest?: string;
  /** Internal metering category hint (e.g. `'routine'` for followups spawned by scheduled routines). */
  meteringCategory?: 'interactive' | 'routine';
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

export interface CaptureCheckpoint {
  candidates: CaptureCandidate[];
  results: CaptureResult[];
  resolved: Record<string, ResolvedCandidate>;
  /** Separately checkpointed portable files resolved/promoted before record commit (Plan 17). */
  promotedFiles?: Record<string, PortableFileRef>;
}

export interface ReviewWait {
  code: string;
  message: string;
  reviewId: string;
  issues?: unknown;
  requiredAccess?: Record<string, AccessLevel>;
}

export interface CandidateExecutionContext {
  host: CaptureService;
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

export const normalizeModuleAccess = (value: unknown): AccessLevel =>
  value === 'delete' ? 'delete' : value === 'read' ? 'read' : 'write';

export function mergeModuleAccessMap(map: Map<string, AccessLevel>, uri: string, level: AccessLevel): void {
  const prev = map.get(uri);
  if (!prev || ACCESS_RANK[level] > ACCESS_RANK[prev]) map.set(uri, level);
}

/** Builds a consolidated `waiting_permission` error preserving mixed per-module access and optional connector name. */
export function buildPermissionWaitError(
  perModule: ReadonlyMap<string, AccessLevel>,
  directory: readonly DirectoryModule[],
  connectorName?: string,
): JobWaitError {
  const modules = [...perModule.keys()];
  const labels = modules.map(uri => {
    const match = directory.find(item => item.bundle.definition.module === uri);
    return match ? moduleTitle(match.bundle) : uri;
  });
  const values = [...perModule.values()];
  const access: AccessLevel = values.includes('delete') ? 'delete' : values.includes('write') ? 'write' : 'read';
  const moduleAccess = new Set(values).size > 1 ? Object.fromEntries(perModule) : undefined;
  const verb = access === 'delete' ? 'remove' : access === 'read' ? 'read' : 'save';
  const message = moduleAccess
    ? `Allow access to ${labels.join(' and ')} to complete the requested changes.`
    : `Allow ${labels.join(' and ')} access to ${verb} the requested records.`;
  return new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', message, {
    permissionRequest: {
      modules,
      access,
      ...(moduleAccess ? { moduleAccess } : {}),
      ...(connectorName ? { connectorName } : {}),
    },
  });
}

/** Builds a consolidated `waiting_review` error merging review IDs and required access levels. */
export function buildReviewWaitError(reviewWaits: readonly ReviewWait[]): JobWaitError {
  const [first] = reviewWaits;
  const requiredAccess: Record<string, AccessLevel> = {};
  for (const wait of reviewWaits) {
    for (const [mod, level] of Object.entries(wait.requiredAccess ?? {})) mergeAccessLevel(requiredAccess, mod, level);
  }
  return new JobWaitError(
    'waiting_review',
    first.code,
    reviewWaits.length === 1 ? first.message : `${reviewWaits.length} records are waiting for your review.`,
    {
      reviewId: first.reviewId,
      reviewIds: reviewWaits.map(wait => wait.reviewId),
      ...(first.issues ? { issues: first.issues } : {}),
      ...(Object.keys(requiredAccess).length ? { requiredAccess } : {}),
    },
  );
}
