import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, HardDrive, LoaderCircle, RefreshCw, Settings, X } from 'lucide-react';
import type { UsageBucketKey, UsageBucketSnapshot } from '@briand/shared/account-overview';
import type { AccountUsageController } from './useAccountUsage';
import {
  bucketDisplayLabel,
  bucketMeterTone,
  formatBucketSubtitle,
  formatPlanCycleBadge,
  formatResetCountdown,
  formatShortDate,
  formatStorageEstimateLabel,
  storagePercentUsed,
} from './usage-copy';

function UsageBucketRow({
  bucketKey,
  bucket,
  plan,
}: {
  bucketKey: UsageBucketKey;
  bucket: UsageBucketSnapshot;
  plan: NonNullable<AccountUsageController['plan']>;
}) {
  const tone = bucketMeterTone(bucket);
  const clamped = Math.max(0, Math.min(100, Math.round(bucket.percentUsed)));
  return (
    <div className="usage-meter-row" data-testid={`usage-bucket-${bucketKey}`}>
      <div className="usage-meter-head">
        <span className="usage-meter-label">{bucketDisplayLabel(bucketKey)}</span>
        <span className={`usage-meter-pct is-${tone}`}>{clamped}%</span>
      </div>
      <div
        className={`usage-meter-bar is-${tone}`}
        role="progressbar"
        aria-label={`${bucketDisplayLabel(bucketKey)} weekly usage`}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span style={{ width: `${clamped}%` }} />
      </div>
      <small className="usage-meter-sub">{formatBucketSubtitle(bucket, plan)}</small>
    </div>
  );
}

