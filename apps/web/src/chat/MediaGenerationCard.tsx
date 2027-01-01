import { useState } from 'react';
import { Film, Image as ImageIcon, LoaderCircle, Square, Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { MessageMediaOrder } from '@briand/shared/external-media';
import type { Message } from '../api';
import { stopWaitingMediaOrder, type ActiveMediaOrderView, type StopWaitingMediaResult } from '../background-client';
import { errorText } from '../shared/ui';
import { describeMediaGenerationStage, mediaModelDisplayName } from './media-helpers';
import './chat-workspace.css';

export default function MediaGenerationCard({
  order,
  activeOrder,
  message,
  jobs,
  onChanged,
  onOpenActivity,
}: {
  order: MessageMediaOrder;
  activeOrder?: ActiveMediaOrderView;
  message: Pick<Message, 'id' | 'conversationId'>;
  jobs: readonly BackgroundJob[];
  onChanged(): void;
  onOpenActivity?: (jobId: string) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const [stopResult, setStopResult] = useState<StopWaitingMediaResult | null>(null);
  const [error, setError] = useState('');

  const mediaJob = jobs.find(
    job =>
      job.kind === 'media.generate' &&
      job.progress?.mediaProgress?.purchaseId === order.purchaseId &&
      ['queued', 'running', 'waiting_permission'].includes(job.status),
  );
  const effectiveStatus = mediaJob?.status ?? activeOrder?.jobStatus;
  const effectiveStage = mediaJob?.progress?.mediaProgress?.stage ?? mediaJob?.stage ?? activeOrder?.stage;
  const effectiveJobId = mediaJob?.id ?? activeOrder?.jobId;
  const stageLabel = describeMediaGenerationStage(effectiveStage, effectiveStatus, order.kind);
  const modelLabel = mediaModelDisplayName(order.kind, order.model);
  const needsWalletPermission = effectiveStatus === 'waiting_permission';

  const handleStopWaiting = async () => {
    if (stopping) return;
    setError('');
    setStopping(true);
    try {
      const result = await stopWaitingMediaOrder(order.purchaseId, {
        ...(message.conversationId ? { conversationId: message.conversationId } : {}),
        assistantMessageRecordId: message.id,
      });
      setStopResult(result);
      onChanged();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setStopping(false);
    }
  };

  return (
    <article
      className="media-generation-card"
      data-purchase-id={order.purchaseId}
      aria-label={order.kind === 'video' ? 'Video generation in progress' : 'Image generation in progress'}
    >
      <div className="media-generation-row">
        <span className="media-generation-icon" aria-hidden="true">
          {needsWalletPermission ? (
            <Wallet size={16} />
          ) : stopping ? (
            <LoaderCircle size={16} className="spin" />
          ) : order.kind === 'video' ? (
            <Film size={16} />
          ) : (
            <ImageIcon size={16} />
          )}
        </span>
        <div className="media-generation-info">
          <div className="media-generation-title">
            {!needsWalletPermission && !stopResult && <LoaderCircle size={13} className="spin" aria-hidden="true" />}
            <strong>{stopResult ? stopResult.message : stopping ? 'Stopping…' : stageLabel}</strong>
          </div>
          <small className="media-generation-meta">
            {modelLabel} · {order.filename}
          </small>
        </div>
        <div className="media-generation-actions">
          {needsWalletPermission && effectiveJobId && onOpenActivity && (
            <button type="button" className="button primary small" onClick={() => onOpenActivity(effectiveJobId)}>
              <Wallet size={13} /> Grant access
            </button>
          )}
          {!stopResult && (
            <button
              type="button"
              className="button secondary small"
              disabled={stopping}
              onClick={() => void handleStopWaiting()}
            >
              {stopping ? <LoaderCircle size={13} className="spin" /> : <Square size={11} />}
              Stop waiting
            </button>
          )}
        </div>
      </div>
      {!stopResult && (
        <p className="media-generation-hint">
          {stopping
            ? 'Stopping in chat. If the request was already sent to the provider, it may still count against your weekly allowance.'
            : 'You can keep chatting while this finishes. Stop waiting cancels locally if unsent; if already sent, it may still count against your weekly allowance.'}
        </p>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}
