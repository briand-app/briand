import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import type {
  MemoryArchiveReason,
  MemoryDreamConfig,
  MemoryDreamMode,
  MemoryDreamState,
  MemoryRecord,
} from '@briand/shared/memory';
import type { MemoryDreamActionRecord, MemoryDreamTrace, TraceUsage } from '@briand/shared/traces';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { InferenceProvider } from '../inference.js';
import type { SafetyChecker } from '../safety-classifier.js';
import { sha256 } from './helpers.js';

export const DREAM_STATE_KEY = 'memory:dream-state';
export const MIN_DREAM_CREDITS_MICROS = 150_000;
export const QUIET_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_DREAM_CONVERSATIONS = 20;
export const MAX_MESSAGES_PER_CONVERSATION = 40;
export const MAX_PROMPT_BYTES = 60_000;
export const MAX_STRUCTURED_MODULES = 8;
export const MAX_RECORDS_PER_MODULE = 15;
export const MAX_ACTIVE_MEMORIES_IN_PROMPT = 120;

export const dreamScheduleId = (ownerDid: string): string => `memory-dream-${sha256(ownerDid).slice(0, 32)}`;

export interface MemoryDreamOverview {
  schedule: BackgroundSchedule | null;
  config: MemoryDreamConfig;
  state: MemoryDreamState | null;
  activeJob: BackgroundJob | null;
  journals: MemoryDreamTrace[];
  backgroundConnected: boolean;
}

export interface MemoryDreamServiceOptions {
  safety?: Pick<SafetyChecker, 'check'>;
  /** Optional credit-floor check on Gateway before waking BriandWorkerDO (returns false to skip at $0). */
  canRunDream?: (ownerDid: string) => boolean;
  now?: () => number;
}

export interface DreamStateRecord {
  record: BackgroundDataRecord | null;
  state: MemoryDreamState | null;
}

export interface EligibleConversation {
  id: string;
  title: string;
  updatedAt: string;
  externalSource?: string;
}

export interface DreamMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface StructuredSummary {
  module: string;
  label: string;
  path: string;
  recordId: string;
  title: string;
  summary: Record<string, unknown>;
}

export interface DreamGatheredInputs {
  stateRecord: BackgroundDataRecord | null;
  prevState: MemoryDreamState | null;
  effectiveMode: MemoryDreamMode;
  memoryRowById: Map<string, BackgroundDataRecord>;
  visibleMemories: MemoryRecord[];
  eligibleConversations: EligibleConversation[];
  selectedConversations: EligibleConversation[];
  messagesByConv: Map<string, DreamMessage[]>;
  structuredSummaries: StructuredSummary[];
}

export interface DreamMemoryLedger {
  readonly activeById: Map<string, MemoryRecord>;
  readonly seenActiveContent: Set<string>;
  readonly actions: MemoryDreamActionRecord[];
  hasRow(memoryId: string): boolean;
  screenText(text: string): Promise<boolean>;
  commitAndTrack(
    record: Omit<MemoryRecord, 'id'>,
    operationId: string,
  ): Promise<{ recordId: string; dataCid?: string; record: MemoryRecord }>;
  updateAndTrack(
    memory: MemoryRecord,
    patch: Partial<Omit<MemoryRecord, 'id'>>,
    operationId: string,
  ): Promise<MemoryRecord | null>;
  archiveMemory(
    memory: MemoryRecord,
    opts: { reason: MemoryArchiveReason; effectiveUntil?: string; supersededById?: string },
    operationId: string,
  ): Promise<boolean>;
}

export interface DreamContext {
  readonly owner: string;
  readonly traceId: string;
  readonly startedMs: number;
  readonly nowIso: string;
  readonly effectiveMode: MemoryDreamMode;
  readonly trigger: 'schedule' | 'manual';
  readonly jobContext: JobExecutionContext;
  readonly inference: InferenceProvider;
  readonly ledger: DreamMemoryLedger;
}

export interface DreamPassAResult {
  usage?: TraceUsage;
  modelUsed?: string;
  skippedBlockedConversations: number;
}

export interface DreamPassBResult {
  usage?: TraceUsage;
  modelUsed?: string;
  probesRun: number;
  probesMissed: number;
}
