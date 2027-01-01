import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, LoaderCircle, MessageSquare, Send, ThumbsDown, ThumbsUp } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type {
  FeedbackFailureContext,
  FeedbackRating,
  FeedbackUploadPayload,
  FeedbackUploadResponse,
} from '@briand/shared/traces';
import { ApiError, type Conversation, type Message } from '../api';
import { gatewayApi } from '../approval-service';
import { getBuildFingerprint } from '../confidential/config';
import { formatBytes } from '../format';
import { downloadBlob } from '../shared/browser-utils';
import { Modal, errorText } from '../shared/ui';
import {
  buildConversationBundle,
  buildUploadFeedbackPayload,
  createFallbackBundleSources,
  fetchConversationBundleData,
  type ConversationBundleSources,
} from '../trace-bundle';

const EMPTY_MESSAGES: Message[] = [];

export function deriveFeedbackSource(params: {
  source?: string;
  failure?: FeedbackFailureContext;
  targetMessageId?: string;
  initialRating?: FeedbackRating;
}): string {
  const explicit = params.source?.trim();
  if (explicit) return explicit.slice(0, 64);
  if (params.failure?.source === 'chat-job' || params.failure?.source === 'chat-turn') return 'turn_error';
  if (params.failure?.source === 'background-job') return 'background_job_error';
  if (params.failure?.source === 'error-banner') return 'error_banner';
  if (params.targetMessageId) {
    if (params.initialRating === 'down') return 'message_thumbs_down';
    if (params.initialRating === 'up') return 'message_thumbs_up';
    return 'message_note';
  }
  return 'topbar';
}

export function formatFeedbackUploadError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429 || err.code === 'RATE_LIMITED') {
      return 'You have sent several feedback reports recently. Please wait a bit before sending another, or use Download JSON.';
    }
    if (err.status === 413 || err.code === 'PAYLOAD_TOO_LARGE') {
      return 'This diagnostic report exceeds the upload size limit. Uncheck full conversation details or use Download JSON.';
    }
    if (err.status === 401) {
      return 'Your Briand session expired. Try sending again or reconnect your wallet.';
    }
    if (err.message) return err.message;
  }
  return errorText(err);
}

export async function submitFeedbackToBriand(
  payload: FeedbackUploadPayload,
  owner: string,
): Promise<FeedbackUploadResponse> {
  return gatewayApi<FeedbackUploadResponse>(
    '/v1/feedback',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    {
      expectedOwner: owner,
      friendlyNetworkError: true,
      retrySignIn: true,
      timeoutMs: 20_000,
      fallbackError: 'Could not send feedback right now. Please try again or use Download JSON.',
    },
  );
}

export interface FeedbackDialogProps {
  owner: string;
  conversation?: Conversation;
  messages?: Message[];
  jobs: BackgroundJob[];
  briandVersion?: string;
  initialRating?: FeedbackRating;
  source?: string;
  targetMessageId?: string;
  targetTraceId?: string;
  failure?: FeedbackFailureContext;
  initialSources?: ConversationBundleSources;
  sendFeedback?: (payload: FeedbackUploadPayload) => Promise<FeedbackUploadResponse>;
  onClose: () => void;
}

