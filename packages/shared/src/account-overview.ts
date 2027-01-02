export type MeteringUsageCategory = 'interactive' | 'routine' | 'dreaming' | 'safety';
export type MeteringBucket = 'private_ai' | 'image_gen' | 'video_gen';

export type MeteringErrorCode =
  | 'WEEKLY_LIMIT_REACHED'
  | 'ROUTINE_RESERVE_REACHED'
  | 'DREAMING_CAP_REACHED'
  | 'SAFETY_CAP_REACHED'
  | 'AI_PLAN_EXPIRED'
  | 'VM_SEAT_REQUIRED'
  | 'ACCOUNT_SUSPENDED'
  | 'DAILY_SPEND_LIMIT'
  | 'SESSION_SPEND_LIMIT'
  | 'METERING_UNAVAILABLE';

export const METERING_ERROR_CODES: ReadonlySet<string> = new Set<MeteringErrorCode>([
  'WEEKLY_LIMIT_REACHED',
  'ROUTINE_RESERVE_REACHED',
  'DREAMING_CAP_REACHED',
  'SAFETY_CAP_REACHED',
  'AI_PLAN_EXPIRED',
  'VM_SEAT_REQUIRED',
  'ACCOUNT_SUSPENDED',
  'DAILY_SPEND_LIMIT',
  'SESSION_SPEND_LIMIT',
  'METERING_UNAVAILABLE',
]);

export const METERING_BUCKETS: ReadonlySet<string> = new Set<MeteringBucket>(['private_ai', 'image_gen', 'video_gen']);

export interface MeteringErrorPayload {
  code: MeteringErrorCode;
  bucket?: MeteringBucket;
  resetsAt?: string;
  message: string;
}

export interface UsageBucketView {
  percent: number;
  inBuffer: boolean;
  exhausted: boolean;
  resetsAt: string | null;
}

export interface AccountPlanOverview {
  active: boolean;
  vmSeatActive: boolean;
  weekNumber: number;
  totalWeeks: 13;
  aiExpiresAt: string | null;
  vmSeatExpiresAt: string | null;
  weekResetsAt: string | null;
}

export interface AccountOverviewResponse {
  accountId: string;
  suspended: boolean;
  plan: AccountPlanOverview;
  usage: {
    privateAi: UsageBucketView;
    imageGen: UsageBucketView;
    videoGen: UsageBucketView;
  };
}

export function isMeteringErrorCode(value: unknown): value is MeteringErrorCode {
  return typeof value === 'string' && METERING_ERROR_CODES.has(value);
}

export function isMeteringBucket(value: unknown): value is MeteringBucket {
  return typeof value === 'string' && METERING_BUCKETS.has(value);
}

/** Dollar-free user-facing message for structured metering errors (strictly zero `$`, `USD`, or `credits`). */
export function formatMeteringErrorMessage(
  code: MeteringErrorCode,
  options?: { bucket?: MeteringBucket; resetsAt?: string },
): string {
  switch (code) {
    case 'WEEKLY_LIMIT_REACHED':
      if (options?.bucket === 'image_gen') return 'You have reached your weekly image generation allowance.';
      if (options?.bucket === 'video_gen') return 'You have reached your weekly video generation allowance.';
      return 'You have reached your weekly Private AI allowance.';
    case 'ROUTINE_RESERVE_REACHED':
      return 'Scheduled routine paused to preserve your remaining weekly Private AI allowance.';
    case 'DREAMING_CAP_REACHED':
      return 'Memory consolidation paused for this cycle and will resume on the next scheduled run.';
    case 'SAFETY_CAP_REACHED':
      return 'Weekly safety screening limit reached. Please try again after the weekly reset.';
    case 'AI_PLAN_EXPIRED':
      return 'Your 13-week Briand AI plan has ended. Redeem a new invite in Settings to continue.';
    case 'VM_SEAT_REQUIRED':
      return 'An active Briand workspace plan is required to continue.';
    case 'ACCOUNT_SUSPENDED':
      return 'This Briand account is currently suspended.';
    case 'DAILY_SPEND_LIMIT':
      return 'Daily usage safety limit reached. Please try again tomorrow.';
    case 'SESSION_SPEND_LIMIT':
      return 'Session usage safety limit reached. Start a new workspace session to continue.';
    case 'METERING_UNAVAILABLE':
      return 'Usage metering is temporarily unavailable. Please try again shortly.';
  }
}