export function UsagePopover({
  usage,
  compact,
  anchorRef,
  onClose,
  onOpenSettings,
}: {
  usage: AccountUsageController;
  compact: boolean;
  anchorRef?: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onOpenSettings(): void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ left: number; bottom: number } | null>(null);

  useLayoutEffect(() => {
    const updatePosition = () => {
      const anchor = anchorRef?.current;
      if (!anchor || typeof window === 'undefined') return;
      const rect = anchor.getBoundingClientRect();
      const popoverWidth = 296;
      const margin = 10;
      if (compact) {
        const left = Math.min(window.innerWidth - popoverWidth - margin, rect.right + margin);
        const bottom = Math.max(margin, window.innerHeight - rect.bottom);
        setCoords({ left: Math.max(margin, left), bottom });
      } else {
        const left = Math.min(window.innerWidth - popoverWidth - margin, Math.max(margin, rect.left));
        const bottom = Math.max(margin, window.innerHeight - rect.top + 8);
        setCoords({ left, bottom });
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [anchorRef, compact]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    const onMouseDown = (event: MouseEvent) => {
      const el = popoverRef.current;
      if (!el) return;
      const target = event.target as Node | null;
      if (target && !el.contains(target) && !(target instanceof Element && target.closest('.usage-widget-wrap'))) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [onClose]);

  const { overview, plan, loading, error, storageEstimate, walletStorageHref } = usage;
  const privateAi = plan?.buckets.privateAi;
  const hasPendingHold = Boolean(
    plan &&
      (plan.buckets.privateAi.admissionState === 'pending_hold' ||
        plan.buckets.imageGen.admissionState === 'pending_hold' ||
        plan.buckets.videoGen.admissionState === 'pending_hold'),
  );
  const storagePct = storagePercentUsed(storageEstimate.usedBytes, storageEstimate.limitBytes);
  const storageTone = storagePct >= 95 ? 'full' : storagePct >= 75 ? 'warn' : 'normal';

  const content = (
    <div
      ref={popoverRef}
      className={`usage-popover${compact ? ' is-compact' : ''}`}
      style={coords ? { left: `${coords.left}px`, bottom: `${coords.bottom}px` } : undefined}
      role="dialog"
      aria-label="Weekly usage and storage"
      data-testid="usage-popover"
    >
      <div className="usage-popover-head">
        <div>
          <strong>{plan?.label || 'Plan & Usage'}</strong>
          {plan && <small>{formatPlanCycleBadge(plan)}</small>}
        </div>
        <div className="usage-popover-head-actions">
          <button
            type="button"
            className="icon-button subtle"
            aria-label="Refresh usage"
            title="Refresh usage"
            disabled={loading}
            onClick={() => void usage.retry()}
          >
            <RefreshCw size={14} className={loading ? 'spin' : undefined} />
          </button>
          <button type="button" className="icon-button subtle" aria-label="Close usage" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
      </div>

      {error && (
        <div className="usage-popover-notice is-error" role="alert">
          <span>{error}</span>
          <button type="button" className="text-button" onClick={() => void usage.retry()}>
            Retry
          </button>
        </div>
      )}

      {loading && !overview && !error && (
        <p className="usage-popover-loading" role="status">
          <LoaderCircle size={13} className="spin" /> Loading usage…
        </p>
      )}

      {overview?.suspended && (
        <div className="usage-popover-notice is-warn" role="status">
          This account is currently paused. Check Settings for your Support ID.
        </div>
      )}

      {plan && (
        <>
          {!plan.aiActive ? (
            <div className="usage-popover-notice is-warn" role="status" data-testid="usage-popover-expired">
              Your {plan.totalWeeks}-week Private AI plan has ended. Chats, Library, Files, and built Apps remain
              usable.
            </div>
          ) : hasPendingHold ? (
            <div className="usage-popover-notice is-warn" role="status" data-testid="usage-popover-pending-hold">
              <span>
                Work in progress is temporarily holding remaining allowance. It updates once active tasks finish.
              </span>
              <button type="button" className="text-button" onClick={() => void usage.retry()}>
                Refresh
              </button>
            </div>
          ) : privateAi &&
            (privateAi.admissionState === 'weekly_limit' || privateAi.admissionState === 'buffer_exhausted') ? (
            <div className="usage-popover-notice is-warn" role="status" data-testid="usage-popover-weekly-limit">
              {privateAi.isFinalWeek
                ? `Final week (${plan.currentWeek}/${plan.totalWeeks}) Private AI allowance is full. Plan ends ${formatShortDate(plan.aiExpiresAt ?? privateAi.resetsAt)}.`
                : `This week’s Private AI allowance is full. ${formatResetCountdown(privateAi.resetsAt)}.`}
            </div>
          ) : null}

          <div className="usage-meter-list">
            <UsageBucketRow bucketKey="private_ai" bucket={plan.buckets.privateAi} plan={plan} />
            <UsageBucketRow bucketKey="image_gen" bucket={plan.buckets.imageGen} plan={plan} />
            <UsageBucketRow bucketKey="video_gen" bucket={plan.buckets.videoGen} plan={plan} />
          </div>
        </>
      )}

      {!plan && overview && !loading && (
        <p className="usage-popover-empty">
          Redeem an invite code in Settings → Plan &amp; Usage to activate AI allowances.
        </p>
      )}

      <div className="usage-storage-block" data-testid="usage-popover-storage">
        <div className="usage-meter-head">
          <span className="usage-meter-label">
            <HardDrive size={13} aria-hidden="true" /> Cloud Storage
          </span>
          <span className="usage-storage-value">{formatStorageEstimateLabel(storageEstimate)}</span>
        </div>
        {storageEstimate.unavailable ? (
          <small className="usage-meter-sub">Local vault estimate unavailable right now.</small>
        ) : (
          <div
            className={`usage-meter-bar is-${storageTone}`}
            role="progressbar"
            aria-label="Cloud Storage estimate"
            aria-valuenow={storagePct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${storagePct}%` }} />
          </div>
        )}
        <a className="text-button usage-wallet-link" href={walletStorageHref} target="_blank" rel="noopener noreferrer">
          Manage in Enbox Wallet <ExternalLink size={12} />
        </a>
      </div>

      <div className="usage-popover-footer">
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
        >
          <Settings size={13} /> Plan &amp; Usage
        </button>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
