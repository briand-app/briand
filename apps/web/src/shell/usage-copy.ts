import type { AccountPlanOverview, UsageBucketKey, UsageBucketSnapshot } from '@briand/shared/account-overview';

export const CLOUD_STORAGE_LIMIT_BYTES = 1024 * 1024 * 1024; // 1 GiB (displayed as 1 GB)

export interface ClientStorageEstimate {
  usedBytes: number;
  limitBytes: number;
  recordCount: number;
  truncated: boolean;
  unavailable?: boolean;
}

export const EMPTY_STORAGE_ESTIMATE: ClientStorageEstimate = {
  usedBytes: 0,
  limitBytes: CLOUD_STORAGE_LIMIT_BYTES,
  recordCount: 0,
  truncated: false,
  unavailable: false,
};

export const UNAVAILABLE_STORAGE_ESTIMATE: ClientStorageEstimate = {
  usedBytes: 0,
  limitBytes: CLOUD_STORAGE_LIMIT_BYTES,
  recordCount: 0,
  truncated: false,
  unavailable: true,
};

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatShortWeekdayDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

/** Calm relative reset copy: "Resets in 3d 4h", "Resets in 5h", "Resets in 42m", or "Resets soon". */
export function formatResetCountdown(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 60_000) return 'Resets in <1m';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `Resets in ${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `Resets in ${totalHours}h ${remMinutes}m` : `Resets in ${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `Resets in ${days}d ${remHours}h` : `Resets in ${days}d`;
}

/** Formats lightweight client-side DWN storage estimate as "~X MB / 1 GB". */
export function formatStorageEstimate(usedBytes: number, limitBytes: number = CLOUD_STORAGE_LIMIT_BYTES): string {
  const safeUsed = Number.isFinite(usedBytes) && usedBytes > 0 ? usedBytes : 0;
  const limitGb = Math.max(1, Math.round(limitBytes / (1024 * 1024 * 1024)));
  const usedMb = Math.round(safeUsed / (1024 * 1024));
  if (safeUsed > 0 && usedMb === 0) {
    return `~<1 MB / ${limitGb} GB`;
  }
  return `~${usedMb} MB / ${limitGb} GB`;
}

export function formatStorageEstimateLabel(
  estimate: Pick<ClientStorageEstimate, 'usedBytes' | 'limitBytes' | 'unavailable'>,
): string {
  if (estimate.unavailable) return 'Unavailable';
  return formatStorageEstimate(estimate.usedBytes, estimate.limitBytes);
}

export function storagePercentUsed(usedBytes: number, limitBytes: number = CLOUD_STORAGE_LIMIT_BYTES): number {
  if (!Number.isFinite(usedBytes) || usedBytes <= 0 || !Number.isFinite(limitBytes) || limitBytes <= 0) return 0;
  return Math.min(100, Math.round((usedBytes / limitBytes) * 100));
}

export function bucketDisplayLabel(key: UsageBucketKey): string {
  switch (key) {
    case 'private_ai':
      return 'Private AI';
    case 'image_gen':
      return 'Images';
    case 'video_gen':
      return 'Videos';
  }
}

export type MeterTone = 'normal' | 'warn' | 'full';

/** Amber at >= 75% (or near_limit / pending_hold); full tone at 100% / weekly_limit / buffer_exhausted / plan_expired. */
export function bucketMeterTone(bucket: UsageBucketSnapshot): MeterTone {
  if (
    bucket.admissionState === 'weekly_limit' ||
    bucket.admissionState === 'buffer_exhausted' ||
    bucket.admissionState === 'plan_expired' ||
    bucket.percentUsed >= 100
  ) {
    return 'full';
  }
  if (bucket.admissionState === 'near_limit' || bucket.admissionState === 'pending_hold' || bucket.percentUsed >= 75) {
    return 'warn';
  }
  return 'normal';
}

export function isBucketPaused(bucket: UsageBucketSnapshot | null | undefined): boolean {
  if (!bucket) return false;
  return (
    bucket.admissionState === 'weekly_limit' ||
    bucket.admissionState === 'buffer_exhausted' ||
    bucket.admissionState === 'pending_hold' ||
    bucket.admissionState === 'plan_expired'
  );
}

export function hasPendingHold(plan: Pick<AccountPlanOverview, 'buckets'> | null | undefined): boolean {
  const buckets = plan?.buckets;
  if (!buckets) return false;
  return (
    buckets.privateAi.admissionState === 'pending_hold' ||
    buckets.imageGen.admissionState === 'pending_hold' ||
    buckets.videoGen.admissionState === 'pending_hold'
  );
}

export function formatBucketSubtitle(
  bucket: UsageBucketSnapshot,
  plan: Pick<AccountPlanOverview, 'aiActive' | 'aiExpiresAt' | 'currentWeek' | 'totalWeeks'>,
  nowMs = Date.now(),
): string {
  if (!plan.aiActive || bucket.admissionState === 'plan_expired') {
    const ended = formatShortDate(plan.aiExpiresAt);
    return ended ? `AI plan ended ${ended}` : 'AI plan ended';
  }
  if (bucket.admissionState === 'pending_hold') {
    return 'Waiting on active work to settle';
  }
  if (bucket.admissionState === 'weekly_limit' || bucket.admissionState === 'buffer_exhausted') {
    if (bucket.isFinalWeek) {
      const ends = formatShortDate(plan.aiExpiresAt ?? bucket.resetsAt);
      return ends
        ? `Final week (${plan.currentWeek}/${plan.totalWeeks}) · Plan ends ${ends}`
        : `Final week (${plan.currentWeek}/${plan.totalWeeks})`;
    }
    const countdown = formatResetCountdown(bucket.resetsAt, nowMs);
    return countdown ? `Weekly limit reached · ${countdown}` : 'Weekly limit reached';
  }
  if (bucket.isFinalWeek) {
    const ends = formatShortDate(plan.aiExpiresAt ?? bucket.resetsAt);
    return ends
      ? `Final week (${plan.currentWeek}/${plan.totalWeeks}) · Ends ${ends}`
      : `Final week (${plan.currentWeek}/${plan.totalWeeks})`;
  }
  return formatResetCountdown(bucket.resetsAt, nowMs);
}

export function formatPlanCycleBadge(
  plan: Pick<AccountPlanOverview, 'aiActive' | 'currentWeek' | 'totalWeeks' | 'isFinalWeek'>,
): string {
  if (!plan.aiActive) return 'AI plan ended';
  if (plan.isFinalWeek) return `Final week (${plan.currentWeek}/${plan.totalWeeks})`;
  return `Week ${plan.currentWeek} of ${plan.totalWeeks}`;
}
