import { useState } from 'react';
import { Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { findDirectoryBundle } from '../browser-protocols';
import { moduleTitle } from '@briand/shared/module-directory';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import {
  approveJobAccess,
  cancelJob,
  jobPermission,
  needsRenewal,
  renewJobAccess,
  type JobPermission,
} from '../job-access';
import type { ApprovalReason } from '../wallet-approval';
import { APP_CACHE_PROTOCOL_URI, APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { errorText } from '../shared/ui';

export function JobAccessCard({
  permission,
  busy,
  labelForUri,
  onApprove,
  onDecline,
}: {
  permission: JobPermission;
  busy: boolean;
  labelForUri?: Record<string, string>;
  onApprove(): void;
  onDecline(): void;
}) {
  const requester = permission.connectorName || 'Briand';
  const nameOf = (uri: string) => {
    if (labelForUri?.[uri]) return labelForUri[uri];
    const bundle = findDirectoryBundle(uri);
    return (bundle ? moduleTitle(bundle) : undefined) || internalWorkspaceBundle(uri)?.label || uri;
  };
  const joinList = (items: string[]) =>
    items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '');
  const names = permission.modules.map(nameOf);
  const list = joinList(names);
  const savingApp =
    permission.access === 'write' && permission.modules.length === 1 && permission.modules[0] === APPS_PROTOCOL_URI;
  const cachingApp = permission.modules.length === 1 && permission.modules[0] === APP_CACHE_PROTOCOL_URI;
  const verbFor = (level: 'read' | 'write' | 'delete') =>
    ({ read: 'read', write: 'read and save', delete: 'read, save and remove' })[level];
  const description = (() => {
    if (savingApp) return `${requester} needs wallet permission to save this app.`;
    if (cachingApp) return `${requester} needs wallet permission to cache refreshed data for this app.`;
    if (permission.moduleAccess) {
      const parts = (['delete', 'write', 'read'] as const)
        .map(level => {
          const mods = permission.modules.filter(
            uri => (permission.moduleAccess?.[uri] ?? permission.access) === level,
          );
          return mods.length ? `${verbFor(level)} ${joinList(mods.map(nameOf))}` : '';
        })
        .filter(Boolean);
      return `${requester} needs wallet permission to ${joinList(parts)}.`;
    }
    return `${requester} needs wallet permission to ${verbFor(permission.access)} ${list}.`;
  })();
  return (
    <article className="background-job access-request" aria-label={`Access request from ${requester}`}>
      <div className="job-state-icon">
        <Wallet size={18} />
      </div>
      <div className="job-description">
        <h3>
          {savingApp
            ? 'Save this app to your wallet'
            : cachingApp
              ? 'Cache outside data for this app'
              : `Allow access to ${list}`}
        </h3>
        <p>{description}</p>
        <div className="review-actions">
          <button className="button primary" disabled={busy} onClick={onApprove}>
            {busy ? 'Waiting for your wallet…' : 'Allow access'}
          </button>
          <button className="button secondary" disabled={busy} onClick={onDecline}>
            Cancel
          </button>
        </div>
      </div>
    </article>
  );
}

/** A request that paused because Briand's own access lapsed: renewing asks for nothing new. */
export function RenewAccessCard({
  title,
  busy,
  onRenew,
  onCancel,
}: {
  title: string;
  busy: boolean;
  onRenew(): void;
  onCancel(): void;
}) {
  return (
    <article className="background-job access-request" aria-label={`Renew access for ${title}`}>
      <div className="job-state-icon">
        <Wallet size={18} />
      </div>
      <div className="job-description">
        <h3>Refresh Briand’s wallet access</h3>
        <p>“{title}” paused because Briand’s wallet access needs a quick refresh. Nothing new is asked.</p>
        <div className="review-actions">
          <button className="button primary" disabled={busy} onClick={onRenew}>
            {busy ? 'Refreshing…' : 'Refresh and continue'}
          </button>
          <button className="button secondary" disabled={busy} onClick={onCancel}>
            Cancel request
          </button>
        </div>
      </div>
    </article>
  );
}

/** Whether a job is waiting on the wallet in a way the owner can resolve from here. */
export const waitsForWallet = (job: BackgroundJob) => !!jobPermission(job) || needsRenewal(job);

/** A job's wallet-access request with its own progress and errors, for the chat and the Inbox. */
export function JobAccessPrompt({
  job,
  reason,
  onChange,
}: {
  job: BackgroundJob;
  reason?: ApprovalReason;
  onChange(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const permission = jobPermission(job);
  const proposal = jobModuleProposal(job);
  const labelForUri = proposal ? { [proposal.moduleUri]: proposal.title } : undefined;
  if (!permission && !needsRenewal(job)) return null;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await work();
      onChange();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="access-prompt">
      {permission ? (
        <JobAccessCard
          permission={permission}
          busy={busy}
          labelForUri={labelForUri}
          onApprove={() => void run(() => approveJobAccess(job, reason))}
          onDecline={() => void run(() => cancelJob(job.id))}
        />
      ) : (
        <RenewAccessCard
          title={job.title}
          busy={busy}
          onRenew={() => void run(() => renewJobAccess(job, reason))}
          onCancel={() => void run(() => cancelJob(job.id))}
        />
      )}
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