export default function FeedbackDialog({
  owner,
  conversation,
  messages = EMPTY_MESSAGES,
  jobs,
  briandVersion,
  initialRating = 'note',
  source,
  targetMessageId,
  targetTraceId,
  failure,
  initialSources,
  sendFeedback,
  onClose,
}: FeedbackDialogProps) {
  const [rating, setRating] = useState<FeedbackRating>(initialRating);
  const [note, setNote] = useState('');
  const [attachDiagnostics, setAttachDiagnostics] = useState(true);
  const [includeFullDiagnostics, setIncludeFullDiagnostics] = useState(false);
  const [sources, setSources] = useState<ConversationBundleSources | null>(initialSources ?? null);
  const [loadingBundle, setLoadingBundle] = useState(!initialSources);
  const [sending, setSending] = useState(false);
  const [sentReceipt, setSentReceipt] = useState<FeedbackUploadResponse | null>(null);
  const [error, setError] = useState('');
  const [exported, setExported] = useState(false);
  const [feedbackMeta] = useState(() => ({
    feedbackId: `fb-${crypto.randomUUID()}`,
    submittedAt: new Date().toISOString(),
  }));

  const resolvedSource = useMemo(
    () => deriveFeedbackSource({ source, failure, targetMessageId, initialRating }),
    [source, failure, targetMessageId, initialRating],
  );
  const appVersion = briandVersion || getBuildFingerprint();
  const conversationKey = conversation?.id || (failure?.jobId ? `job:${failure.jobId}` : 'global');
  const fetchSnapshotRef = useRef({ conversation, messages, jobs, failure });
  fetchSnapshotRef.current = { conversation, messages, jobs, failure };

  useEffect(() => {
    if (initialSources) {
      setSources(initialSources);
      setLoadingBundle(false);
      return;
    }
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
          setSources(
            createFallbackBundleSources({
              owner,
              conversation: snap.conversation,
              messages: snap.messages,
              jobs: snap.jobs,
            }),
          );
          setError(errorText(err));
          setLoadingBundle(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [owner, conversation?.id, targetTraceId, failure?.jobId, initialSources]);

  const effectiveSources = useMemo(
    () =>
      sources ??
      createFallbackBundleSources({
        owner,
        conversation,
        messages,
        jobs,
      }),
    [sources, owner, conversation, messages, jobs],
  );

  const assembled = useMemo(() => {
    if (!sources) return null;
    return buildConversationBundle(sources, {
      briandVersion: appVersion,
      rating,
      note,
      targetMessageId,
      targetTraceId,
      failure,
      includeDiagnostics: attachDiagnostics,
      feedbackId: feedbackMeta.feedbackId,
      submittedAt: feedbackMeta.submittedAt,
    });
  }, [sources, appVersion, rating, note, targetMessageId, targetTraceId, failure, attachDiagnostics, feedbackMeta]);

  const sanitizedUpload = useMemo(
    () =>
      buildUploadFeedbackPayload(effectiveSources, {
        rating,
        note,
        source: resolvedSource,
        appVersion,
        attachDiagnostics: true,
        includeFullDiagnostics: false,
        targetMessageId,
        targetTraceId,
        failure,
        feedbackId: feedbackMeta.feedbackId,
        submittedAt: feedbackMeta.submittedAt,
      }),
    [effectiveSources, rating, note, resolvedSource, appVersion, targetMessageId, targetTraceId, failure, feedbackMeta],
  );

  const activeUpload = useMemo(() => {
    if (!attachDiagnostics) {
      return buildUploadFeedbackPayload(effectiveSources, {
        rating,
        note,
        source: resolvedSource,
        appVersion,
        attachDiagnostics: false,
        includeFullDiagnostics: false,
        targetMessageId,
        targetTraceId,
        failure,
        feedbackId: feedbackMeta.feedbackId,
        submittedAt: feedbackMeta.submittedAt,
      });
    }
    if (!includeFullDiagnostics) return sanitizedUpload;
    return buildUploadFeedbackPayload(effectiveSources, {
      rating,
      note,
      source: resolvedSource,
      appVersion,
      attachDiagnostics: true,
      includeFullDiagnostics: true,
      targetMessageId,
      targetTraceId,
      failure,
      feedbackId: feedbackMeta.feedbackId,
      submittedAt: feedbackMeta.submittedAt,
    });
  }, [
    attachDiagnostics,
    includeFullDiagnostics,
    sanitizedUpload,
    effectiveSources,
    rating,
    note,
    resolvedSource,
    appVersion,
    targetMessageId,
    targetTraceId,
    failure,
    feedbackMeta,
  ]);

  const clearSubmissionFeedback = () => {
    if (sentReceipt) setSentReceipt(null);
    if (error) setError('');
  };

  const downloadJson = () => {
    if (!assembled) return;
    const slug = conversationKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'bundle';
    downloadBlob(new Blob([assembled.json], { type: 'application/json' }), `briand-diagnostics-${slug}.json`);
    setExported(true);
  };

  const handleSend = async () => {
    if (sending) return;
    setSending(true);
    setError('');
    try {
      const uploader = sendFeedback ?? ((payload: FeedbackUploadPayload) => submitFeedbackToBriand(payload, owner));
      const receipt = await uploader(activeUpload.payload);
      setSentReceipt(receipt);
    } catch (err) {
      setError(formatFeedbackUploadError(err));
    } finally {
      setSending(false);
    }
  };

  const summary = assembled?.bundle.summary;
  const hasSendableContent = note.trim().length > 0 || rating !== 'note' || attachDiagnostics;
  const canSend = !sending && !sentReceipt && !(attachDiagnostics && loadingBundle) && hasSendableContent;

  return (
    <Modal
      wide
      title={failure ? 'Report an issue' : 'Send feedback'}
      description={
        failure
          ? 'Send an issue report to Briand or download diagnostics locally as JSON.'
          : 'Share feedback with Briand or download diagnostics locally as JSON.'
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
            onClick={() => {
              setRating('up');
              clearSubmissionFeedback();
            }}
          >
            <ThumbsUp size={15} /> Helpful
          </button>
          <button
            type="button"
            className={`feedback-rating-btn ${rating === 'down' ? 'is-active' : ''}`}
            aria-pressed={rating === 'down'}
            onClick={() => {
              setRating('down');
              clearSubmissionFeedback();
            }}
          >
            <ThumbsDown size={15} /> Something went wrong
          </button>
          <button
            type="button"
            className={`feedback-rating-btn ${rating === 'note' ? 'is-active' : ''}`}
            aria-pressed={rating === 'note'}
            onClick={() => {
              setRating('note');
              clearSubmissionFeedback();
            }}
          >
            <MessageSquare size={15} /> General note
          </button>
        </div>

        <label className="feedback-label" htmlFor="feedback-note-input">
          Optional note
        </label>
        <textarea
          id="feedback-note-input"
          className="feedback-note"
          rows={3}
          maxLength={4000}
          placeholder="Describe what you tried and what happened…"
          value={note}
          onChange={e => {
            setNote(e.target.value);
            clearSubmissionFeedback();
          }}
        />

        <div className="feedback-sections">
          <label className="feedback-check">
            <input
              type="checkbox"
              checked={attachDiagnostics}
              onChange={e => {
                const next = e.target.checked;
                setAttachDiagnostics(next);
                if (!next) setIncludeFullDiagnostics(false);
                clearSubmissionFeedback();
              }}
            />
            <span className="feedback-check-copy">
              <span className="feedback-check-title">
                <span>Attach sanitized diagnostics</span>
                <span className="feedback-check-meta">
                  {loadingBundle
                    ? 'Measuring…'
                    : attachDiagnostics
                      ? `${formatBytes(sanitizedUpload.bytes)}${summary ? ` · ${summary.traceCount} traces` : ''}`
                      : 'Note only'}
                </span>
              </span>
              <small>Error codes, job stages, models, timings — no messages or memories</small>
            </span>
          </label>

          {attachDiagnostics && (
            <label className="feedback-check feedback-check-nested">
              <input
                type="checkbox"
                checked={includeFullDiagnostics}
                onChange={e => {
                  setIncludeFullDiagnostics(e.target.checked);
                  clearSubmissionFeedback();
                }}
              />
              <span className="feedback-check-copy">
                <span className="feedback-check-title">
                  <span>Also include redacted conversation &amp; trace details</span>
                  {!loadingBundle && summary && (
                    <span className="feedback-check-meta">
                      {includeFullDiagnostics
                        ? `${formatBytes(activeUpload.bytes)} · ${summary.messageCount} messages · ${summary.traceCount} traces${activeUpload.truncated ? ' (capped at 900 KB)' : ''}`
                        : `${summary.messageCount} messages · ${summary.traceCount} traces`}
                    </span>
                  )}
                </span>
                <small>Leaves enclave in plaintext; API keys/secrets redacted; helps debug complex issues</small>
              </span>
            </label>
          )}
        </div>

        <p className="feedback-privacy" data-testid="feedback-e2ee-disclosure">
          Sending uploads your note and selected diagnostics to Briand’s servers outside your encrypted enclave, while
          Download JSON stays 100% local on your device.
        </p>

        {sentReceipt && (
          <p className="inline-notice" role="status" data-testid="feedback-sent-receipt">
            <Check size={14} aria-hidden="true" /> Feedback sent to Briand. Receipt ID: <code>{sentReceipt.id}</code>
          </p>
        )}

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
            className="button secondary"
            disabled={!assembled || loadingBundle}
            onClick={downloadJson}
          >
            <Download size={15} /> Download JSON
          </button>
          <button type="button" className="button primary" disabled={!canSend} onClick={() => void handleSend()}>
            {sending ? (
              <>
                <LoaderCircle size={15} className="spin" /> Sending…
              </>
            ) : sentReceipt ? (
              <>
                <Check size={15} /> Sent
              </>
            ) : (
              <>
                <Send size={15} /> Send to Briand
              </>
            )}
          </button>
        </div>
      </div>
    </Modal>
  );
}
