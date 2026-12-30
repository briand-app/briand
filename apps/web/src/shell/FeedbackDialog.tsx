import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, MessageSquare, ThumbsDown, ThumbsUp } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { FeedbackFailureContext, FeedbackRating } from '@briand/shared/traces';
import type { Conversation, Message } from '../api';
import { formatBytes } from '../format';
import { downloadBlob } from '../shared/browser-utils';
import { buildConversationBundle, fetchConversationBundleData, type ConversationBundleSources } from '../trace-bundle';
import { Modal, errorText } from '../shared/ui';

const EMPTY_MESSAGES: Message[] = [];

export interface FeedbackDialogProps {
  owner: string;
  conversation?: Conversation;
  messages?: Message[];
  jobs: BackgroundJob[];
  briandVersion?: string;
  initialRating?: FeedbackRating;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  onClose: () => void;
}

export default function FeedbackDialog({
  owner,
  conversation,
  messages = EMPTY_MESSAGES,
  jobs,
  briandVersion,
  initialRating = 'note',
  targetMessageId,
  targetTraceId,
  failure,
  onClose,
}: FeedbackDialogProps) {
  const [rating, setRating] = useState<FeedbackRating>(initialRating);
  const [note, setNote] = useState('');
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [sources, setSources] = useState<ConversationBundleSources | null>(null);
  const [loadingBundle, setLoadingBundle] = useState(true);
  const [error, setError] = useState('');
  const [exported, setExported] = useState(false);
  const [feedbackMeta] = useState(() => ({
    feedbackId: `fb-${crypto.randomUUID()}`,
    submittedAt: new Date().toISOString(),
  }));

  const conversationKey = conversation?.id || (failure?.jobId ? `job:${failure.jobId}` : 'global');
  const fetchSnapshotRef = useRef({ conversation, messages, jobs, failure });
  fetchSnapshotRef.current = { conversation, messages, jobs, failure };

  useEffect(() => {
    let cancelled = false;
    setLoadingBundle(true);
    const snap = fetchSnapshotRef.current;
    void fetchConversationBundleData({
      owner,
      conversation: snap.conversation,
      messages: snap.messages,
      jobs: snap.jobs,
      targetTraceId,
      failure: snap.failure,
    })
      .then(result => {
        if (!cancelled) {
          setSources(result);
          setLoadingBundle(false);
        }
      })
      .catch(err => {
        if (!cancelled) {
          setError(errorText(err));
          setLoadingBundle(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [owner, conversation?.id, targetTraceId, failure?.jobId]);

  const assembled = useMemo(() => {
    if (!sources) return null;
    return buildConversationBundle(sources, {
      briandVersion,
      rating,
      note,
      targetMessageId,
      targetTraceId,
      failure,
      includeDiagnostics: attachDiagnostics,
      feedbackId: feedbackMeta.feedbackId,
      submittedAt: feedbackMeta.submittedAt,
    });
  }, [sources, briandVersion, rating, note, targetMessageId, targetTraceId, failure, attachDiagnostics, feedbackMeta]);

  const downloadJson = () => {
    if (!assembled) return;
    const slug = conversationKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bundle';
    downloadBlob(new Blob([assembled.json], { type: 'application/json' }), `briand-diagnostics-${slug}.json`);
    setExported(true);
  };

  const summary = assembled?.bundle.summary;

  return (
    <Modal
      wide
      title={failure ? 'Export issue diagnostics' : 'Export diagnostics JSON'}
      description={
        failure
          ? 'Download failure details and diagnostics as a local JSON file. Nothing is uploaded to Briand.'
          : 'Download this conversation and its diagnostics as a local JSON file. Nothing is uploaded to Briand.'
      }
      onClose={onClose}
    >
      <div className="feedback-dialog">
        {failure && (
          <div className="feedback-failure-summary" role="status">
            <div className="feedback-failure-head">
              <strong>Failure details</strong>
              {failure.errorCode && <code>{failure.errorCode}</code>}
            </div>
            <p>{failure.errorMessage}</p>
            {(failure.jobKind || failure.jobStatus || failure.attempts !== undefined) && (
              <small>
                {[
                  failure.jobKind && `Operation: ${failure.jobKind}`,
                  failure.jobStatus &&
                    `Status: ${failure.jobStatus}${failure.jobStage ? ` (${failure.jobStage})` : ''}`,
                  failure.attempts !== undefined &&
                    `Attempt ${failure.attempts}${failure.maxAttempts !== undefined ? ` of ${failure.maxAttempts}` : ''}`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            )}
          </div>
        )}
        <div className="feedback-rating-group" role="group" aria-label="Feedback rating">
          <button
            type="button"
            className={`feedback-rating-btn ${rating === 'up' ? 'is-active' : ''}`}
            aria-pressed={rating === 'up'}
            onClick={() => setRating('up')}
          >
            <ThumbsUp size={15} /> Helpful
          </button>
          <button
            type="button"
            className={`feedback-rating-btn ${rating === 'down' ? 'is-active' : ''}`}
            aria-pressed={rating === 'down'}
            onClick={() => setRating('down')}
          >
            <ThumbsDown size={15} /> Something went wrong
          </button>
          <button
            type="button"
            className={`feedback-rating-btn ${rating === 'note' ? 'is-active' : ''}`}
            aria-pressed={rating === 'note'}
            onClick={() => setRating('note')}
          >
            <MessageSquare size={15} /> General note
          </button>
        </div>

        <label className="feedback-label" htmlFor="feedback-note-input">
          Optional note to include in export
        </label>
        <textarea
          id="feedback-note-input"
          className="feedback-note"
          rows={3}
          maxLength={4000}
          placeholder="Describe what you tried and what happened…"
          value={note}
          onChange={e => setNote(e.target.value)}
        />

        <div className="feedback-sections">
          <label className="feedback-check">
            <input type="checkbox" checked={attachDiagnostics} onChange={e => setAttachDiagnostics(e.target.checked)} />
            <span>Attach diagnostics</span>
            <small>
              {loadingBundle
                ? 'Measuring…'
                : attachDiagnostics && summary && assembled
                  ? `${formatBytes(assembled.bytes)} · ${summary.messageCount} messages · ${summary.traceCount} traces`
                  : 'Note only'}
            </small>
          </label>
        </div>

        <p className="feedback-privacy">
          Diagnostics stay strictly on this device and are never uploaded automatically. Attached files are excluded
          from exported JSON bundles.
        </p>

        {exported && (
          <p className="inline-notice" role="status">
            Diagnostics JSON downloaded to your device.
          </p>
        )}

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button type="button" className="button ghost" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="button primary"
            disabled={!assembled || loadingBundle}
            onClick={downloadJson}
          >
            <Download size={15} /> Export diagnostics JSON
          </button>
        </div>
      </div>
    </Modal>
  );
}
