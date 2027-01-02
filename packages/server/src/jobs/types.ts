import { createHmac } from 'node:crypto';
import type { BackgroundJob, BackgroundJobKind, BackgroundJobStatus } from '@briand/shared/background-jobs';
import type { MemoryDreamManualRun, MemoryDreamState } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';

export class BackgroundJobError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class JobLeaseLostError extends BackgroundJobError {
  constructor() {
    super('This execution no longer owns the job.', 'JOB_LEASE_LOST', 409);
  }
}

export interface EnqueueJob {
  ownerDid: string;
  kind: BackgroundJobKind;
  title: string;
  input: unknown;
  idempotencyKey: string;
  maxAttempts?: number;
  availableAt?: number;
  origin?: BackgroundJob['origin'];
  parentId?: string;
}

export interface JobLease {
  job: BackgroundJob;
  ownerDid: string;
  token: string;
  generation: number;
  expiresAt: number;
  input: unknown;
  checkpoint: unknown;
}

export interface JobRow {
  id: string;
  owner_did: string;
  status: BackgroundJobStatus;
  stage: string;
  [key: string]: any;
}

export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  endpointHost: string;
  createdAt: string;
  lastDeliveredAt?: string;
  lastError?: string;
}

export type DreamRunMeta = Pick<
  MemoryDreamState,
  'lastDreamAt' | 'lastTraceId' | 'lastStatus' | 'lastSummary' | 'recentManualRuns'
>;

export const MANUAL_DREAM_MAX_RUNS_PER_24H = 2;
export const MANUAL_DREAM_RATE_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;

const DREAM_STATUS_SET = new Set<NonNullable<MemoryDreamState['lastStatus']>>([
  'completed',
  'skipped',
  'waiting_permission',
  'failed',
]);

/**
 * Validates, deduplicates (by `requestId`, keeping earliest valid `admittedAt`), prunes to the
 * rolling `windowMs` ending at `nowMs`, and caps manual Dreaming admission entries to the newest `maxEntries`.
 */
export function normalizeRecentManualDreamRuns(
  raw: unknown,
  nowMs: number,
  windowMs = MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
  maxEntries = MANUAL_DREAM_MAX_RUNS_PER_24H,
): MemoryDreamManualRun[] {
  if (!Array.isArray(raw) || maxEntries <= 0) return [];
  const cutoff = nowMs - windowMs;
  const byRequestId = new Map<string, { requestId: string; admittedAt: string; admittedMs: number }>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.requestId !== 'string' || typeof item.admittedAt !== 'string') continue;
    const requestId = item.requestId.trim();
    if (!requestId || requestId.length > 160) continue;
    const admittedMs = Date.parse(item.admittedAt);
    if (!Number.isFinite(admittedMs) || admittedMs <= cutoff) continue;
    const existing = byRequestId.get(requestId);
    if (!existing || admittedMs < existing.admittedMs) {
      byRequestId.set(requestId, {
        requestId,
        admittedAt: new Date(admittedMs).toISOString(),
        admittedMs,
      });
    }
  }
  const sorted = [...byRequestId.values()].sort((a, b) =>
    a.admittedMs !== b.admittedMs ? a.admittedMs - b.admittedMs : a.requestId.localeCompare(b.requestId),
  );
  return sorted.slice(-maxEntries).map(({ requestId, admittedAt }) => ({ requestId, admittedAt }));
}

export function mergeRecentManualDreamRuns(
  lists: readonly unknown[],
  nowMs: number,
  windowMs = MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
  maxEntries = MANUAL_DREAM_MAX_RUNS_PER_24H,
): MemoryDreamManualRun[] {
  const combined: unknown[] = [];
  for (const list of lists) {
    if (Array.isArray(list)) combined.push(...list);
  }
  return normalizeRecentManualDreamRuns(combined, nowMs, windowMs, maxEntries);
}

