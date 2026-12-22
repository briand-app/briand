import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BackgroundJob,
  BackgroundJobKind,
  BackgroundJobStatus,
  JobSteeringNote,
} from '@briand/shared/background-jobs';
import type { OwnerChangeListeners } from '../change-feed.js';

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

export interface JobLedgerContext {
  readonly db: DatabaseSync;
  readonly key: Buffer;
  readonly now: () => number;
  readonly changes: OwnerChangeListeners;
  seal(owner: string, id: string, field: string, value: unknown): string;
  unseal(owner: string, id: string, field: string, value: string | null): any;
  transaction<T>(fn: () => T): T;
  event(row: Pick<JobRow, 'id' | 'owner_did' | 'status' | 'stage'>): void;
  row(owner: string, id: string): JobRow;
  publicJob(row: JobRow): BackgroundJob;
  listSteerings(owner: string, jobId: string): JobSteeringNote[];
  insert(input: EnqueueJob): JobRow;
  get(owner: string, id: string): BackgroundJob;
  referenceDigest(owner: string, reference: string): string;
}

export const MAX_INPUT_BYTES = 512 * 1024;
export const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
export const MAX_QUEUED_PER_OWNER = 100;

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
