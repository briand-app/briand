import { useSyncExternalStore } from 'react';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { isConfidentialMode } from './config';
import { confidentialTransport } from './transport';
import './confidential.css';

export interface PausedCheckpointBannerContent {
  message: string;
  retryLabel?: string;
}

function statusOf(item: Record<string, unknown>): string {
  if (typeof item.state === 'string') return item.state;
  if (typeof item.status === 'string') return item.status;
  if (typeof item.outcome === 'string') return item.outcome;
  return '';
}

export function describePausedCheckpoints(items: readonly Record<string, unknown>[]): PausedCheckpointBannerContent {
  const count = items.length;
  const statuses = items.map(statusOf);
  const unique = new Set(statuses);
  const only = unique.size === 1 ? statuses[0] : undefined;

  if (count === 1 || only !== undefined) {
    if (only === 'paused_permission') {
      return {
        message:
          count === 1
            ? 'A previous private save paused because wallet permission is needed.'
            : `${count} previous private saves paused because wallet permission is needed.`,
        retryLabel: 'Authorize & retry',
      };
    }
    if (only === 'paused_unreachable') {
      return {
        message:
          count === 1
            ? 'A previous private save paused while your Enbox storage was unreachable.'
            : `${count} previous private saves paused while your Enbox storage was unreachable.`,
        retryLabel: 'Retry',
      };
    }
    if (only === 'paused_conflict') {
      return {
        message:
          count === 1
            ? 'A previous private save paused because that record changed on another device.'
            : `${count} previous private saves paused because those records changed on another device.`,
      };
    }
    if (only === 'safe_to_retry') {
      return {
        message:
          count === 1
            ? 'A previous private save was interrupted before reaching your Enbox storage. Your data is intact — review and resubmit if needed.'
            : `${count} previous private saves were interrupted before reaching your Enbox storage. Your data is intact — review and resubmit if needed.`,
        retryLabel: 'Re-check',
      };
    }
    if (only === 'checkpoint_fetch_unavailable') {
      return {
        message: "Couldn't check for interrupted private saves from your last session.",
        retryLabel: 'Retry',
      };
    }
    if (only === 'paused_key_mismatch') {
      return {
        message:
          count === 1
            ? "A previous private save couldn't be opened with your current workspace key."
            : `${count} previous private saves couldn't be opened with your current workspace key.`,
      };
    }
  }

  const hasPermission = statuses.includes('paused_permission');
  const hasUnreachable = statuses.includes('paused_unreachable') || statuses.includes('checkpoint_fetch_unavailable');
  const hasSafeToRetry = statuses.includes('safe_to_retry');
  return {
    message:
      count === 1
        ? 'A previous private save paused and needs attention.'
        : `${count} previous private saves paused and need attention.`,
    ...(hasPermission
      ? { retryLabel: 'Authorize & retry' }
      : hasUnreachable
        ? { retryLabel: 'Retry' }
        : hasSafeToRetry
          ? { retryLabel: 'Re-check' }
          : {}),
  };
}

const subscribe = (listener: () => void) => confidentialTransport.subscribePausedCheckpoints(listener);
let cachedSnapshot: readonly Record<string, unknown>[] = [];
const getSnapshot = () => {
  const next = confidentialTransport.getPausedCheckpoints();
  if (next.length !== cachedSnapshot.length || next.some((item, i) => item !== cachedSnapshot[i])) {
    cachedSnapshot = next;
  }
  return cachedSnapshot;
};
const getServerSnapshot = () => confidentialTransport.getPausedCheckpoints();

export function PausedCheckpointsBanner({
  onRetry,
  onDismiss,
}: {
  onRetry?: (items: readonly Record<string, unknown>[]) => void;
  onDismiss?: (items: readonly Record<string, unknown>[]) => void;
}) {
  const items = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  if (!isConfidentialMode() || items.length === 0) return null;

  const { message, retryLabel } = describePausedCheckpoints(items);

  return (
    <div className="paused-checkpoints-banner" role="alert" data-testid="paused-checkpoints-banner">
      <span className="paused-checkpoints-message">
        <AlertTriangle size={15} aria-hidden="true" />
        <span>{message}</span>
      </span>
      <div className="paused-checkpoints-actions">
        {retryLabel && onRetry && (
          <button type="button" className="button secondary small" onClick={() => onRetry(items)}>
            <RefreshCw size={13} aria-hidden="true" /> {retryLabel}
          </button>
        )}
        <button
          type="button"
          className="button ghost small"
          onClick={() => {
            if (onDismiss) {
              onDismiss(items);
            } else {
              confidentialTransport.clearPausedCheckpoints();
            }
          }}
        >
          <X size={13} aria-hidden="true" /> Dismiss
        </button>
      </div>
    </div>
  );
}
