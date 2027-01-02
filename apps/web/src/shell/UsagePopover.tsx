import { useEffect, useRef } from 'react';
import { ExternalLink, HardDrive, Sparkles, X } from 'lucide-react';
import type { AccountOverviewResponse, UsageBucketView } from '../api';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { formatResetCountdown, formatStorageUsage, type DwnStorageEstimate } from './useAccountUsage';

export function bucketTone(bucket: UsageBucketView): 'is-full' | 'is-warn' | '' {
  if (bucket.inBuffer) return 'is-warn';
  if (bucket.exhausted || bucket.percent >= 100) return 'is-full';
  if (bucket.percent >= 90) return 'is-warn';
  return '';
}

export function bucketStatusLabel(bucket: UsageBucketView): string | null {
  if (bucket.inBuffer) return 'Completion buffer';
  if (bucket.exhausted) return 'Limit reached';
  if (bucket.percent >= 90) return 'Near limit';
  return null;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
    : '—';
}

export function UsagePopover({
  overview,
  storage,
  onClose,
  onOpenSettings,
}: {
  overview: AccountOverviewResponse;
  storage: DwnStorageEstimate;
  onClose(): void;
  onOpenSettings(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (ref.current && target && !ref.current.contains(target)) onClose();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [onClose]);

  const { plan, usage } = overview;
  const resetCountdown = plan.active ? formatResetCountdown(plan.weekResetsAt) : null;
  const rows: Array<{ label: string; bucket: UsageBucketView; hint?: string }> = [
    {
      label: 'Private AI',
      bucket: usage.privateAi,
      hint: usage.privateAi.percent >= 90 && !usage.privateAi.exhausted ? 'Scheduled routines pause at 90%' : undefined,
    },
    { label: 'Images', bucket: usage.imageGen },
    { label: 'Videos', bucket: usage.videoGen },
  ];

  return (
    <div
      ref={ref}
      className="usage-popover"
      role="dialog"
      aria-label="Weekly usage details"
      data-testid="usage-popover"
    >
      <div className="usage-popover-head">
        <div>
          <strong>
            <Sparkles size={14} aria-hidden="true" />{' '}
            {overview.suspended
              ? 'Account paused'
              : plan.active
                ? `Week ${plan.weekNumber} of ${plan.totalWeeks}`
                : 'AI plan ended'}
          </strong>
          {resetCountdown && <small>{resetCountdown}</small>}
        </div>
        <button type="button" className="icon-button subtle" aria-label="Close usage details" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      {!plan.active && !overview.suspended && (
        <p className="usage-popover-alert">
          Your 13-week Briand AI plan has ended.
          {plan.vmSeatActive ? ' Your chats, Library, and Files remain accessible.' : ''}
        </p>
      )}

      <div className="usage-popover-bars">
        {rows.map(({ label, bucket, hint }) => {
          const pct = Math.max(0, Math.min(100, Math.round(bucket.percent)));
          const tone = bucketTone(bucket);
          const status = bucketStatusLabel(bucket);
          return (
            <div className="usage-bar-row" key={label}>
              <div className="usage-bar-meta">
                <span>{label}</span>
                <span>
                  {status && <em className={`usage-status-tag ${tone}`}>{status}</em>}
                  <strong>{Math.round(bucket.percent)}%</strong>
                </span>
              </div>
              <div className={`overview-progress ${tone}`} aria-hidden="true">
                <span style={{ width: `${pct}%` }} />
              </div>
              {hint && <small className="usage-bar-hint">{hint}</small>}
            </div>
          );
        })}
      </div>

      <div className="usage-popover-storage">
        <span>
          <HardDrive size={13} aria-hidden="true" /> Enbox Node Storage
        </span>
        <strong>{formatStorageUsage(storage)}</strong>
      </div>

      <dl className="usage-popover-dates">
        <div>
          <dt>AI plan ends</dt>
          <dd>{formatDate(plan.aiExpiresAt)}</dd>
        </div>
        <div>
          <dt>Workspace ends</dt>
          <dd>{formatDate(plan.vmSeatExpiresAt)}</dd>
        </div>
      </dl>

      <div className="usage-popover-actions">
        <button
          type="button"
          className="button primary small"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
        >
          Manage plan &amp; usage
        </button>
        <a
          className="button secondary small"
          href={`${DEFAULT_WALLET_URL}/storage`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Wallet storage <ExternalLink size={12} />
        </a>
      </div>
    </div>
  );
}
