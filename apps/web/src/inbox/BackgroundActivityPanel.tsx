import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Check, Clock, Flag, LoaderCircle, RefreshCw, Square } from 'lucide-react';
import type { AccountPlanOverview } from '@briand/shared/account-overview';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import type { BackgroundJob, BackgroundJobStatus } from '@briand/shared/background-jobs';
import { recordFacts, recordTitle } from '@briand/shared/record-display';
import { isRecord } from '@briand/shared/record-schema';
import { ApiError, extractEntitlementErrorDetails, type Memory } from '../api';
import { backgroundApi, stopWaitingMediaOrder } from '../background-client';
import { watchChanges } from '../change-stream';
import { useBackgroundJobs, type BackgroundWorkState } from '../use-background-jobs';
import { JobAccessPrompt, waitsForWallet } from './JobAccessCard';
import MediaApprovalCard, { jobPendingMedia } from '../chat/MediaApprovalCard';
import TurnPlanCard, { jobPlanPreview } from '../chat/TurnPlanCard';
import { ReviewRequest, reviewRequests, useReviews } from './ReviewRequest';
import { AppBuildCard } from '../apps/ContextApp';
import { MemorySuggestionCard } from '../memory/MemorySuggestionCard';
import { BriandMark } from '../shared/BriandMark';
import { jobStep } from '../job-progress';
import { RoutinesPanel } from './RoutinesPanel';
import { deriveUndoStatus, submitTrackedUndo, useSharedReceipts, useUndoJobs } from '../workspace-stores';
import { PageHeader, errorText, isEntitlementErrorCode } from '../shared/ui';
import './activity.css';

interface ReceiptDetailResponse {
  receipt: CaptureReceipt & { id: string };
  live: {
    existsNow: boolean;
    currentData?: Record<string, unknown>;
    currentDataCid?: string;
    changedSinceSave: boolean;
    canUndo: boolean;
    reason?: string;
  };
}

function receiptSummary(receipt: CaptureReceipt) {
  const isDelete = receipt.operation === 'delete' || receipt.after === null;
  const display = isRecord(receipt.after) ? receipt.after : isRecord(receipt.before) ? receipt.before : undefined;
  return {
    isDelete,
    title: recordTitle(display) ?? 'Saved item',
    statusLabel: receipt.undoneAt ? 'Undone' : isDelete ? 'Removed' : receipt.before ? 'Updated' : 'Saved',
  };
}

