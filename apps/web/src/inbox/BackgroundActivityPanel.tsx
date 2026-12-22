import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Check, Clock, ExternalLink, Flag, LoaderCircle, RefreshCw, Square } from 'lucide-react';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import type { BackgroundJob, BackgroundJobStatus } from '@briand/shared/background-jobs';
import { ApiError, type Memory } from '../api';
import type { ServerStagedConnectorProposal } from '../approval-service';
import { backgroundApi, browserBackground } from '../background-client';
import { watchChanges } from '../change-stream';
import { verifiedDomainLabel } from '../connectors/connector-helpers';
import { useBackgroundJobs } from '../use-background-jobs';
import { JobAccessPrompt, waitsForWallet } from './JobAccessCard';
import { ModuleProposalCard } from '../data/ModuleProposalCard';
import TurnPlanCard, { jobPlanPreview } from '../chat/TurnPlanCard';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import { ReviewRequest, reviewRequests, useReviews } from './ReviewRequest';
import { AppBuildCard } from '../apps/ContextApp';
import { BriandMark } from '../shared/BriandMark';
import { jobStep } from '../job-progress';
import { RoutinesPanel } from './RoutinesPanel';
import { useSharedReceipts } from '../workspace-stores';
import { errorText, isEntitlementErrorCode } from '../shared/ui';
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

