import { useState } from 'react';
import { Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { findDirectoryBundle } from '../browser-protocols';
import { moduleTitle } from '@briand/shared/module-directory';
import { stopWaitingMediaOrder } from '../background-client';
import { mediaStopTargetForJob } from '../chat/media-helpers';
import {
  approveJobAccess,
  cancelJob,
  jobPermission,
  needsRenewal,
  renewJobAccess,
  type JobPermission,
} from '../job-access';
import type { ApprovalReason } from '../wallet-approval';
import { getActiveBriandProtocolUri, getActiveInternalWorkspaceBundle } from '../confidential/vault';
import { errorText } from '../shared/ui';

export function JobAccessCard({
  permission,
  busy,
  onApprove,
  onDecline,
  declineLabel = 'Cancel',
  declineHint,
}: {
  permission: JobPermission;
  busy: boolean;
  onApprove(): void;
  onDecline(): void;
  declineLabel?: string;
  declineHint?: string;
}) {
  const requester = permission.connectorName || 'Briand';
  const nameOf = (uri: string) => {
    const bundle = findDirectoryBundle(uri);
    return (bundle ? moduleTitle(bundle) : undefined) || getActiveInternalWorkspaceBundle(uri)?.label || uri;
  };
  const joinList = (items: string[]) =>
    items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '');
  const names = permission.modules.map(nameOf);
  const list = joinList(names);
  const savingApp =
    permission.access === 'write' &&
    permission.modules.length === 1 &&
    permission.modules[0] === getActiveBriandProtocolUri();
  const verbFor = (level: 'read' | 'write' | 'delete') =>
    ({ read: 'read', write: 'read and save', delete: 'read, save and remove' })[level];
  const description = (() => {
    if (savingApp) return `${requester} needs wallet permission to save this app.`;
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
        <h3>{savingApp ? 'Save this app to your wallet' : `Allow access to ${list}`}</h3>
        <p>{description}</p>
        <div className="review-actions">
          <button className="button primary" disabled={busy} onClick={onApprove}>
            {busy ? 'Waiting for your wallet…' : 'Allow access'}
          </button>
          <button className="button secondary" disabled={busy} onClick={onDecline}>
            {declineLabel}
          </button>
        </div>
        {declineHint && <p className="field-hint">{declineHint}</p>}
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
  cancelLabel = 'Cancel request',
  cancelHint,
}: {
  title: string;
  busy: boolean;
  onRenew(): void;
  onCancel(): void;
  cancelLabel?: string;
  cancelHint?: string;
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
            {cancelLabel}
          </button>
        </div>
        {cancelHint && <p className="field-hint">{cancelHint}</p>}
      </div>
    </article>
  );
}

const MEDIA_STOP_WAITING_HINT =
  'Stop waiting stops waiting in chat; if the request was already sent to the provider, it may still count against your weekly allowance.';

/**
 * Routes cancel for `media.generate` jobs through `stop-waiting` (so upstream cancellation,
 * placeholder abandonment, and active-pointer cleanup run atomically and reconciliation will not
 * respawn the job) while preserving `/jobs/:id/cancel` for all other job kinds.
 */
export async function cancelOrStopJob(
  job: BackgroundJob,
  deps: {
    cancelJobFn?: typeof cancelJob;
    stopWaitingFn?: typeof stopWaitingMediaOrder;
  } = {},
): Promise<unknown> {
  const mediaTarget = mediaStopTargetForJob(job);
  if (mediaTarget) {
    return (deps.stopWaitingFn ?? stopWaitingMediaOrder)(mediaTarget.purchaseId, {
      ...(mediaTarget.conversationId ? { conversationId: mediaTarget.conversationId } : {}),
      ...(mediaTarget.assistantMessageRecordId
        ? { assistantMessageRecordId: mediaTarget.assistantMessageRecordId }
        : {}),
    });
  }
  return (deps.cancelJobFn ?? cancelJob)(job.id);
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
  if (!permission && !needsRenewal(job)) return null;
  const isMediaOrderJob = Boolean(mediaStopTargetForJob(job));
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
          declineLabel={isMediaOrderJob ? 'Stop waiting' : undefined}
          declineHint={isMediaOrderJob ? MEDIA_STOP_WAITING_HINT : undefined}
          onApprove={() => void run(() => approveJobAccess(job, reason))}
          onDecline={() => void run(() => cancelOrStopJob(job))}
        />
      ) : (
        <RenewAccessCard
          title={job.title}
          busy={busy}
          cancelLabel={isMediaOrderJob ? 'Stop waiting' : undefined}
          cancelHint={isMediaOrderJob ? MEDIA_STOP_WAITING_HINT : undefined}
          onRenew={() => void run(() => renewJobAccess(job, reason))}
          onCancel={() => void run(() => cancelOrStopJob(job))}
        />
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
