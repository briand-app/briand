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
  countUploadMemoriesAndCandidateRecords,
  createFallbackBundleSources,
  fetchConversationBundleData,
  type ConversationBundleSources,
  type FeedbackScope,
} from '../trace-bundle';

const EMPTY_MESSAGES: Message[] = [];

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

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
  scope?: FeedbackScope;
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
  scope,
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
  const [includeMemoriesAndRecords, setIncludeMemoriesAndRecords] = useState(false);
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

  const effectiveScope = useMemo<FeedbackScope>(
    () =>
      scope ??
      (conversation
        ? { kind: 'conversation', conversationId: conversation.id }
        : failure?.jobId
          ? { kind: 'job', jobId: failure.jobId, conversationId: null }
          : { kind: 'general', conversationId: null }),
    [scope, conversation, failure?.jobId],
  );
  const scopedConversation =
    effectiveScope.kind === 'conversation' && conversation?.id === effectiveScope.conversationId
      ? conversation
      : undefined;
  const scopedMessages = effectiveScope.kind === 'conversation' ? messages : EMPTY_MESSAGES;

  const resolvedSource = useMemo(
    () => deriveFeedbackSource({ source, failure, targetMessageId, initialRating }),
    [source, failure, targetMessageId, initialRating],
  );
  const appVersion = briandVersion || getBuildFingerprint();
  const conversationKey =
    effectiveScope.kind === 'conversation'
      ? effectiveScope.conversationId
      : effectiveScope.kind === 'job'
        ? `job:${effectiveScope.jobId}`
        : 'global';
  const fetchSnapshotRef = useRef({
    scope: effectiveScope,
    conversation: scopedConversation,
    messages: scopedMessages,
    jobs,
    failure,
  });
  fetchSnapshotRef.current = {
    scope: effectiveScope,
    conversation: scopedConversation,
    messages: scopedMessages,
    jobs,
    failure,
  };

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
      scope: snap.scope,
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
              scope: snap.scope,
              conversation: snap.conversation,
              messages: snap.messages,
              jobs: snap.jobs,
              targetTraceId,
              failure: snap.failure,
            }),
          );
          setError(errorText(err));
          setLoadingBundle(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [owner, conversationKey, targetTraceId, failure?.jobId, initialSources]);

  const effectiveSources = useMemo(
    () =>
      sources ??
      createFallbackBundleSources({
        owner,
        scope: effectiveScope,
        conversation: scopedConversation,
        messages: scopedMessages,
        jobs,
        targetTraceId,
        failure,
      }),
    [sources, owner, effectiveScope, scopedConversation, scopedMessages, jobs, targetTraceId, failure],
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
        includeMemoriesAndRecords: false,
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
        includeMemoriesAndRecords: false,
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
      includeMemoriesAndRecords,
      targetMessageId,
      targetTraceId,
      failure,
      feedbackId: feedbackMeta.feedbackId,
      submittedAt: feedbackMeta.submittedAt,
    });
  }, [
    attachDiagnostics,
    includeFullDiagnostics,
    includeMemoriesAndRecords,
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

  const memoryAndRecordCounts = useMemo(
    () => countUploadMemoriesAndCandidateRecords(effectiveSources),
    [effectiveSources],
  );

  const sanitizedMeta = useMemo(() => {
    const diagSummary = sanitizedUpload.payload.diagnostics?.summary;
    const parts = [plural(diagSummary?.traces?.length ?? effectiveSources.traces.length, 'trace')];
    const jobCount = diagSummary?.jobs?.length ?? effectiveSources.linkedJobs.length;
    const reviewCount = diagSummary?.reviewSummary?.length ?? 0;
    if (jobCount > 0) parts.push(plural(jobCount, 'job'));
    if (reviewCount > 0) parts.push(plural(reviewCount, 'review'));
    return parts.join(' · ');
  }, [sanitizedUpload, effectiveSources]);

  const fullCategoriesMeta = useMemo(() => {
    const parts: string[] = [];
    if (effectiveScope.kind === 'conversation' || effectiveSources.safeMessages.length > 0) {
      parts.push(plural(effectiveSources.safeMessages.length, 'message'));
    }
    parts.push(plural(effectiveSources.traces.length, 'trace'));
    if (effectiveScope.kind === 'job' || effectiveSources.linkedJobs.length > 0) {
      parts.push(plural(effectiveSources.linkedJobs.length, 'job'));
    }
    if (effectiveSources.linkedReviews.length > 0) {
      parts.push(plural(effectiveSources.linkedReviews.length, 'review'));
    }
    if (effectiveSources.linkedReceipts.length > 0) {
      parts.push(plural(effectiveSources.linkedReceipts.length, 'receipt'));
    }
    if (effectiveSources.linkedApps.length > 0) {
      parts.push(plural(effectiveSources.linkedApps.length, 'app'));
    }
    if (effectiveSources.linkedAppVersions.length > 0) {
      parts.push(plural(effectiveSources.linkedAppVersions.length, 'app version'));
    }
    return parts.join(' · ');
  }, [effectiveScope.kind, effectiveSources]);

  const memoriesAndRecordsMeta = useMemo(() => {
    const parts = [
      plural(memoryAndRecordCounts.memoryCount, 'memory', 'memories'),
      plural(memoryAndRecordCounts.candidateRecordCount, 'candidate record'),
    ];
    if (memoryAndRecordCounts.routineCount > 0) {
      parts.push(plural(memoryAndRecordCounts.routineCount, 'routine'));
    }
    if (memoryAndRecordCounts.briefingCount > 0) {
      parts.push(plural(memoryAndRecordCounts.briefingCount, 'briefing'));
    }
    if (memoryAndRecordCounts.toolPayloadCount > 0) {
      parts.push(plural(memoryAndRecordCounts.toolPayloadCount, 'tool payload'));
    }
    return parts.join(' · ');
  }, [memoryAndRecordCounts]);

  const isJobScope = effectiveScope.kind === 'job';
  const fullCheckboxLabel = isJobScope
    ? 'Also include redacted job traces, apps & review metadata'
    : effectiveScope.kind === 'general'
      ? 'Also include redacted diagnostic details'
      : 'Also include redacted conversation, traces, jobs, apps & review metadata';

  const e2eeDisclosure = useMemo(() => {
    if (!attachDiagnostics) {
      return 'Sending uploads only your rating and note to Briand’s servers outside your encrypted enclave (no diagnostics attached), while Download JSON stays 100% local on your device.';
    }
    if (!includeFullDiagnostics) {
      return 'Sending uploads your note and sanitized diagnostic metadata (error codes, job stages, models, timings — no messages, memories, or saved record data) to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device.';
    }
    if (!includeMemoriesAndRecords) {
      return isJobScope
        ? 'Sending uploads your note plus redacted traces, job details, linked apps, and review/receipt metadata for this job only (excluding unrelated chats, recalled memories, saved record data, routines/briefings, and private tool payloads) in plaintext to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device.'
        : 'Sending uploads your note plus redacted messages, traces, jobs, apps/versions, and review/receipt metadata (excluding recalled memories, saved record candidate data, routines/briefings, and private tool payloads) in plaintext to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device.';
    }
    return isJobScope
      ? 'Sending uploads your note plus redacted traces, job details, linked apps, and linked memories, saved/candidate record data, routines/briefings, and tool payloads for this job only in plaintext to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device.'
      : 'Sending uploads your note plus redacted messages, traces, jobs, apps/versions, recalled memories, saved/candidate record data, routines/briefings, and tool payloads in plaintext to Briand’s servers outside your encrypted enclave, while Download JSON stays 100% local on your device.';
  }, [attachDiagnostics, includeFullDiagnostics, includeMemoriesAndRecords, isJobScope]);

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
                if (!next) {
                  setIncludeFullDiagnostics(false);
                  setIncludeMemoriesAndRecords(false);
                }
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
                      ? `${formatBytes(sanitizedUpload.bytes)}${sanitizedMeta ? ` · ${sanitizedMeta}` : ''}`
                      : 'Note only'}
                </span>
              </span>
              <small>Error codes, job stages, models, timings — no messages, memories, or saved record data</small>
            </span>
          </label>

          {attachDiagnostics && (
            <label className="feedback-check feedback-check-nested">
              <input
                type="checkbox"
                data-testid="feedback-full-opt-in"
                checked={includeFullDiagnostics}
                onChange={e => {
                  const next = e.target.checked;
                  setIncludeFullDiagnostics(next);
                  if (!next) setIncludeMemoriesAndRecords(false);
                  clearSubmissionFeedback();
                }}
              />
              <span className="feedback-check-copy">
                <span className="feedback-check-title">
                  <span>{fullCheckboxLabel}</span>
                  {!loadingBundle && (
                    <span className="feedback-check-meta" data-testid="feedback-full-categories">
                      {includeFullDiagnostics && !includeMemoriesAndRecords
                        ? `${formatBytes(activeUpload.bytes)} · ${fullCategoriesMeta}${activeUpload.truncated ? ' (capped at 900 KB)' : ''}`
                        : fullCategoriesMeta}
                    </span>
                  )}
                </span>
                <small>
                  {isJobScope
                    ? 'Includes this job’s traces, job details, linked apps/versions, and review/receipt metadata (API keys & secrets redacted). Excludes unrelated chats, recalled memories, saved record candidate data, routines/briefings, and private tool payloads.'
                    : 'Includes messages, traces, jobs, apps/versions, and review/receipt metadata (API keys & secrets redacted). Excludes recalled memories, saved record candidate data, routines/briefings, and private tool payloads unless opted in below.'}
                </small>
              </span>
            </label>
          )}

          {attachDiagnostics && includeFullDiagnostics && (
            <label className="feedback-check feedback-check-subnested">
              <input
                type="checkbox"
                data-testid="feedback-memories-opt-in"
                checked={includeMemoriesAndRecords}
                onChange={e => {
                  setIncludeMemoriesAndRecords(e.target.checked);
                  clearSubmissionFeedback();
                }}
              />
              <span className="feedback-check-copy">
                <span className="feedback-check-title">
                  <span>Also include recalled memories, saved/candidate record data &amp; routines/briefings</span>
                  {!loadingBundle && (
                    <span className="feedback-check-meta" data-testid="feedback-memories-counts">
                      {includeMemoriesAndRecords
                        ? `${formatBytes(activeUpload.bytes)} total · ${memoriesAndRecordsMeta}${activeUpload.truncated ? ' (capped at 900 KB)' : ''}`
                        : memoriesAndRecordsMeta}
                    </span>
                  )}
                </span>
                <small>
                  Adds recalled memories, review candidate/before payloads, saved receipt record data, saved
                  routines/briefings, and full tool payloads (still secret-redacted; capped at 900 KB).
                </small>
              </span>
            </label>
          )}
        </div>

        <p className="feedback-privacy" data-testid="feedback-e2ee-disclosure">
          {e2eeDisclosure}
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