function ReceiptFieldSection({ heading, data, emptyText }: { heading: string; data: unknown; emptyText: string }) {
  const facts = isRecord(data) ? recordFacts(data, undefined, { limit: 14 }) : [];
  return (
    <div>
      <strong>{heading}</strong>
      {facts.length > 0 ? (
        <ul>
          {facts.map(fact => (
            <li key={fact.key}>
              <code>{fact.label}</code>: {fact.value}
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-hint">{emptyText}</p>
      )}
    </div>
  );
}

const labels: Record<BackgroundJobStatus, string> = {
  queued: 'Queued',
  running: 'Working',
  waiting_permission: 'Wallet access needed',
  waiting_review: 'Needs review',
  waiting_configuration: 'Service setup needed',
  succeeded: 'Done',
  failed: 'Needs attention',
  cancelled: 'Cancelled',
};
const stageLabel = (stage: string) => stage.replace(/[_.-]/g, ' ').replace(/^./, char => char.toUpperCase());
export default function BackgroundActivityPanel({
  initializing = false,
  connected,
  ownerDid,
  backgroundWork,
  onConnect,
  onBack,
  onApps,
  onOpenSettings,
  onConversation,
  onReportFailure,
  memories = [],
  onConfirmMemory,
  onDismissMemory,
  jobId,
  receiptId,
  keyLockerReady,
  plan,
}: {
  initializing?: boolean;
  connected: boolean;
  ownerDid?: string;
  backgroundWork: BackgroundWorkState;
  onConnect(): void;
  onBack(): void;
  onApps(): void;
  onOpenSettings?(): void;
  onConversation(id: string): void;
  onReportFailure?(job: BackgroundJob): void;
  /** Suggested memories awaiting a decision. */ memories?: Memory[];
  onConfirmMemory?(memory: Memory): Promise<void>;
  onDismissMemory?(memory: Memory): Promise<void>;
  jobId?: string;
  receiptId?: string;
  keyLockerReady?: boolean;
  plan?: AccountPlanOverview | null;
}) {
  const focusedWork = useBackgroundJobs(ownerDid, connected && Boolean(jobId), jobId);
  const { jobs, error: jobError, loading: loadingJobs, reload } = jobId ? focusedWork : backgroundWork;
  const undoJobs = useUndoJobs(ownerDid, jobs);
  const {
    reviews: allReviews,
    error: reviewError,
    loading: loadingReviews,
    refresh: refreshReviews,
  } = useReviews(ownerDid, connected && !receiptId);
  const reviews = jobId ? allReviews.filter(review => review.jobId === jobId) : allReviews;
  const [error, setError] = useState('');
  const {
    receipts,
    error: receiptsError,
    refresh: refreshReceipts,
  } = useSharedReceipts(ownerDid, connected && !jobId && !receiptId);
  const [busy, setBusy] = useState('');
  const [receiptDetail, setReceiptDetail] = useState<ReceiptDetailResponse | null>(null);
  const [receiptLoading, setReceiptLoading] = useState(Boolean(receiptId));
  const [receiptMissing, setReceiptMissing] = useState(false);
  const [inboxTab, setInboxTab] = useState<'activity' | 'briefings'>(() => {
    try {
      return new URLSearchParams(window.location.search).get('tab') === 'briefings' ? 'briefings' : 'activity';
    } catch {
      return 'activity';
    }
  });
  const [unreadBriefings, setUnreadBriefings] = useState(0);
  useEffect(() => {
    if (!connected || !ownerDid || jobId || receiptId) {
      setUnreadBriefings(0);
      return;
    }
    const fetchUnread = () => {
      void backgroundApi<{ unreadCount: number }>('/briefings')
        .then(res => setUnreadBriefings(Number(res.unreadCount) || 0))
        .catch(() => {});
    };
    fetchUnread();
    return watchChanges(ownerDid, 'routines', fetchUnread);
  }, [connected, ownerDid, jobId, receiptId]);
  const switchInboxTab = (tab: 'activity' | 'briefings') => {
    setInboxTab(tab);
    try {
      const url = new URL(window.location.href);
      if (tab === 'briefings') url.searchParams.set('tab', 'briefings');
      else url.searchParams.delete('tab');
      window.history.replaceState({}, '', url.toString());
    } catch {
      // Ignore history API restrictions.
    }
  };
  const loadFocusedReceipt = useCallback(async () => {
    if (!receiptId || !connected || !ownerDid) return;
    setReceiptLoading(true);
    setError('');
    try {
      const detail = await backgroundApi<ReceiptDetailResponse>(`/receipts/${encodeURIComponent(receiptId)}`);
      setReceiptDetail(detail);
      setReceiptMissing(false);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
        setReceiptDetail(null);
        setReceiptMissing(true);
      } else {
        setError(errorText(err));
      }
    } finally {
      setReceiptLoading(false);
    }
  }, [receiptId, connected, ownerDid]);
  useEffect(() => {
    if (!receiptId || !connected || !ownerDid) {
      setReceiptDetail(null);
      setReceiptMissing(false);
      setReceiptLoading(Boolean(receiptId));
      return;
    }
    void loadFocusedReceipt();
    return watchChanges(ownerDid, 'receipts', () => {
      void loadFocusedReceipt();
    });
  }, [receiptId, connected, ownerDid, loadFocusedReceipt]);
  const act = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key);
    setError('');
    try {
      await work();
      reload();
      refreshReceipts();
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy('');
    }
  };
  const submitReceiptUndo = async (receipt: CaptureReceipt) => {
    if (!ownerDid) throw new Error('The connected wallet changed.');
    const res = await submitTrackedUndo(
      ownerDid,
      [
        {
          operationId: receipt.operationId,
          module: receipt.module,
          path: receipt.path,
          receipt,
          liveJob: undoJobs.get(receipt.operationId),
        },
      ],
      { recentJobs: jobs },
    );
    if (res.errors.length) throw new Error(res.errors[0]);
  };
  const decided = () => {
    reload();
    void refreshReviews();
  };
  // A save waiting on its records shows once, as those records under "Needs your review".
  const waiting = (job: BackgroundJob) =>
    (job.status === 'waiting_permission' || job.status === 'waiting_review') &&
    !reviews.some(review => review.jobId === job.id);
  const actionable = jobId ? [] : jobs.filter(waiting);
  const isPlumbingJob = (job: BackgroundJob) =>
    ['assistant.turn', 'capture.records', 'memory.dream'].includes(job.kind) &&
    (job.status === 'succeeded' || job.status === 'cancelled');
  const recentAll = jobId
    ? jobs
    : jobs.filter(job => job.status !== 'waiting_permission' && job.status !== 'waiting_review');
  const recentVisible = jobId ? recentAll : recentAll.filter(job => !isPlumbingJob(job));
  const activityLogJobs = jobId ? [] : recentAll.filter(isPlumbingJob);

  function renderJob(job: BackgroundJob) {
    // An app waiting on you or viewed directly gets the same card as in chat and Apps.
    if (ownerDid && job.kind === 'apps.build' && (jobId || job.status.startsWith('waiting_'))) {
      return <AppBuildCard key={job.id} owner={ownerDid} jobId={job.id} jobs={jobs} reload={reload} />;
    }
    if (waitsForWallet(job)) return <JobAccessPrompt key={job.id} job={job} onChange={reload} />;
    if (jobPlanPreview(job)) return <TurnPlanCard key={job.id} job={job} onChanged={reload} />;
    if (jobPendingMedia(job)) return <MediaApprovalCard key={job.id} job={job} plan={plan} onChanged={reload} />;
    if (jobId && ['queued', 'running', 'succeeded', 'cancelled'].includes(job.status)) {
      const complete = job.status === 'succeeded';
      const cancelled = job.status === 'cancelled';
      const result = job.result as any;
      const conversationId =
        result?.conversation?.id ??
        result?.conversationId ??
        job.progress?.mediaProgress?.conversationId ??
        job.progress?.conversation?.id;
      return (
        <div className="empty-box" role="status" key={job.id}>
          {complete ? (
            <Check size={24} />
          ) : cancelled ? (
            <Square size={20} />
          ) : (
            <LoaderCircle className="spin" size={24} />
          )}
          <h2>{complete ? 'Request complete' : cancelled ? 'Request cancelled' : 'Working on your request…'}</h2>
          {job.origin?.channel === 'mcp' && !cancelled && (
            <p>{complete ? 'Return to your chat for the result.' : 'You can return to your chat.'}</p>
          )}
          {typeof conversationId === 'string' && (
            <button className="button secondary" onClick={() => onConversation(conversationId)}>
              Open conversation
            </button>
          )}
        </div>
      );
    }
    const result = job.result as any;
    const conversationId =
      result?.conversation?.id ??
      result?.conversationId ??
      job.progress?.mediaProgress?.conversationId ??
      job.progress?.conversation?.id;
    return (
      <article className={`background-job status-${job.status}`} key={job.id}>
        <div className="job-state-icon">
          {job.status === 'running' ? (
            <LoaderCircle className="spin" size={19} />
          ) : job.status === 'succeeded' ? (
            <Check size={19} />
          ) : (
            <Clock size={19} />
          )}
        </div>
        <div className="job-description">
          <h3>{job.title}</h3>
          <p>
            <span>{labels[job.status]}</span>
            {job.status === 'running' && job.stage && job.stage !== 'running' && (
              <> · {jobStep(job) ?? stageLabel(job.stage)}</>
            )}{' '}
            · {new Date(job.createdAt).toLocaleString()}
          </p>
          {job.error && (
            <p className="job-error">
              {errorText(
                new ApiError(job.error.message, 500, [], job.error.code, extractEntitlementErrorDetails(job.error)),
              )}
            </p>
          )}
          {job.origin?.channel === 'mcp' && <small>Requested by a connected agent</small>}
        </div>
        <div className="job-actions">
          {job.error && isEntitlementErrorCode(job.error.code) && onOpenSettings && (
            <button className="button primary" onClick={onOpenSettings}>
              Open Plan &amp; Usage
            </button>
          )}
          {typeof conversationId === 'string' && (
            <button className="button secondary" onClick={() => onConversation(conversationId)}>
              Open conversation
            </button>
          )}
          {result?.app && (
            <button className="button secondary" onClick={onApps}>
              View app
            </button>
          )}
          {['failed', 'waiting_configuration'].includes(job.status) && job.kind !== 'media.generate' && (
            <button
              className="button secondary"
              disabled={!!busy}
              onClick={() =>
                void act(job.id, () => backgroundApi(`/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' }))
              }
            >
              <RefreshCw size={14} /> Retry
            </button>
          )}
          {['failed', 'waiting_configuration'].includes(job.status) && onReportFailure && (
            <button type="button" className="button secondary" onClick={() => onReportFailure(job)}>
              <Flag size={14} /> Report issue
            </button>
          )}
          {!['succeeded', 'failed', 'cancelled'].includes(job.status) &&
            (job.kind === 'media.generate' && job.progress?.mediaProgress?.purchaseId ? (
              <button
                type="button"
                className="button secondary"
                aria-label={`Stop waiting for ${job.title}`}
                disabled={!!busy}
                onClick={() => {
                  const media = job.progress?.mediaProgress;
                  if (!media?.purchaseId) return;
                  void act(job.id, () =>
                    stopWaitingMediaOrder(media.purchaseId, {
                      ...(media.conversationId ? { conversationId: media.conversationId } : {}),
                      ...(media.assistantMessageRecordId
                        ? { assistantMessageRecordId: media.assistantMessageRecordId }
                        : {}),
                    }),
                  );
                }}
              >
                <Square size={13} /> Stop waiting
              </button>
            ) : (
              <button
                className="icon-button"
                aria-label={`Cancel ${job.title}`}
                disabled={!!busy}
                onClick={() =>
                  void act(job.id, () =>
                    backgroundApi(`/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' }),
                  )
                }
              >
                <Square size={15} />
              </button>
            ))}
        </div>
      </article>
    );
  }

  if (initializing && !connected)
    return (
      <section className="page">
        <div className="empty-box" role="status">
          <BriandMark thinking size={72} />
          <h2>{receiptId ? 'Save receipt' : jobId ? 'Review this request' : 'Inbox'}</h2>
          <p>Checking your Enbox Wallet session…</p>
        </div>
      </section>
    );
  if (!connected)
    return (
      <section className="page">
        <div className="empty-box">
          <BriandMark className="lively" size={84} />
          <h2>{receiptId ? 'Save receipt' : jobId ? 'Review this request' : 'Inbox'}</h2>
          <p>
            {receiptId
              ? 'Connect the wallet used for this save.'
              : jobId
                ? 'Connect the wallet used for this request.'
                : 'Connect your wallet to see approvals and progress on your requests.'}
          </p>
          <button className="button primary" onClick={onConnect}>
            Connect wallet
          </button>
        </div>
      </section>
    );
  if (receiptId) {
    const detail = receiptDetail;
    const rec = detail?.receipt;
    const live = detail?.live;
    const summary = rec ? receiptSummary(rec) : null;
    return (
      <section className="page" aria-label="Save receipt">
        <header className="page-head">
          <div>
            <button className="background-back" onClick={onBack}>
              <ArrowLeft size={15} /> All activity
            </button>
            <h1>Save receipt</h1>
            <p>Review the live record comparison before undoing or restoring this change.</p>
          </div>
        </header>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        {receiptLoading && !detail && !receiptMissing && (
          <div className="empty-box" role="status">
            <BriandMark thinking size={72} />
            <p>Loading save receipt…</p>
          </div>
        )}
        {receiptMissing && (
          <div className="empty-box" role="status" data-testid="receipt-unavailable">
            <BriandMark size={72} />
            <h2>Receipt unavailable</h2>
            <p>This save receipt could not be found for the connected wallet account.</p>
            <button className="button secondary" onClick={onBack}>
              Back to Inbox
            </button>
          </div>
        )}
        {rec && live && summary && (
          <article className="capture-review-card" data-testid="receipt-detail">
            <div>
              <span className="pill">{summary.statusLabel}</span>
              <h2>{summary.title}</h2>
              <p className="field-hint">
                {new Date(rec.createdAt).toLocaleString()}
                {rec.undoneAt ? ` · Undone ${new Date(rec.undoneAt).toLocaleString()}` : ''}
              </p>
              <div
                className="receipt-comparison"
                data-testid="receipt-comparison"
                style={{ display: 'grid', gap: '0.75rem', marginTop: '0.75rem' }}
              >
                <ReceiptFieldSection
                  heading="Before this save"
                  data={rec.before}
                  emptyText="New record (did not exist before)."
                />
                <ReceiptFieldSection heading="Saved values" data={rec.after} emptyText="Record was removed." />
                <ReceiptFieldSection
                  heading="Current live record"
                  data={live.existsNow ? live.currentData : undefined}
                  emptyText="Not currently present in this collection."
                />
              </div>
              {live.changedSinceSave && !rec.undoneAt && (
                <p className="inline-warning" role="status" data-testid="receipt-changed-warning">
                  {live.reason ||
                    'This record changed after this save. Undo is blocked so later edits are not overwritten.'}
                </p>
              )}
              <p className="field-hint">
                Linked files stored in your Files collection remain separate objects and are not deleted by undoing a
                record save.
              </p>
            </div>
            {(() => {
              const undo = deriveUndoStatus(Boolean(rec.undoneAt), undoJobs.get(rec.operationId));
              return (
                <>
                  {undo.waitingJob && waitsForWallet(undo.waitingJob) && (
                    <JobAccessPrompt
                      job={undo.waitingJob}
                      reason={{
                        purpose: summary.isDelete
                          ? 'Restore this removed record in your Enbox Node.'
                          : 'Undo this saved record in your Enbox Node.',
                      }}
                      onChange={() => {
                        reload();
                        void loadFocusedReceipt();
                      }}
                    />
                  )}
                  {undo.failure && (
                    <p className="inline-error" role="alert">
                      {undo.failure}
                    </p>
                  )}
                  <div className="review-actions">
                    {live.canUndo && !undo.done && !undo.waitingJob && (
                      <button
                        className="button primary"
                        data-testid="receipt-undo-button"
                        disabled={!!busy || undo.running}
                        onClick={() =>
                          void act(rec.operationId, async () => {
                            await submitReceiptUndo(rec);
                            await loadFocusedReceipt();
                          })
                        }
                      >
                        {busy === rec.operationId || undo.running ? <LoaderCircle size={14} className="spin" /> : null}
                        {undo.running
                          ? summary.isDelete
                            ? 'Restoring…'
                            : 'Undoing…'
                          : summary.isDelete
                            ? 'Confirm restore'
                            : 'Confirm undo'}
                      </button>
                    )}
                    <button className="button secondary" onClick={onBack}>
                      Back to Inbox
                    </button>
                  </div>
                </>
              );
            })()}
          </article>
        )}
      </section>
    );
  }
  const isInitialLoading =
    (loadingJobs || loadingReviews) && !jobs.length && !reviews.length && !jobError && !reviewError;
  // "Caught up" only when nothing anywhere on this page is waiting for you.
  const showEmpty =
    !isInitialLoading &&
    !actionable.length &&
    !recentVisible.length &&
    !jobError &&
    (!!jobId || (!reviews.length && !memories.length));
  return (
    <section className="page" aria-label="Background activity">
      {jobId ? (
        <header className="page-head">
          <div>
            <button className="background-back" onClick={onBack}>
              <ArrowLeft size={15} /> All activity
            </button>
            <h1>Your request</h1>
          </div>
        </header>
      ) : (
        <PageHeader
          section="activity"
          title="Inbox"
          description="Review requests, check progress, and see what Briand saved."
        />
      )}
      {!jobId && (
        <div className="segmented inbox-tabs" role="tablist" aria-label="Inbox sections">
          <button
            type="button"
            role="tab"
            aria-selected={inboxTab === 'activity'}
            className={inboxTab === 'activity' ? 'is-active' : undefined}
            onClick={() => switchInboxTab('activity')}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inboxTab === 'briefings'}
            className={inboxTab === 'briefings' ? 'is-active' : undefined}
            onClick={() => switchInboxTab('briefings')}
          >
            Briefings &amp; Routines
            {unreadBriefings > 0 && <span className="count alert-pill">{unreadBriefings}</span>}
          </button>
        </div>
      )}
      {!jobId && inboxTab === 'briefings' && (
        <RoutinesPanel
          ownerDid={ownerDid}
          connected={connected}
          keyLockerReady={keyLockerReady}
          onUnreadChange={setUnreadBriefings}
        />
      )}
      {(jobId || inboxTab === 'activity') && (
        <>
          {!jobId && unreadBriefings > 0 && (
            <div className="routines-unread-banner">
              <span>
                {unreadBriefings} unread {unreadBriefings === 1 ? 'briefing' : 'briefings'} from your routines.
              </span>
              <button type="button" className="button secondary small" onClick={() => switchInboxTab('briefings')}>
                Open briefings
              </button>
            </div>
          )}
          {(error || receiptsError || jobError || reviewError) && (
            <p className="inline-error" role="alert">
              {error || receiptsError || jobError || reviewError}
            </p>
          )}
          {isInitialLoading && (
            <div className="empty-box" role="status">
              <BriandMark thinking size={72} />
              <p>{jobId ? 'Loading request…' : 'Loading your inbox…'}</p>
            </div>
          )}
          {(reviews.length > 0 || (!jobId && memories.length > 0)) && (
            <section className="review-section">
              <h2>Needs your review</h2>
              {reviewRequests(reviews).map(group => (
                <ReviewRequest key={group[0].jobId} reviews={group} onDecided={decided} />
              ))}
              {!jobId &&
                memories.map(memory => (
                  <MemorySuggestionCard
                    key={memory.id}
                    memory={memory}
                    variant="inbox"
                    disabled={!!busy}
                    onConfirm={target =>
                      void act(target.id, async () => {
                        await onConfirmMemory?.(target);
                      })
                    }
                    onDismiss={target =>
                      void act(target.id, async () => {
                        await onDismissMemory?.(target);
                      })
                    }
                  />
                ))}
            </section>
          )}
          {!jobId && actionable.length > 0 && (
            <section className="activity-grouping">
              <h2>Waiting for you</h2>
              <div className="background-job-list">{actionable.map(renderJob)}</div>
            </section>
          )}
          <section className="activity-grouping" hidden={!recentVisible.length && !showEmpty}>
            {!jobId && recentVisible.length > 0 && <h2>Recent activity</h2>}
            {showEmpty && (
              <div className="empty-box">
                {jobId ? <BriandMark thinking size={72} /> : <BriandMark mood="happy" size={84} />}
                <p role="status">
                  {jobId
                    ? 'Loading request…'
                    : 'You’re all caught up. Saves, approvals, and app builds will appear here.'}
                </p>
              </div>
            )}
            <div className="background-job-list">{recentVisible.map(renderJob)}</div>
          </section>
          {receipts.length > 0 && (
            <details className="activity-archive">
              <summary>Recently saved ({receipts.slice(0, 30).length})</summary>
              <div className="background-job-list">
                {receipts.slice(0, 30).map(receipt => {
                  const { isDelete, title, statusLabel } = receiptSummary(receipt);
                  const undo = deriveUndoStatus(Boolean(receipt.undoneAt), undoJobs.get(receipt.operationId));
                  return (
                    <article className="background-job" key={receipt.operationId}>
                      <div className="job-description">
                        <h3>{title}</h3>
                        <p>
                          {undo.done ? 'Undone' : statusLabel} · {new Date(receipt.createdAt).toLocaleString()}
                        </p>
                        {undo.failure && <p className="job-error">{undo.failure}</p>}
                      </div>
                      {!undo.done && (
                        <button
                          className="button secondary"
                          disabled={!!busy || undo.running}
                          onClick={() => void act(receipt.operationId, () => submitReceiptUndo(receipt))}
                        >
                          {busy === receipt.operationId || undo.running ? (
                            <>
                              <LoaderCircle size={14} className="spin" /> {isDelete ? 'Restoring…' : 'Undoing…'}
                            </>
                          ) : isDelete ? (
                            'Restore'
                          ) : (
                            'Undo'
                          )}
                        </button>
                      )}
                    </article>
                  );
                })}
              </div>
            </details>
          )}
          {!jobId && activityLogJobs.length > 0 && (
            <details className="activity-archive">
              <summary>Activity log ({activityLogJobs.length})</summary>
              <div className="background-job-list">{activityLogJobs.slice(0, 40).map(renderJob)}</div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
