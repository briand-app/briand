import { ACTOR_ORIGIN_CLASSES, type ActorOriginClass, type ActorProvenance } from '../capability-contract.js';

export const MEMORY_CATEGORIES = ['profile', 'preference', 'project', 'fact'] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];
export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'constraint'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];
const MEMORY_STATUSES = ['unreviewed', 'confirmed', 'superseded', 'hidden'] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
const MEMORY_ORIGIN_CLASSES = ACTOR_ORIGIN_CLASSES;
export type MemoryOriginClass = ActorOriginClass;

export interface MemoryEvidence {
  conversationId?: string;
  messageId?: string;
  recordId?: string;
  protocol?: string;
  excerpt?: string;
}

export interface MemoryCandidate {
  content: string;
  category: MemoryCategory;
  kind?: MemoryKind;
  slotKey?: string;
  replacesId?: string;
}

export type MemoryArchiveReason = 'expired' | 'merged' | 'reconciled';
export type MemoryDreamMode = 'auto' | 'review';

export interface MemoryDreamConfig {
  enabled: boolean;
  intervalHours: number;
  mode: MemoryDreamMode;
}

export interface MemoryDreamManualRun {
  requestId: string;
  admittedAt: string;
}

export interface MemoryDreamState {
  schemaVersion: 1;
  config: MemoryDreamConfig;
  watermarkAt?: string;
  /** Conversation IDs already scanned at the exact `watermarkAt` timestamp (handles timestamp ties). */
  watermarkSeenIds?: string[];
  lastDreamAt?: string;
  lastTraceId?: string;
  lastStatus?: 'completed' | 'skipped' | 'waiting_permission' | 'failed';
  lastSummary?: string;
  /** Recent manual consolidation admissions retained for rolling 24h rate limiting across restarts. */
  recentManualRuns?: MemoryDreamManualRun[];
}

export const DEFAULT_MEMORY_DREAM_CONFIG: Readonly<MemoryDreamConfig> = {
  enabled: true,
  intervalHours: 12,
  mode: 'auto',
};

export interface MemoryRecord {
  id: string;
  content: string;
  category?: string;
  kind?: MemoryKind;
  status?: MemoryStatus;
  originClass?: MemoryOriginClass;
  slotKey?: string;
  evidence?: MemoryEvidence[];
  supersedesId?: string;
  supersededById?: string;
  validFrom?: string;
  effectiveUntil?: string;
  provenance?: ActorProvenance;
  sourceConversationId?: string;
  sourceMessageId?: string;
  /** Optional consolidation salience score (0..1). */
  salience?: number;
  /** Optional lexical recall index terms (sanitized, lowercase). */
  keywords?: string[];
  /** Optional ISO-8601 expiration timestamp for time-bounded facts. */
  expiresAt?: string;
  /** Trace ID of the dream consolidation cycle that last created or updated this memory. */
  consolidationId?: string;
  /** ISO-8601 timestamp of the last dream consolidation cycle touching this memory. */
  lastConsolidatedAt?: string;
  /** Reversible archival reason assigned by memory consolidation. */
  archiveReason?: MemoryArchiveReason;
  /** Predecessor memory IDs merged into this memory by Dream consolidation. */
  mergedFromIds?: string[];
  /** Durable revision fingerprint of the predecessor reviewed when proposing a superseding correction. */
  reviewedPredecessorVersion?: string;
  updatedAt?: string;
  createdAt?: string;
}

export type NormalizedMemoryRecord<T extends MemoryRecord = MemoryRecord> = T &
  MemoryRecord & {
    kind: MemoryKind;
    status: MemoryStatus;
    originClass: MemoryOriginClass;
    evidence: MemoryEvidence[];
  };

export interface MemorySlotConflict<T extends MemoryRecord = MemoryRecord> {
  conflict: true;
  slotKey: string;
  candidates: NormalizedMemoryRecord<T>[];
}

export interface RecallMemoriesResult<T extends MemoryRecord = MemoryRecord> {
  memories: T[];
  conflict: boolean;
  conflicts: MemorySlotConflict<T>[];
}

export type CredentialLeakKind = 'api-key' | 'bearer-token' | 'private-key' | 'seed-phrase' | 'password-assignment';

export const MEMORY_CATEGORY_SET = new Set<MemoryCategory>(MEMORY_CATEGORIES);
export const MEMORY_KIND_SET = new Set<MemoryKind>(MEMORY_KINDS);
export const MEMORY_STATUS_SET = new Set<MemoryStatus>(MEMORY_STATUSES);
export const MEMORY_ORIGIN_CLASS_SET = new Set<MemoryOriginClass>(MEMORY_ORIGIN_CLASSES);
export const MEMORY_ARCHIVE_REASON_SET = new Set<MemoryArchiveReason>(['expired', 'merged', 'reconciled']);
