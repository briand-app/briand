import { useState } from 'react';
import { Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { findDirectoryBundle } from './browser-protocols';
import { moduleTitle } from '@briand/shared/module-directory';
import { approveJobAccess, cancelJob, jobPermission, needsRenewal, renewJobAccess, type JobPermission } from './job-access';
import type { ApprovalReason } from './wallet-approval';
import { APP_CACHE_PROTOCOL_URI, APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { errorText } from './ui';

export function JobAccessCard({ permission, busy, onApprove, onDecline }: {
  permission: JobPermission;
  busy: boolean;
  onApprove(): void;
  onDecline(): void;
}) {
  const requester = permission.connectorName || 'Briand';
  const names = permission.modules.map(uri => {
    const bundle = findDirectoryBundle(uri);
    return (bundle ? moduleTitle(bundle) : undefined) || internalWorkspaceBundle(uri)?.label || uri;
  });
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const savingApp = permission.access === 'write' && permission.modules.length === 1 && permission.modules[0] === APPS_PROTOCOL_URI;
  const cachingApp = permission.modules.length === 1 && permission.modules[0] === APP_CACHE_PROTOCOL_URI;
  const purpose = { read: 'read', write: 'read and save', delete: 'read, save and remove' }[permission.access];
  return <article className="background-job access-request" aria-label={`Access request from ${requester}`}>
    <div className="job-state-icon"><Wallet size={18} /></div>
    <div className="job-description">
      <h3>{savingApp ? 'Save this app to your Enbox Node' : cachingApp ? 'Cache outside data for this app' : `Allow access to ${list}`}</h3>
      <p>{savingApp ? `${requester} needs permission to save this app in your Enbox Node.`
        : cachingApp ? `${requester} needs permission to cache refreshed data for this app.`
        : `${requester} needs permission to ${purpose} records in ${list}. Your wallet will ask you to confirm.`}</p>
      <div className="review-actions">
        <button className="button primary" disabled={busy} onClick={onApprove}>{busy ? 'Waiting for your wallet…' : 'Allow access'}</button>
        <button className="button secondary" disabled={busy} onClick={onDecline}>Decline</button>
      </div>
    </div>
  </article>;
}

/** A request that paused because Briand's own access lapsed: renewing asks for nothing new. */
export function RenewAccessCard({ title, busy, onRenew, onCancel }: { title: string; busy: boolean; onRenew(): void; onCancel(): void }) {
  return <article className="background-job access-request" aria-label={`Renew access for ${title}`}>
    <div className="job-state-icon"><Wallet size={18} /></div>
    <div className="job-description">
      <h3>Refresh Briand’s wallet access</h3>
      <p>“{title}” paused because Briand’s wallet access needs a quick refresh. Nothing new is asked.</p>
      <div className="review-actions">
        <button className="button primary" disabled={busy} onClick={onRenew}>{busy ? 'Refreshing…' : 'Refresh and continue'}</button>
        <button className="button secondary" disabled={busy} onClick={onCancel}>Cancel request</button>
      </div>
    </div>
  </article>;
}

/** Whether a job is waiting on the wallet in a way the owner can resolve from here. */
export const waitsForWallet = (job: BackgroundJob) => !!jobPermission(job) || needsRenewal(job);

/** A job's wallet-access request with its own progress and errors, for the chat and the Inbox. */
export function JobAccessPrompt({ job, reason, onChange }: { job: BackgroundJob; reason?: ApprovalReason; onChange(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const permission = jobPermission(job);
  if (!permission && !needsRenewal(job)) return null;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await work(); onChange(); } catch (problem) { setError(errorText(problem)); } finally { setBusy(false); }
  };
  return <div className="access-prompt">
    {permission ? <JobAccessCard permission={permission} busy={busy} onApprove={() => void run(() => approveJobAccess(job, reason))} onDecline={() => void run(() => cancelJob(job.id))}/>
      : <RenewAccessCard title={job.title} busy={busy} onRenew={() => void run(() => renewJobAccess(job, reason))} onCancel={() => void run(() => cancelJob(job.id))}/>}
    {error && <p className="background-error" role="alert">{error}</p>}
  </div>;
}