export function sanitizeDreamRunMeta(raw: unknown, nowMs: number): DreamRunMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const out: DreamRunMeta = {};
  if (typeof raw.lastDreamAt === 'string' && raw.lastDreamAt.trim() && raw.lastDreamAt.length <= 64) {
    if (Number.isFinite(Date.parse(raw.lastDreamAt))) out.lastDreamAt = raw.lastDreamAt.trim();
  }
  if (typeof raw.lastTraceId === 'string' && raw.lastTraceId.trim() && raw.lastTraceId.length <= 240) {
    out.lastTraceId = raw.lastTraceId.trim();
  }
  if (
    typeof raw.lastStatus === 'string' &&
    DREAM_STATUS_SET.has(raw.lastStatus as NonNullable<MemoryDreamState['lastStatus']>)
  ) {
    out.lastStatus = raw.lastStatus as NonNullable<MemoryDreamState['lastStatus']>;
  }
  if (typeof raw.lastSummary === 'string' && raw.lastSummary.trim()) {
    out.lastSummary = raw.lastSummary.trim().slice(0, 1000);
  }
  const recentManualRuns = normalizeRecentManualDreamRuns(raw.recentManualRuns, nowMs);
  if (recentManualRuns.length > 0) {
    out.recentManualRuns = recentManualRuns;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeDreamRunMeta(
  primary: DreamRunMeta | undefined,
  secondary: DreamRunMeta | undefined,
  nowMs: number,
): DreamRunMeta | undefined {
  const cleanPrimary = sanitizeDreamRunMeta(primary, nowMs);
  const cleanSecondary = sanitizeDreamRunMeta(secondary, nowMs);
  if (!cleanPrimary && !cleanSecondary) return undefined;
  const mergedRuns = mergeRecentManualDreamRuns(
    [cleanSecondary?.recentManualRuns, cleanPrimary?.recentManualRuns],
    nowMs,
  );
  const merged: DreamRunMeta = {
    ...(cleanSecondary ?? {}),
    ...(cleanPrimary ?? {}),
  };
  if (mergedRuns.length > 0) merged.recentManualRuns = mergedRuns;
  else delete merged.recentManualRuns;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export type LedgerStateDomain = 'routines' | 'briefings' | 'dream' | 'notification-prefs';
export interface LedgerStateChangeMeta {
  activityOnly?: boolean;
}
export type LedgerStateChangeListener = (
  ownerDid: string,
  domain: LedgerStateDomain,
  meta?: LedgerStateChangeMeta,
) => void;

export const MAX_INPUT_BYTES = 512 * 1024;
export const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
export const MAX_QUEUED_PER_OWNER = 100;
export const ACTIVE_STATUS_SQL = "('queued','running','waiting_permission','waiting_review','waiting_configuration')";

export const iso = (time: number): string => new Date(time).toISOString();

const referenceKeys = new Set([
  'id',
  'sourceId',
  'recordId',
  'conversationId',
  'sourceConversationId',
  'conversationExternalId',
  'messageId',
  'sourceMessageId',
  'memoryId',
  'conversationKey',
  'externalId',
  'parentId',
]);

export function sourceReferences(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) sourceReferences(item, found);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (referenceKeys.has(key) && typeof item === 'string') found.add(item);
      else if (item && typeof item === 'object') sourceReferences(item, found);
    }
  }
  return found;
}

export function boundedJson(value: unknown, maxBytes = MAX_INPUT_BYTES): string {
  const encoded = JSON.stringify(value ?? null);
  if (Buffer.byteLength(encoded) > maxBytes) {
    throw new BackgroundJobError('Job data is too large.', 'JOB_INPUT_TOO_LARGE', 413);
  }
  return encoded;
}

export function boundedText(value: string, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new BackgroundJobError(`Invalid ${label}.`, 'INVALID_JOB');
  }
  return value.trim();
}

export function computeReferenceDigest(key: Buffer, owner: string, reference: string): string {
  return createHmac('sha256', key).update(`${owner}\0${reference}`).digest('hex');
}
