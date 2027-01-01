import { Gauge, LoaderCircle, RefreshCw } from 'lucide-react';
import type { AccountOverviewResponse, UsageBucketKey, UsageBucketSnapshot } from '@briand/shared/account-overview';
import { retrySignInNow } from '../inference-auth';
import { CopyButton } from '../shared/ui';
import { InviteRedeemCard } from '../shell/InviteRedeemCard';
import {
  bucketDisplayLabel,
  bucketMeterTone,
  formatBucketSubtitle,
  formatPlanCycleBadge,
  formatShortDate,
  formatStorageEstimateLabel,
  type ClientStorageEstimate,
} from '../shell/usage-copy';

function BucketCard({
  bucketKey,
  bucket,
  plan,
}: {
  bucketKey: UsageBucketKey;
  bucket: UsageBucketSnapshot;
  plan: NonNullable<AccountOverviewResponse['plan']>;
}) {
  const tone = bucketMeterTone(bucket);
  const clamped = Math.max(0, Math.min(100, Math.round(bucket.percentUsed)));
  return (
    <div className="overview-metric-card" data-testid={`settings-bucket-${bucketKey}`}>
      <div className="overview-metric-head">
        <span className="overview-metric-label">{bucketDisplayLabel(bucketKey)}</span>
        <strong className={`overview-metric-pct is-${tone}`}>{clamped}%</strong>
      </div>
      <div
        className={`overview-progress${tone === 'warn' ? ' is-warn' : tone === 'full' ? ' is-full' : ''}`}
        role="progressbar"
        aria-label={`${bucketDisplayLabel(bucketKey)} weekly usage`}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{ width: `${clamped}%` }} />
      </div>
      <small className="overview-metric-sub">{formatBucketSubtitle(bucket, plan)}</small>
    </div>
  );
}

export function PlanAndUsageSection({
  ownerDid,
  overview,
  loadingOverview,
  overviewError,
  storageEstimate,
  onReloadOverview,
  onRedeemedOverview,
}: {
  ownerDid: string;
  overview: AccountOverviewResponse | null;
  loadingOverview: boolean;
  overviewError: string;
  storageEstimate?: ClientStorageEstimate;
  onReloadOverview(): void;
  onRedeemedOverview(next?: AccountOverviewResponse): void;
}) {
  const plan = overview?.plan ?? null;
  const hasPendingHold = Boolean(
    plan &&
      (plan.buckets.privateAi.admissionState === 'pending_hold' ||
        plan.buckets.imageGen.admissionState === 'pending_hold' ||
        plan.buckets.videoGen.admissionState === 'pending_hold'),
  );
  const anyWeeklyFull = Boolean(
    plan &&
      (plan.buckets.privateAi.admissionState === 'weekly_limit' ||
        plan.buckets.privateAi.admissionState === 'buffer_exhausted'),
  );

  const statusPill = !overview
    ? null
    : overview.suspended
      ? { tone: 'warn', label: 'Paused' }
      : !plan
        ? { tone: 'muted', label: 'No active AI plan' }
        : !plan.aiActive
          ? { tone: 'warn', label: 'AI plan ended' }
          : plan.isFinalWeek
            ? { tone: 'warn', label: formatPlanCycleBadge(plan) }
            : anyWeeklyFull
              ? { tone: 'warn', label: 'Weekly limit reached' }
              : hasPendingHold
                ? { tone: 'warn', label: 'Work in progress' }
                : { tone: 'success', label: 'Active' };

  return (
    <div className="settings-section settings-section-grid" data-testid="plan-and-usage-section">
      <div className="settings-section-label">
        <h2>
          <Gauge size={17} /> Plan &amp; Usage
        </h2>
        <p>Track your weekly allowances or redeem an invite code.</p>
      </div>
      <div className="settings-body">
        {loadingOverview && !overview && !overviewError && (
          <p className="field-hint" role="status" style={{ marginTop: 0, marginBottom: 12 }}>
            <LoaderCircle size={13} className="spin" /> Loading your plan and usage…
          </p>
        )}
        {overviewError && (
          <div className="error-banner" role="alert" style={{ marginBottom: 12 }}>
            <span>{overviewError}</span>
            <div>
              <button
                type="button"
                onClick={() => {
                  retrySignInNow();
                  onReloadOverview();
                }}
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {overview && statusPill && (
          <>
            <div className="overview-head-row">
              <span className={`pill ${statusPill.tone}`}>{statusPill.label}</span>
              {plan && (
                <span className="field-hint" style={{ margin: 0 }}>
                  {plan.label} · {formatPlanCycleBadge(plan)}
                  {plan.aiExpiresAt
                    ? ` · ${plan.aiActive ? 'Ends' : 'Ended'} ${formatShortDate(plan.aiExpiresAt)}`
                    : ''}
                </span>
              )}
              <button
                type="button"
                className="icon-button subtle"
                aria-label="Refresh usage"
                title="Refresh usage"
                disabled={loadingOverview}
                onClick={() => {
                  retrySignInNow();
                  onReloadOverview();
                }}
              >
                <RefreshCw size={13} className={loadingOverview ? 'spin' : undefined} />
              </button>
            </div>

            {plan && !plan.aiActive && (
              <div className="inline-warning" role="status" data-testid="settings-plan-expired-notice">
                <strong>Your {plan.totalWeeks}-week Private AI plan has ended.</strong>
                <p className="field-hint" style={{ margin: 0 }}>
                  Your Chats, Library, Files, and built Apps remain usable
                  {overview.vmSeatExpiresAt ? ` through ${formatShortDate(overview.vmSeatExpiresAt)}` : ''}. Redeem an
                  invite code below to renew Private AI.
                </p>
              </div>
            )}

            {plan && plan.aiActive && hasPendingHold && (
              <div className="inline-notice" role="status" data-testid="settings-pending-hold-notice">
                Work in progress is temporarily holding remaining allowance. Unused allowance frees up automatically
                once active tasks finish.
              </div>
            )}

            {plan && (
              <div className="overview-metrics overview-metrics-three">
                <BucketCard bucketKey="private_ai" bucket={plan.buckets.privateAi} plan={plan} />
                <BucketCard bucketKey="image_gen" bucket={plan.buckets.imageGen} plan={plan} />
                <BucketCard bucketKey="video_gen" bucket={plan.buckets.videoGen} plan={plan} />
              </div>
            )}

            {overview.vmSeatActive && overview.vmSeatExpiresAt && (
              <p className="field-hint" style={{ marginTop: 0, marginBottom: 14 }}>
                Workspace access active through {formatShortDate(overview.vmSeatExpiresAt)}.
              </p>
            )}
          </>
        )}

        {storageEstimate?.unavailable && (
          <p className="field-hint" role="status" data-testid="plan-storage-unavailable" style={{ marginTop: 0 }}>
            Cloud Storage: {formatStorageEstimateLabel(storageEstimate)}
          </p>
        )}

        <InviteRedeemCard
          ownerDid={ownerDid}
          mintUrl={overview?.mintUrl}
          walletUrl={overview?.walletUrl}
          onRedeemed={nextOverview => onRedeemedOverview(nextOverview)}
        />

        {overview?.accountId && (
          <div className="support-id-row" data-testid="support-id-row">
            <div className="support-id-copy">
              <strong>Support ID</strong>
              <small>Share this ID with support — it never reveals your wallet DID or email.</small>
              <code>{overview.accountId}</code>
            </div>
            <CopyButton text={overview.accountId} label="Copy Support ID" />
          </div>
        )}
      </div>
    </div>
  );
}