function summarizeRecordFields(value: Record<string, unknown> | null | undefined): Array<[string, string]> {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .slice(0, 14)
    .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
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
const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const stageLabel = (stage: string) => stage.replace(/[_.-]/g, ' ').replace(/^./, char => char.toUpperCase());
export default function BackgroundActivityPanel({
  initializing = false,
  connected,
  ownerDid,
  onConnect,
  onBack,
  onApps,
  onOpenSettings,
  onConversation,
  onReportFailure,
  memories = [],
  onConfirmMemory,
  onDismissMemory,
  connectorProposals = [],
  onConfirmConnectorProposal,
  onDismissConnectorProposal,
  jobId,
  receiptId,
}: {
  initializing?: boolean;
  connected: boolean;
  ownerDid?: string;
  onConnect(): void;
  onBack(): void;
  onApps(): void;
  onOpenSettings?(): void;
  onConversation(id: string): void;
  onReportFailure?(job: BackgroundJob): void;
  /** Suggested memories awaiting a decision. */ memories?: Memory[];
  onConfirmMemory?(memory: Memory): Promise<void>;
  onDismissMemory?(memory: Memory): Promise<void>;
  /** Server-staged memory proposals from connected MCP tools (`memory:propose`). */
  connectorProposals?: ServerStagedConnectorProposal[];
  onConfirmConnectorProposal?(proposal: ServerStagedConnectorProposal): Promise<void>;
  onDismissConnectorProposal?(proposal: ServerStagedConnectorProposal): Promise<void>;
  jobId?: string;
  receiptId?: string;
}) {
  const {
    jobs,
    error: jobError,
    loading: loadingJobs,
    reload,
  } = useBackgroundJobs(ownerDid, connected && !receiptId, jobId);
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
    ['assistant.turn', 'capture.records', 'apps.suggest', 'memory.dream'].includes(job.kind) &&
    (job.status === 'succeeded' || job.status === 'cancelled');
  const recentAll = jobId
    ? jobs
    : jobs.filter(job => job.status !== 'waiting_permission' && job.status !== 'waiting_review');
  const recentVisible = jobId ? recentAll : recentAll.filter(job => !isPlumbingJob(job));
  const activityLogJobs = jobId ? [] : recentAll.filter(isPlumbingJob);

  function renderJob(job: BackgroundJob) {
    // An app waiting on you, held for review, or viewed directly gets the same card as in chat and Apps.
    if (
      ownerDid &&
      (job.kind === 'apps.build' || job.kind === 'apps.publish') &&
      (jobId || job.status.startsWith('waiting_') || job.progress?.publicationState === 'held')
    ) {
      return <AppBuildCard key={job.id} owner={ownerDid} jobId={job.id} jobs={jobs} reload={reload} />;
    }
    if (waitsForWallet(job)) return <JobAccessPrompt key={job.id} job={job} onChange={reload} />;
    if (job.status === 'waiting_review' && jobModuleProposal(job))
      return <ModuleProposalCard key={job.id} job={job} onChange={reload} />;
    if (jobPlanPreview(job)) return <TurnPlanCard key={job.id} job={job} onChanged={reload} />;
    if (jobId && ['queued', 'running', 'succeeded', 'cancelled'].includes(job.status)) {
      const complete = job.status === 'succeeded';
      const cancelled = job.status === 'cancelled';
      const conversationId = job.progress?.conversation?.id;
      return (
        <div className="background-empty" role="status" key={job.id}>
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
    const conversationId = result?.conversation?.id ?? result?.conversationId;
    const url = result?.publication?.url ?? result?.app?.publishedUrl;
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
            <p className="job-error">{errorText(new ApiError(job.error.message, 500, [], job.error.code))}</p>
          )}
          {job.origin?.channel === 'mcp' && <small>Requested by a connected agent</small>}
        </div>
        <div className="job-actions">
          {job.error && isEntitlementErrorCode(job.error.code) && onOpenSettings && (
            <button className="button primary" onClick={onOpenSettings}>
              Open Plan &amp; Credits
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
          {typeof url === 'string' && url.startsWith('https://') && (
            <a className="button primary" href={url} target="_blank" rel="noopener noreferrer">
              Open <ExternalLink size={14} />
            </a>
          )}
          {['failed', 'waiting_configuration'].includes(job.status) && (
            <button
              className="button secondary"
              disabled={!!busy}
              onClick={() => void act(job.id, () => backgroundApi(`/jobs/${job.id}/retry`, { method: 'POST' }))}
            >
              <RefreshCw size={14} /> Retry
            </button>
          )}
          {['failed', 'waiting_configuration'].includes(job.status) && onReportFailure && (
            <button type="button" className="button secondary" onClick={() => onReportFailure(job)}>
              <Flag size={14} /> Report issue
            </button>
          )}
          {!['succeeded', 'failed', 'cancelled'].includes(job.status) && (
            <button
              className="icon-button"
              aria-label={`Cancel ${job.title}`}
              disabled={!!busy}
              onClick={() => void act(job.id, () => backgroundApi(`/jobs/${job.id}/cancel`, { method: 'POST' }))}
            >
              <Square size={15} />
            </button>
          )}
        </div>
      </article>
    );
  }

  if (initializing && !connected)
    return (
      <section className="background-page">
        <div className="background-empty" role="status">
          <BriandMark thinking size={72} />
          <h2>{receiptId ? 'Save receipt' : jobId ? 'Review this request' : 'Inbox'}</h2>
          <p>Checking your Enbox Wallet session…</p>
        </div>
      </section>
    );
  if (!connected)
    return (
      <section className="background-page">
        <div className="background-empty">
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
    const isDelete = rec ? rec.operation === 'delete' || rec.after === null : false;
    const display = rec && (isObject(rec.after) ? rec.after : isObject(rec.before) ? rec.before : undefined);
    const title = display
      ? String(display.title ?? display.name ?? display.symbol ?? display.label ?? 'Saved item')
      : 'Saved item';
    return (
      <section className="background-page" aria-label="Save receipt">
        <header className="background-heading">
          <div>
            <button className="background-back" onClick={onBack}>
              <ArrowLeft size={15} /> All activity
            </button>
            <h1>Save receipt</h1>
            <p>Review the live record comparison before undoing or restoring this change.</p>
          </div>
        </header>
        {error && (
          <p className="background-error" role="alert">
            {error}
          </p>
        )}
        {receiptLoading && !detail && !receiptMissing && (
          <div className="background-empty" role="status">
            <BriandMark thinking size={72} />
            <p>Loading save receipt…</p>
          </div>
        )}
        {receiptMissing && (
          <div className="background-empty" role="status" data-testid="receipt-unavailable">
            <BriandMark size={72} />
            <h2>Receipt unavailable</h2>
            <p>This save receipt could not be found for the connected wallet account.</p>
            <button className="button secondary" onClick={onBack}>
              Back to Inbox
            </button>
          </div>
        )}
        {rec && live && (
          <article className="capture-review-card" data-testid="receipt-detail">
            <div>
              <span className="background-status">
                {rec.undoneAt ? 'Undone' : isDelete ? 'Removed' : rec.before ? 'Updated' : 'Saved'}
              </span>
              <h2>{title}</h2>
              <p className="field-hint">
                {new Date(rec.createdAt).toLocaleString()}
                {rec.undoneAt ? ` · Undone ${new Date(rec.undoneAt).toLocaleString()}` : ''}
              </p>
              <div
                className="receipt-comparison"
                data-testid="receipt-comparison"
                style={{ display: 'grid', gap: '0.75rem', marginTop: '0.75rem' }}
              >
                <div>
                  <strong>Before this save</strong>
                  {isObject(rec.before) ? (
                    <ul>
                      {summarizeRecordFields(rec.before).map(([k, v]) => (
                        <li key={k}>
                          <code>{k}</code>: {v}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="field-hint">New record (did not exist before).</p>
                  )}
                </div>
                <div>
                  <strong>Saved values</strong>
                  {isObject(rec.after) ? (
                    <ul>
                      {summarizeRecordFields(rec.after).map(([k, v]) => (
                        <li key={k}>
                          <code>{k}</code>: {v}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="field-hint">Record was removed.</p>
                  )}
                </div>
                <div>
                  <strong>Current live record</strong>
                  {live.existsNow && isObject(live.currentData) ? (
                    <ul>
                      {summarizeRecordFields(live.currentData).map(([k, v]) => (
                        <li key={k}>
                          <code>{k}</code>: {v}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="field-hint">Not currently present in this collection.</p>
                  )}
                </div>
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
            <div className="review-actions">
              {live.canUndo && !rec.undoneAt && (
                <button
                  className="button primary"
                  data-testid="receipt-undo-button"
                  disabled={!!busy}
                  onClick={() =>
                    void act(rec.operationId, async () => {
                      await browserBackground.submit(
                        'capture.undo',
                        { operationId: rec.operationId },
                        `undo:${rec.operationId}`,
                      );
                      await loadFocusedReceipt();
                    })
                  }
                >
                  {busy === rec.operationId ? <LoaderCircle size={14} className="spin" /> : null}
                  {isDelete ? 'Confirm restore' : 'Confirm undo'}
                </button>
              )}
              <button className="button secondary" onClick={onBack}>
                Back to Inbox
              </button>
            </div>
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
    (!!jobId || (!reviews.length && !memories.length && !connectorProposals.length));
  return (
    <section className="background-page" aria-label="Background activity">
      <header className="background-heading">
        <div>
          {jobId && (
            <button className="background-back" onClick={onBack}>
              <ArrowLeft size={15} /> All activity
            </button>
          )}
          <h1>{jobId ? 'Your request' : 'Inbox'}</h1>
          {!jobId && <p>Approvals, proactive briefings, routines, and active background work.</p>}
        </div>
      </header>
      {!jobId && (
        <div className="inbox-mode-tabs" role="tablist" aria-label="Inbox sections">
          <button
            type="button"
            role="tab"
            aria-selected={inboxTab === 'activity'}
            className={`inbox-mode-tab${inboxTab === 'activity' ? ' is-active' : ''}`}
            onClick={() => switchInboxTab('activity')}
          >
            Activity
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={inboxTab === 'briefings'}
            className={`inbox-mode-tab${inboxTab === 'briefings' ? ' is-active' : ''}`}
            onClick={() => switchInboxTab('briefings')}
          >
            Briefings &amp; Routines
            {unreadBriefings > 0 && <span className="count alert-pill">{unreadBriefings}</span>}
          </button>
        </div>
      )}
      {!jobId && inboxTab === 'briefings' && (
        <RoutinesPanel ownerDid={ownerDid} connected={connected} onUnreadChange={setUnreadBriefings} />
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
            <p className="background-error" role="alert">
              {error || receiptsError || jobError || reviewError}
            </p>
          )}
          {isInitialLoading && (
            <div className="background-empty" role="status">
              <BriandMark thinking size={72} />
              <p>{jobId ? 'Loading request…' : 'Loading your inbox…'}</p>
            </div>
          )}
          {(reviews.length > 0 || (!jobId && (memories.length > 0 || connectorProposals.length > 0))) && (
            <section className="review-section">
              <h2>Needs your review</h2>
              {reviewRequests(reviews).map(group => (
                <ReviewRequest key={group[0].jobId} reviews={group} onDecided={decided} />
              ))}
              {!jobId &&
                connectorProposals.map(proposal => {
                  const domain = verifiedDomainLabel(proposal.memory.provenance?.verifiedOrigin);
                  const toolName =
                    proposal.memory.provenance?.displayName || proposal.memory.provenance?.clientId || 'Connected tool';
                  return (
                    <article
                      className="capture-review-card"
                      key={proposal.proposalId}
                      data-testid={`inbox-connector-proposal-${proposal.proposalId}`}
                    >
                      <div>
                        <span className="background-status">
                          {domain
                            ? `Suggested memory · ${toolName} (${domain})`
                            : `Suggested memory · ${toolName} (unverified)`}
                        </span>
                        <p>{proposal.memory.content}</p>
                      </div>
                      <div className="review-actions">
                        <button
                          className="button primary"
                          disabled={!!busy}
                          onClick={() =>
                            void act(proposal.proposalId, async () => {
                              await onConfirmConnectorProposal?.(proposal);
                            })
                          }
                        >
                          Confirm
                        </button>
                        <button
                          className="button secondary"
                          disabled={!!busy}
                          onClick={() =>
                            void act(proposal.proposalId, async () => {
                              await onDismissConnectorProposal?.(proposal);
                            })
                          }
                        >
                          Dismiss
                        </button>
                      </div>
                    </article>
                  );
                })}
              {!jobId &&
                memories.map(memory => (
                  <article className="capture-review-card" key={memory.id}>
                    <div>
                      <span className="background-status">Suggested memory</span>
                      <p>{memory.content}</p>
                    </div>
                    <div className="review-actions">
                      <button
                        className="button primary"
                        disabled={!!busy}
                        onClick={() =>
                          void act(memory.id, async () => {
                            await onConfirmMemory?.(memory);
                          })
                        }
                      >
                        Confirm
                      </button>
                      <button
                        className="button secondary"
                        disabled={!!busy}
                        onClick={() =>
                          void act(memory.id, async () => {
                            await onDismissMemory?.(memory);
                          })
                        }
                      >
                        Dismiss
                      </button>
                    </div>
                  </article>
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
              <div className="background-empty">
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
            <details className="legacy-review">
              <summary>Recently saved ({receipts.slice(0, 30).length})</summary>
              <div className="background-job-list">
                {receipts.slice(0, 30).map(receipt => {
                  const isDelete = receipt.operation === 'delete' || receipt.after === null;
                  const display = isObject(receipt.after)
                    ? receipt.after
                    : isObject(receipt.before)
                      ? receipt.before
                      : undefined;
                  return (
                    <article className="background-job" key={receipt.operationId}>
                      <div className="job-description">
                        <h3>
                          {display
                            ? String(display.title ?? display.name ?? display.symbol ?? display.label ?? 'Saved item')
                            : 'Saved item'}
                        </h3>
                        <p>
                          {receipt.undoneAt ? 'Undone' : isDelete ? 'Removed' : receipt.before ? 'Updated' : 'Saved'} ·{' '}
                          {new Date(receipt.createdAt).toLocaleString()}
                        </p>
                      </div>
                      {!receipt.undoneAt && (
                        <button
                          className="button secondary"
                          disabled={!!busy}
                          onClick={() =>
                            void act(receipt.operationId, () =>
                              browserBackground.submit(
                                'capture.undo',
                                { operationId: receipt.operationId },
                                `undo:${receipt.operationId}`,
                              ),
                            )
                          }
                        >
                          {isDelete ? 'Restore' : 'Undo'}
                        </button>
                      )}
                    </article>
                  );
                })}
              </div>
            </details>
          )}
          {!jobId && activityLogJobs.length > 0 && (
            <details className="legacy-review">
              <summary>Activity log ({activityLogJobs.length})</summary>
              <div className="background-job-list">{activityLogJobs.slice(0, 40).map(renderJob)}</div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
