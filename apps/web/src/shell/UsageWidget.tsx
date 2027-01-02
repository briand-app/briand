import { useState } from 'react';
import { ChevronUp, Gauge } from 'lucide-react';
import type { AccountOverviewResponse } from '../api';
import { formatResetCountdown, formatStorageUsage, type DwnStorageEstimate } from './useAccountUsage';
import { bucketStatusLabel, bucketTone, UsagePopover } from './UsagePopover';

export function UsageWidget({
  overview,
  storage,
  compact,
  onOpenSettings,
}: {
  overview: AccountOverviewResponse | null;
  storage: DwnStorageEstimate;
  compact?: boolean;
  onOpenSettings(): void;
}) {
  const [open, setOpen] = useState(false);
  if (!overview) return null;

  const { plan, usage } = overview;
  const resetCountdown = plan.active ? formatResetCountdown(plan.weekResetsAt) : null;
  const aiTone = !plan.active || overview.suspended ? 'is-full' : bucketTone(usage.privateAi);
  const aiStatus = overview.suspended
    ? 'Account paused'
    : !plan.active
      ? 'AI plan ended'
      : bucketStatusLabel(usage.privateAi);
  const bars = [
    { key: 'privateAi', label: 'Private AI', bucket: usage.privateAi },
    { key: 'imageGen', label: 'Images', bucket: usage.imageGen },
    { key: 'videoGen', label: 'Videos', bucket: usage.videoGen },
  ];

  return (
    <div className={`sidebar-usage-wrap${compact ? ' is-compact' : ''}`} data-testid="sidebar-usage-widget">
      <button
        type="button"
        className={`sidebar-usage-card ${aiTone}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Usage and plan details"
        onClick={() => setOpen(v => !v)}
      >
        <div className="sidebar-usage-head">
          <span className="sidebar-usage-title">
            <Gauge size={14} aria-hidden="true" />
            <span>
              {overview.suspended
                ? 'Account paused'
                : plan.active
                  ? `Week ${plan.weekNumber} of ${plan.totalWeeks}`
                  : 'AI plan ended'}
            </span>
          </span>
          {aiStatus ? (
            <span className={`usage-status-tag ${aiTone}`}>{aiStatus}</span>
          ) : (
            <ChevronUp size={14} className={open ? 'is-open' : ''} aria-hidden="true" />
          )}
        </div>

        <div className="sidebar-usage-bars">
          {bars.map(({ key, label, bucket }) => {
            const pct = Math.max(0, Math.min(100, Math.round(bucket.percent)));
            const tone = bucketTone(bucket);
            return (
              <div className="sidebar-usage-bar" key={key}>
                <div className="sidebar-usage-bar-row">
                  <span>{label}</span>
                  <strong>{Math.round(bucket.percent)}%</strong>
                </div>
                <div className={`overview-progress ${tone}`} aria-hidden="true">
                  <span style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>

        <div className="sidebar-usage-foot">
          <span>{resetCountdown ?? (plan.active ? 'Weekly reset active' : 'Renew in Settings')}</span>
          <span>Storage: {formatStorageUsage(storage)}</span>
        </div>

        <span className="sidebar-usage-compact-label" aria-hidden="true">
          <Gauge size={16} />
          <small>{!plan.active ? 'End' : `${Math.round(usage.privateAi.percent)}%`}</small>
        </span>
      </button>

      {open && (
        <UsagePopover
          overview={overview}
          storage={storage}
          onClose={() => setOpen(false)}
          onOpenSettings={onOpenSettings}
        />
      )}
    </div>
  );
}
