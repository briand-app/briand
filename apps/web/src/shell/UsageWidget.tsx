import { useRef, useState } from 'react';
import { ChevronUp, Gauge } from 'lucide-react';
import type { AccountUsageController } from './useAccountUsage';
import { UsagePopover } from './UsagePopover';
import { bucketMeterTone, formatResetCountdown, formatShortDate } from './usage-copy';

const RING_RADIUS = 13;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function UsageWidget({
  usage,
  compact,
  onOpenSettings,
}: {
  usage: AccountUsageController;
  compact: boolean;
  onOpenSettings(): void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { overview, plan, loading, storageEstimate } = usage;
  const storageUnavailable = Boolean(storageEstimate?.unavailable);

  const privateAi = plan?.buckets.privateAi;
  const imageGen = plan?.buckets.imageGen;
  const videoGen = plan?.buckets.videoGen;
  const percent = privateAi ? Math.max(0, Math.min(100, Math.round(privateAi.percentUsed))) : 0;
  const tone = overview?.suspended ? 'full' : privateAi ? bucketMeterTone(privateAi) : 'normal';

  const secondaryText = (() => {
    if (overview?.suspended) return 'Account paused';
    if (!plan) return loading ? 'Loading usage…' : 'View allowances & storage';
    if (!plan.aiActive || privateAi?.admissionState === 'plan_expired') return 'AI plan ended';
    if (privateAi?.admissionState === 'pending_hold') return 'Work in progress · Check details';
    if (privateAi?.admissionState === 'weekly_limit' || privateAi?.admissionState === 'buffer_exhausted') {
      if (privateAi.isFinalWeek) {
        const end = formatShortDate(plan.aiExpiresAt ?? privateAi.resetsAt);
        return end
          ? `Final week (${plan.currentWeek}/${plan.totalWeeks}) · Ends ${end}`
          : `Final week (${plan.currentWeek}/${plan.totalWeeks})`;
      }
      return `Limit reached · ${formatResetCountdown(privateAi.resetsAt)}`;
    }
    if (privateAi?.isFinalWeek) {
      const end = formatShortDate(plan.aiExpiresAt ?? privateAi.resetsAt);
      return end
        ? `Week ${plan.currentWeek}/${plan.totalWeeks} · Ends ${end}`
        : `Final week (${plan.currentWeek}/${plan.totalWeeks})`;
    }
    const reset = formatResetCountdown(privateAi?.resetsAt ?? plan.cycleResetsAt);
    return reset
      ? `Week ${plan.currentWeek}/${plan.totalWeeks} · ${reset}`
      : `Week ${plan.currentWeek}/${plan.totalWeeks}`;
  })();

  const mediaHint = (() => {
    if (!plan || !plan.aiActive) return null;
    const notes: string[] = [];
    if (imageGen && (imageGen.percentUsed >= 75 || imageGen.admissionState !== 'available')) {
      notes.push(imageGen.percentUsed >= 100 ? 'Images full' : `Images ${imageGen.percentUsed}%`);
    }
    if (videoGen && (videoGen.percentUsed >= 75 || videoGen.admissionState !== 'available')) {
      notes.push(videoGen.percentUsed >= 100 ? 'Videos full' : `Videos ${videoGen.percentUsed}%`);
    }
    return notes.length > 0 ? notes.join(' · ') : null;
  })();

  const ringOffset = RING_CIRCUMFERENCE * (1 - percent / 100);
  const compactLabel = plan
    ? !plan.aiActive
      ? 'Usage: AI plan ended'
      : `Usage: Private AI ${percent}%`
    : 'Usage and storage';

  const compactTitle = storageUnavailable
    ? `${compactLabel} — ${secondaryText} · Cloud Storage: Unavailable`
    : `${compactLabel} — ${secondaryText}`;

  return (
    <div className="usage-widget-wrap">
      {open && (
        <UsagePopover
          usage={usage}
          compact={compact}
          anchorRef={triggerRef}
          onClose={() => setOpen(false)}
          onOpenSettings={onOpenSettings}
        />
      )}
      {compact ? (
        <button
          ref={triggerRef}
          type="button"
          className={`usage-widget-compact is-${tone}${open ? ' is-open' : ''}`}
          aria-label={compactLabel}
          title={compactTitle}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="sidebar-usage-widget-compact"
          onClick={() => setOpen(prev => !prev)}
        >
          <svg width="34" height="34" viewBox="0 0 34 34" className="usage-ring" aria-hidden="true">
            <circle cx="17" cy="17" r={RING_RADIUS} className="usage-ring-track" />
            <circle
              cx="17"
              cy="17"
              r={RING_RADIUS}
              className={`usage-ring-fill is-${tone}`}
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={ringOffset}
            />
          </svg>
          <span className="usage-ring-label" aria-hidden="true">
            {plan ? plan.aiActive ? `${percent}` : '!' : <Gauge size={14} />}
          </span>
        </button>
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={`usage-widget is-${tone}${open ? ' is-open' : ''}`}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="sidebar-usage-widget"
          onClick={() => setOpen(prev => !prev)}
        >
          <div className="usage-widget-head">
            <span className="usage-widget-title">
              <Gauge size={14} aria-hidden="true" />
              <span>Private AI</span>
            </span>
            <span className="usage-widget-right">
              {plan && (
                <strong className={`usage-widget-pct is-${tone}`}>{plan.aiActive ? `${percent}%` : 'Ended'}</strong>
              )}
              <ChevronUp size={13} className={`usage-widget-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
            </span>
          </div>
          {plan && (
            <div className={`usage-meter-bar is-${tone}`} aria-hidden="true">
              <span style={{ width: `${plan.aiActive ? percent : 100}%` }} />
            </div>
          )}
          <small className="usage-widget-sub">{secondaryText}</small>
          {mediaHint && <small className="usage-widget-media-hint">{mediaHint}</small>}
          {storageUnavailable && (
            <small className="usage-widget-media-hint" data-testid="usage-widget-storage-unavailable">
              Cloud Storage: Unavailable
            </small>
          )}
        </button>
      )}
    </div>
  );
}
