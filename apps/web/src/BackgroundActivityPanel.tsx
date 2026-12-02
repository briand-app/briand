import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, Check, Clock, ExternalLink, Flag, LoaderCircle, RefreshCw, Square } from 'lucide-react';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import type { BackgroundJob, BackgroundJobStatus } from '@briand/shared/background-jobs';
import { ApiError, type Memory } from './api';
import { backgroundApi, browserBackground } from './background-client';
import { useBackgroundJobs } from './use-background-jobs';
import { JobAccessPrompt, waitsForWallet } from './JobAccessCard';
import { ReviewRequest, reviewRequests, useReviews } from './ReviewRequest';
import { AppBuildCard } from './ContextApp';
import { watchChanges } from './change-stream';
import { BriandMark } from './BriandMark';
import { jobStep } from './job-progress';
import { errorText, isEntitlementErrorCode } from './ui';
import './background-workspace.css';

const labels: Record<BackgroundJobStatus, string> = { queued: 'Queued', running: 'Working', waiting_permission: 'Wallet access needed', waiting_review: 'Needs review', waiting_configuration: 'Service setup needed', succeeded: 'Done', failed: 'Needs attention', cancelled: 'Cancelled' };
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const stageLabel = (stage: string) => stage.replace(/[_.-]/g, ' ').replace(/^./, char => char.toUpperCase());
export default function BackgroundActivityPanel({ initializing = false, connected, ownerDid, onConnect, onBack, onApps, onOpenSettings, onConversation, onReportFailure, memories = [], onConfirmMemory, onDismissMemory, legacy, legacyOpen, jobId }: {
  initializing?: boolean; connected: boolean; ownerDid?: string; onConnect(): void; onBack(): void; onApps(): void; onOpenSettings?(): void; onConversation(id: string): void;
  onReportFailure?(job: BackgroundJob): void;
  /** Suggested memories awaiting a decision. */ memories?: Memory[]; onConfirmMemory?(memory: Memory): Promise<void>; onDismissMemory?(memory: Memory): Promise<void>; legacy?: ReactNode; legacyOpen?: boolean; jobId?: string;
}) {
  const { jobs, error: jobError, loading: loadingJobs, reload } = useBackgroundJobs(ownerDid, connected, jobId);
  const { reviews: allReviews, error: reviewError, loading: loadingReviews, refresh: refreshReviews } = useReviews(ownerDid, connected);
  const reviews = jobId ? allReviews.filter(review => review.jobId === jobId) : allReviews;
  const [error, setError] = useState('');
  const [receipts, setReceipts] = useState<CaptureReceipt[]>([]);
  const [busy, setBusy] = useState('');
  // Opens automatically when items arrive and stays open while the user works through them.
  const [legacyExpanded, setLegacyExpanded] = useState(!!legacyOpen);
  useEffect(() => { if (legacyOpen) setLegacyExpanded(true); }, [legacyOpen]);
  const refresh = useCallback(async () => {
    if (!connected || jobId) return;
    try { setReceipts((await backgroundApi<{ receipts: CaptureReceipt[] }>('/receipts')).receipts); }
    catch (error) { setError(errorText(error)); }
  }, [connected, ownerDid, jobId]);
  // Read again only when the Gateway says a receipt was written.
  useEffect(() => {
    void refresh();
    return connected && ownerDid ? watchChanges(ownerDid, 'receipts', () => void refresh()) : undefined;
  }, [refresh, connected, ownerDid]);
  const act = async (key: string, work: () => Promise<unknown>) => { setBusy(key); setError(''); try { await work(); reload(); await refresh(); } catch (error) { setError(errorText(error)); } finally { setBusy(''); } };
  const decided = () => { reload(); void refreshReviews(); };
  // A save waiting on its records shows once, as those records under "Needs your review".
  const waiting = (job: BackgroundJob) => (job.status === 'waiting_permission' || job.status === 'waiting_review') && !reviews.some(review => review.jobId === job.id);
  const actionable = jobId ? [] : jobs.filter(waiting);
  const isPlumbingJob = (job: BackgroundJob) =>
    ['assistant.turn', 'capture.records', 'apps.suggest', 'memory.dream'].includes(job.kind)
    && (job.status === 'succeeded' || job.status === 'cancelled');
  const recentAll = jobId ? jobs : jobs.filter(job => job.status !== 'waiting_permission' && job.status !== 'waiting_review');
  const recentVisible = jobId ? recentAll : recentAll.filter(job => !isPlumbingJob(job));
  const activityLogJobs = jobId ? [] : recentAll.filter(isPlumbingJob);

  function renderJob(job: BackgroundJob) {
      // An app waiting on you gets the same card as in its chat: its question, sharing choice or wallet step.
      if (ownerDid && (job.kind === 'apps.build' || job.kind === 'apps.publish') && (jobId || job.status.startsWith('waiting_'))) {
        return <AppBuildCard key={job.id} owner={ownerDid} jobId={job.id} jobs={jobs} reload={reload}/>;
      }
      if (waitsForWallet(job)) return <JobAccessPrompt key={job.id} job={job} onChange={reload}/>;
      if (jobId && ['queued', 'running', 'succeeded', 'cancelled'].includes(job.status)) {
        const complete = job.status === 'succeeded';
        const cancelled = job.status === 'cancelled';
        const conversationId = job.progress?.conversation?.id;
        return <div className="background-empty" role="status" key={job.id}>
          {complete ? <Check size={24} /> : cancelled ? <Square size={20} /> : <LoaderCircle className="spin" size={24} />}
          <h2>{complete ? 'Request complete' : cancelled ? 'Request cancelled' : 'Working on your request…'}</h2>
          {job.origin?.channel === 'mcp' && !cancelled && <p>{complete ? 'Return to your chat for the result.' : 'You can return to your chat.'}</p>}
          {typeof conversationId === 'string' && <button className="button secondary" onClick={() => onConversation(conversationId)}>Open conversation</button>}
        </div>;
      }
      const result = job.result as any;
      const conversationId = result?.conversation?.id ?? result?.conversationId;
      const url = result?.publication?.url ?? result?.app?.publishedUrl;
      return <article className={`background-job status-${job.status}`} key={job.id}><div className="job-state-icon">{job.status === 'running' ? <LoaderCircle className="spin" size={19}/> : job.status === 'succeeded' ? <Check size={19}/> : <Clock size={19}/>}</div><div className="job-description"><h3>{job.title}</h3><p><span>{labels[job.status]}</span>{job.status === 'running' && job.stage && job.stage !== 'running' && <> · {jobStep(job) ?? stageLabel(job.stage)}</>} · {new Date(job.createdAt).toLocaleString()}</p>{job.error && <p className="job-error">{errorText(new ApiError(job.error.message, 500, [], job.error.code))}</p>}{job.origin?.channel === 'mcp' && <small>Requested by a connected agent</small>}</div><div className="job-actions">{job.error && isEntitlementErrorCode(job.error.code) && onOpenSettings && <button className="button primary" onClick={onOpenSettings}>Open Plan &amp; Credits</button>}{typeof conversationId === 'string' && <button className="button secondary" onClick={() => onConversation(conversationId)}>Open conversation</button>}{result?.app && <button className="button secondary" onClick={onApps}>View app</button>}{typeof url === 'string' && url.startsWith('https://') && <a className="button primary" href={url} target="_blank" rel="noopener noreferrer">Open <ExternalLink size={14}/></a>}{['failed', 'waiting_configuration'].includes(job.status) && <button className="button secondary" disabled={!!busy} onClick={() => void act(job.id, () => backgroundApi(`/jobs/${job.id}/retry`, { method: 'POST' }))}><RefreshCw size={14}/> Retry</button>}{['failed', 'waiting_configuration'].includes(job.status) && onReportFailure && <button type="button" className="button secondary" onClick={() => onReportFailure(job)}><Flag size={14}/> Report issue</button>}{!['succeeded', 'failed', 'cancelled'].includes(job.status) && <button className="icon-button" aria-label={`Cancel ${job.title}`} disabled={!!busy} onClick={() => void act(job.id, () => backgroundApi(`/jobs/${job.id}/cancel`, { method: 'POST' }))}><Square size={15}/></button>}</div></article>;
  }

  if (initializing && !connected) return <section className="background-page"><div className="background-empty" role="status"><BriandMark thinking size={72}/><h2>{jobId ? 'Review this request' : 'Inbox'}</h2><p>Checking your Enbox Wallet session…</p></div></section>;
  if (!connected) return <section className="background-page"><div className="background-empty"><BriandMark className="lively" size={84}/><h2>{jobId ? 'Review this request' : 'Inbox'}</h2><p>{jobId ? 'Connect the wallet used for this request.' : 'Connect your wallet to see approvals and progress on your requests.'}</p><button className="button primary" onClick={onConnect}>Connect wallet</button></div></section>;
  const isInitialLoading = (loadingJobs || loadingReviews) && !jobs.length && !reviews.length && !jobError && !reviewError;
  // "Caught up" only when nothing anywhere on this page is waiting for you.
  const showEmpty = !isInitialLoading && !actionable.length && !recentVisible.length && !jobError && (!!jobId || !reviews.length && !memories.length && !legacyOpen);
  return <section className="background-page" aria-label="Background activity"><header className="background-heading"><div>{jobId && <button className="background-back" onClick={onBack}><ArrowLeft size={15}/> All activity</button>}<h1>{jobId ? 'Your request' : 'Inbox'}</h1>{!jobId && <p>Approvals, items to review, and active background work.</p>}</div></header>
    {(error || jobError || reviewError) && <p className="background-error" role="alert">{error || jobError || reviewError}</p>}
    {isInitialLoading && <div className="background-empty" role="status"><BriandMark thinking size={72}/><p>{jobId ? 'Loading request…' : 'Loading your inbox…'}</p></div>}
    {(reviews.length > 0 || !jobId && memories.length > 0) && <section className="review-section"><h2>Needs your review</h2>{reviewRequests(reviews).map(group => <ReviewRequest key={group[0].jobId} reviews={group} onDecided={decided}/>)}{!jobId && memories.map(memory => <article className="capture-review-card" key={memory.id}><div><span className="background-status">Suggested memory</span><p>{memory.content}</p></div><div className="review-actions"><button className="button primary" disabled={!!busy} onClick={() => void act(memory.id, async () => { await onConfirmMemory?.(memory); })}>Confirm</button><button className="button secondary" disabled={!!busy} onClick={() => void act(memory.id, async () => { await onDismissMemory?.(memory); })}>Dismiss</button></div></article>)}</section>}
    {!jobId && actionable.length > 0 && <section className="activity-grouping"><h2>Waiting for you</h2><div className="background-job-list">{actionable.map(renderJob)}</div></section>}
    <section className="activity-grouping" hidden={!recentVisible.length && !showEmpty}>
      {!jobId && recentVisible.length > 0 && <h2>Recent activity</h2>}
      {showEmpty && <div className="background-empty">{jobId ? <BriandMark thinking size={72}/> : <BriandMark mood="happy" size={84}/>}<p role="status">{jobId ? 'Loading request…' : 'You’re all caught up. Saves, approvals, and app builds will appear here.'}</p></div>}
      <div className="background-job-list">{recentVisible.map(renderJob)}</div>
    </section>
    {receipts.length > 0 && <details className="legacy-review"><summary>Recently saved ({receipts.slice(0, 30).length})</summary><div className="background-job-list">{receipts.slice(0, 30).map(receipt => {
      const isDelete = receipt.operation === 'delete' || receipt.after === null;
      const display = isObject(receipt.after) ? receipt.after : isObject(receipt.before) ? receipt.before : undefined;
      return <article className="background-job" key={receipt.operationId}><div className="job-description"><h3>{display ? String(display.title ?? display.name ?? display.symbol ?? display.label ?? 'Saved item') : 'Saved item'}</h3><p>{receipt.undoneAt ? 'Undone' : isDelete ? 'Removed' : receipt.before ? 'Updated' : 'Saved'} · {new Date(receipt.createdAt).toLocaleString()}</p></div>{!receipt.undoneAt && <button className="button secondary" disabled={!!busy} onClick={() => void act(receipt.operationId, () => browserBackground.submit('capture.undo', { operationId: receipt.operationId }, `undo:${receipt.operationId}`))}>{isDelete ? 'Restore' : 'Undo'}</button>}</article>;
    })}</div></details>}
    {!jobId && activityLogJobs.length > 0 && <details className="legacy-review"><summary>Activity log ({activityLogJobs.length})</summary><div className="background-job-list">{activityLogJobs.slice(0, 40).map(renderJob)}</div></details>}
    {!jobId && legacy && legacyOpen && <details className="legacy-review" open={legacyExpanded} onToggle={event => setLegacyExpanded(event.currentTarget.open)}><summary>From connected tools and earlier sessions</summary>{legacy}</details>}
  </section>;
}
