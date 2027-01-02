import { createHmac } from 'node:crypto';
import type { BackgroundJob, BackgroundJobKind, BackgroundJobStatus } from '@briand/shared/background-jobs';
import type { MemoryDreamState } from '@briand/shared/memory';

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

export interface EnqueueJobInitialWait {
  status: 'waiting_review';
  code: string;
  message: string;
  stage?: string;
  result?: unknown;
  checkpoint?: unknown;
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
  initialWait?: EnqueueJobInitialWait;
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

export type DreamRunMeta = Pick<MemoryDreamState, 'lastDreamAt' | 'lastTraceId' | 'lastStatus' | 'lastSummary'>;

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
