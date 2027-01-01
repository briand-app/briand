export type UsageBucketKey = 'private_ai' | 'image_gen' | 'video_gen';

export type UsageBucketAdmissionState =
  'available' | 'near_limit' | 'pending_hold' | 'weekly_limit' | 'buffer_exhausted' | 'plan_expired';

export interface UsageBucketSnapshot {
  /** Settled integer percentage 0..100 (never internal USD). */
  percentUsed: number;
  admissionState: UsageBucketAdmissionState;
  hasPendingHold: boolean;
  /** ISO-8601 UTC timestamp when the current rolling week resets. */
  resetsAt: string;
  /** True during the final week (e.g. week 13 of 13) of the current AI plan. */
  isFinalWeek: boolean;
}

export interface MediaImpactPct {
  estPct: number;
  maxPct: number;
}

export interface AccountPlanOverview {
  label: string;
  aiActive: boolean;
  aiExpiresAt: string | null;
  weeksRemaining: number;
  totalWeeks: number;
  currentWeek: number;
  cycleResetsAt: string | null;
  isFinalWeek: boolean;
  buckets: {
    privateAi: UsageBucketSnapshot;
    imageGen: UsageBucketSnapshot;
    videoGen: UsageBucketSnapshot;
  };
  /** Precomputed percentage impacts keyed by `mediaQuoteImpactKey(...)` (`maxPct` via `Math.ceil`). */
  mediaImpactPct: Record<string, MediaImpactPct>;
}

export interface AccountWorkspaceSummary {
  provisioned: boolean;
  status: 'running' | 'suspended' | 'not_provisioned';
  region: string | null;
  activeComputeSeconds: number;
  updatedAt: string | null;
}

export interface AccountOverviewResponse {
  accountId: string;
  mintUrl: string;
  walletUrl: string;
  suspended: boolean;
  vmSeatActive: boolean;
  vmSeatExpiresAt: string | null;
  plan: AccountPlanOverview | null;
  workspace: AccountWorkspaceSummary;
}

export interface AccountEntitlementRedemptionResult {
  addedWeeks: number;
  totalWeeks: number;
  aiExpiresAt: string | null;
  vmSeatExpiresAt: string | null;
  idempotent?: boolean;
}

export interface AccountEntitlementRedeemResponse {
  redeemed: AccountEntitlementRedemptionResult;
  overview: AccountOverviewResponse;
}
