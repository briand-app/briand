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
import type {
  FeedbackFailureContext,
  FeedbackIncludedSections,
  FeedbackRating,
  FeedbackRecord,
} from '@briand/shared/traces';
import { submitFeedback, type Conversation, type Message } from '../api';
import { browserData } from '../enbox-client';
import { formatBytes } from '../format';
import { ensureInferenceSession, retrySignInNow } from '../inference-auth';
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
  onSubmitted?: (record: FeedbackRecord & { id?: string }) => void;
  onClose: () => void;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const WARN_UPLOAD_BYTES = 9_500_000;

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
  const [sections, setSections] = useState<FeedbackIncludedSections>({
    messages: true,
    traces: true,
    apps: true,
    memoriesAndReceipts: true,
  });
  const [sources, setSources] = useState<ConversationBundleSources | null>(null);
  const [loadingBundle, setLoadingBundle] = useState(true);
  const [previewOpen, setPreviewOpen] = useState(false);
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

  // Fetch DWN sources ONCE when the dialog opens (never on note keystrokes or checkbox toggles).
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
      includedSections: sections,
      feedbackId: feedbackMeta.feedbackId,
      submittedAt: feedbackMeta.submittedAt,
    });
  }, [sources, briandVersion, rating, note, targetMessageId, targetTraceId, failure, sections, feedbackMeta]);

  const toggleSection = (key: keyof FeedbackIncludedSections) => {
    setSections(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const tooLarge = (assembled?.bytes ?? 0) > MAX_UPLOAD_BYTES;
  const nearLimit = (assembled?.bytes ?? 0) > WARN_UPLOAD_BYTES;

  const downloadJson = () => {
    if (!assembled) return;
    const blob = new Blob([assembled.json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const slug = conversationKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bundle';
    link.download = `briand-feedback-${slug}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const send = async () => {
    if (!assembled || sending || tooLarge) return;
    setSending(true);
    setError('');
    try {
      retrySignInNow();
      await ensureInferenceSession(await browserData.localAccess(owner));
      const digest = await sha256Hex(assembled.json);
      const response = await submitFeedback(assembled.bundle);
      const record: FeedbackRecord = {
        schemaVersion: 1,
        feedbackId: response.feedbackId || assembled.bundle.feedbackId,
        serverSubmissionId: response.submissionId,
        conversationId: conversationKey,
        ...(targetMessageId ? { targetMessageId } : {}),
        ...(targetTraceId ? { targetTraceId } : {}),
        rating,
        ...(note.trim() ? { note: note.trim().slice(0, 4000) } : {}),
        includedSections: sections,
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
        description="A receipt has been saved to your Enbox DWN and the selected debug bundle was shared with Briand."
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
          ? 'Share this failure, its status, and execution traces with Briand, along with any optional notes.'
          : 'Help improve Briand by sharing this conversation and its DWN execution traces, or download a local JSON copy.'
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
          <div className="feedback-sections-head">
            <span>Included from your Enbox DWN</span>
            <span className="feedback-size">{loadingBundle ? 'Measuring…' : formatBytes(assembled?.bytes ?? 0)}</span>
          </div>

          <label className="feedback-check">
            <input type="checkbox" checked={sections.messages} onChange={() => toggleSection('messages')} />
            <span>Conversation &amp; messages</span>
            <small>{summary ? `${summary.messageCount} messages` : '—'}</small>
          </label>
          <label className="feedback-check">
            <input type="checkbox" checked={sections.traces} onChange={() => toggleSection('traces')} />
            <span>Execution &amp; thinking traces</span>
            <small>{summary ? `${summary.traceCount} traces · ${summary.jobCount} jobs` : '—'}</small>
          </label>
          <label className="feedback-check">
            <input type="checkbox" checked={sections.apps} onChange={() => toggleSection('apps')} />
            <span>Related personal apps &amp; source versions</span>
            <small>{summary ? `${summary.appCount} apps · ${summary.appVersionCount} versions` : '—'}</small>
          </label>
          <label className="feedback-check">
            <input
              type="checkbox"
              checked={sections.memoriesAndReceipts}
              onChange={() => toggleSection('memoriesAndReceipts')}
            />
            <span>Recalled memories, reviews &amp; save receipts</span>
            <small>
              {summary
                ? `${summary.memoryCount} memories · ${summary.reviewCount} reviews · ${summary.receiptCount} receipts`
                : '—'}
            </small>
          </label>
        </div>

        <p className="feedback-privacy">
          Selected sections leave your encrypted Enbox DWN and are stored encrypted on Briand for debugging. Raw
          uploaded file binaries are never included.
        </p>

        {nearLimit && (
          <div className="feedback-warn" role="alert">
            <ShieldAlert size={16} />
            <span>
              {tooLarge
                ? 'This bundle exceeds the 10 MB upload limit. Uncheck app source versions or download JSON locally.'
                : 'This bundle is close to the 10 MB upload limit. You can uncheck app source versions to shrink it.'}
            </span>
          </div>
        )}

        {assembled && (
          <details
            className="settings-details feedback-preview"
            open={previewOpen}
            onToggle={e => setPreviewOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary>Inspect JSON bundle ({formatBytes(assembled.bytes)})</summary>
            <pre>
              {assembled.json.slice(0, 64_000)}
              {assembled.json.length > 64_000
                ? '\n… (truncated in preview; full bundle included on Send/Download)'
                : ''}
            </pre>
          </details>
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
