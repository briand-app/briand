import type { AppVerificationSummary } from './app-artifacts.js';
import type { MediaJobProgress, PendingMediaProjection } from './external-media.js';
import type { WebSource } from './web-sources.js';

/** Public job contract. Queue leases and sealed inputs never cross this boundary. */
export const BACKGROUND_JOB_KINDS = [
  'assistant.turn',
  'capture.records',
  'capture.undo',
  'apps.build',
  'apps.publish',
  'conversation.sync',
  'memory.propose',
  'memory.dream',
  'routine.run',
  'module.access',
  'media.generate',
] as const;
export type BackgroundJobKind = (typeof BACKGROUND_JOB_KINDS)[number];
export type BackgroundJobStatus =
  | 'queued'
  | 'running'
  | 'waiting_permission'
  | 'waiting_review'
  | 'waiting_configuration'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type AppPublicationState = 'not_requested' | 'pending' | 'published' | 'failed';

/** Where an app request should appear when its initiating view is reopened.
 * These references are for navigation. They confer no access to an app or job. */
export interface AppJobContext {
  conversationId?: string;
  messageId?: string;
  module?: string;
  buildJobId?: string;
}

export interface JobProgressStep {
  id: string;
  label: string;
  status: 'running' | 'completed' | 'failed';
  detail?: string;
}

export interface JobSteeringNote {
  id: string;
  text: string;
  status: 'queued' | 'applied';
  createdAt: string;
  appliedAt?: string;
}

export interface TurnPlanStep {
  id: string;
  title: string;
  detail?: string;
  enabled: boolean;
}

export interface TurnPlanPreview {
  summary: string;
  steps: TurnPlanStep[];
  status: 'pending' | 'approved' | 'skipped';
  userNote?: string;
}

export type EntitlementErrorBucket = 'private_ai' | 'image_gen' | 'video_gen' | 'dream' | 'safety';

export type EntitlementErrorCode =
  | 'WEEKLY_LIMIT_REACHED'
  | 'BACKGROUND_RESERVE_REACHED'
  | 'BACKGROUND_HOLD_BUSY'
  | 'COMPLETION_BUFFER_EXHAUSTED'
  | 'DREAM_SAFETY_CAP_REACHED'
  | 'AI_PLAN_EXPIRED'
  | 'ACCOUNT_SUSPENDED'
  | 'VM_SEAT_REQUIRED'
  | 'SESSION_SPEND_CAP_EXCEEDED'
  | 'DAILY_SPEND_CAP_EXCEEDED'
  | 'TOO_MANY_CONCURRENT_TASKS'
  | 'OPERATOR_CAPACITY_LIMIT';

export interface BackgroundJobError {
  code: string;
  message: string;
  retryable?: boolean;
  bucket?: EntitlementErrorBucket;
  resetsAt?: string;
  isFinalWeek?: boolean;
  aiExpiresAt?: string;
}

export interface BackgroundJob {
  id: string;
  kind: BackgroundJobKind;
  status: BackgroundJobStatus;
  title: string;
  stage: string;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string;
  completedAt?: string;
  error?: BackgroundJobError;
  result?: unknown;
  origin?: {
    channel: 'site' | 'mcp' | 'system';
    actorId: string;
    grantGeneration?: number;
    lineageGeneration?: number;
    grantedScopes?: readonly string[];
  };
  appContext?: AppJobContext;
  publicationJob?: BackgroundJob;
  progress?: {
    text?: string;
    draftText?: string;
    draftSources?: WebSource[];
    answerReady?: boolean;
    activity?: string;
    steps?: JobProgressStep[];
    steerings?: JobSteeringNote[];
    plan?: TurnPlanPreview;
    conversation?: Record<string, unknown>;
    userMessage?: Record<string, unknown>;
    appName?: string;
    moduleLabels?: string[];
    repairs?: number;
    maxRepairs?: number;
    formatRepairs?: number;
    maxFormatRepairs?: number;
    verification?: AppVerificationSummary;
    publicationState?: AppPublicationState;
    pendingMedia?: PendingMediaProjection;
    mediaProgress?: MediaJobProgress;
  };
}

export interface BackgroundJobEvent {
  sequence: number;
  jobId: string;
  status: BackgroundJobStatus;
  stage: string;
  createdAt: string;
}

export interface BackgroundSchedule {
  id: string;
  kind: BackgroundJobKind;
  title: string;
  intervalMs: number;
  enabled: boolean;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

export const isTerminalJob = (status: BackgroundJobStatus): boolean =>
  status === 'succeeded' || status === 'failed' || status === 'cancelled';
