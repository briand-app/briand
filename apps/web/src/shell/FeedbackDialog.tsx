import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  LoaderCircle,
  MessageSquare,
  Send,
  ShieldAlert,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { sha256Hex } from '@briand/shared/capability-contract';
import type { FeedbackFailureContext, FeedbackRating, FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, Message } from '../api';
import { gatewayApi } from '../approval-service';
import { browserData } from '../enbox';
import { formatBytes } from '../format';
import { downloadBlob } from '../shared/browser-utils';
import { buildConversationBundle, fetchConversationBundleData, type ConversationBundleSources } from '../trace-bundle';
import { Modal, errorText } from '../shared/ui';

const EMPTY_MESSAGES: Message[] = [];
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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
  onSubmitted?: (record: FeedbackRecord & { id?: string }) => void;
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
  onSubmitted,
  onClose,
}: FeedbackDialogProps) {
  const [rating, setRating] = useState<FeedbackRating>(initialRating);
  const [note, setNote] = useState('');
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [sources, setSources] = useState<ConversationBundleSources | null>(null);
  const [loadingBundle, setLoadingBundle] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<(FeedbackRecord & { id?: string }) | null>(null);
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

  const tooLarge = (assembled?.bytes ?? 0) > MAX_UPLOAD_BYTES;

  const downloadJson = () => {
    if (!assembled) return;
    const slug = conversationKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bundle';
    downloadBlob(new Blob([assembled.json], { type: 'application/json' }), `briand-feedback-${slug}.json`);
  };

  const send = async () => {
    if (!assembled || sending || tooLarge) return;
    setSending(true);
    setError('');
    try {
      const digest = await sha256Hex(assembled.json);
      const response = await gatewayApi<{
        submissionId: string;
        feedbackId: string;
        createdAt: string;
        bytes: number;
      }>(
        '/feedback',
        { method: 'POST', body: JSON.stringify(assembled.bundle) },
        {
          expectedOwner: owner,
          requireConnectedPhase: false,
          retrySignIn: true,
          fallbackError: 'Unable to send feedback.',
        },
      );
      const record: FeedbackRecord = {
        schemaVersion: 1,
        feedbackId: response.feedbackId || assembled.bundle.feedbackId,
        serverSubmissionId: response.submissionId,
        conversationId: conversationKey,
        ...(targetMessageId ? { targetMessageId } : {}),
        ...(targetTraceId ? { targetTraceId } : {}),
        rating,
        ...(note.trim() ? { note: note.trim().slice(0, 4000) } : {}),
        includedSections: assembled.bundle.includedSections,
        summary: assembled.bundle.summary,
        bundleDigest: digest,
        bytes: response.bytes ?? assembled.bytes,
        createdAt: response.createdAt || assembled.bundle.submittedAt,
      };
      const saved = await browserData.saveFeedback(record, owner).catch(() => record);
      setReceipt(saved);
      onSubmitted?.(saved);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };

  if (receipt) {
    return (
      <Modal
        title="Feedback sent"
        description="A receipt has been saved to your Enbox DWN and your feedback was shared with Briand."
        onClose={onClose}
      >
        <div className="feedback-receipt" role="status">
          <CheckCircle2 size={20} />
          <div>
            <strong>Submission {receipt.serverSubmissionId || receipt.feedbackId}</strong>
            <p className="field-hint">
              {formatBytes(receipt.bytes)} shared · {receipt.summary.traceCount} traces · {receipt.summary.messageCount}{' '}
              messages
            </p>
          </div>
        </div>
        <div className="modal-actions">
          <button type="button" className="button secondary" onClick={downloadJson}>
            <Download size={15} /> Download JSON
          </button>
          <button type="button" className="button primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Modal>
    );
  }

  const summary = assembled?.bundle.summary;

  return (
    <Modal
      wide
      title={failure ? 'Report an issue' : 'Share conversation & traces'}
      description={
        failure
          ? 'Share this failure and diagnostics with Briand, along with any optional notes.'
          : 'Help improve Briand with a note and optional diagnostics, or download a local JSON copy.'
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
          What happened or what did you expect?
        </label>
        <textarea
          id="feedback-note-input"
          className="feedback-note"
          rows={3}
          maxLength={4000}
          placeholder="Optional notes, reproduction steps, or what looked wrong…"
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
          When attached, conversation messages, execution traces, related apps, and receipts are sent encrypted to
          Briand for debugging. Raw file binaries are never included.
        </p>

        {tooLarge && (
          <div className="feedback-warn" role="alert">
            <ShieldAlert size={16} />
            <span>This bundle exceeds the 10 MB upload limit. Turn off diagnostics or download JSON locally.</span>
          </div>
        )}

        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="button secondary"
            disabled={!assembled || loadingBundle}
            onClick={downloadJson}
          >
            <Download size={15} /> Download JSON
          </button>
          <button type="button" className="button ghost" onClick={onClose} disabled={sending}>
            Cancel
          </button>
          <button
            type="button"
            className="button primary"
            disabled={!assembled || loadingBundle || sending || tooLarge}
            onClick={() => void send()}
          >
            {sending ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
            {sending ? 'Sending…' : 'Send to Briand'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
