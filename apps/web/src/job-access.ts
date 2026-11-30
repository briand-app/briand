import { isConnectDeniedError } from '@enbox/auth';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord, type ModuleAccess } from '@briand/shared/record-schema';
import { backgroundApi, browserBackground } from './background-client';
import { browserData } from './enbox-client';
import { withApprovalReason, type ApprovalReason } from './wallet-approval';

/** What the SDK throws when the person closes its connect dialog. */
const CONNECT_CANCELLED = '[@enbox/browser] Connect cancelled.';

export interface JobPermission {
  modules: string[];
  access: ModuleAccess;
  connectorName?: string;
}

export function jobPermission(job: BackgroundJob): JobPermission | undefined {
  if (job.status !== 'waiting_permission' || !isRecord(job.result)) return;
  const request = job.result.permissionRequest;
  if (!isRecord(request) || !Array.isArray(request.modules) || !request.modules.length) return;
  if (!request.modules.every((module): module is string => typeof module === 'string' && module.startsWith('https://'))) return;
  if (request.access !== undefined && request.access !== 'read' && request.access !== 'write' && request.access !== 'delete') return;
  if (job.origin?.channel === 'mcp' && (typeof request.connectorName !== 'string' || !request.connectorName.trim() || !request.access)) return;
  return {
    modules: [...new Set(request.modules)],
    access: request.access ?? 'write',
    connectorName: typeof request.connectorName === 'string' ? request.connectorName : undefined,
  };
}

/**
 * A job that stopped because Briand's own wallet access lapsed (expired, or not yet handed to
 * the background worker), rather than for a specific collection: renewing it is the whole fix.
 */
export function needsRenewal(job: BackgroundJob): boolean {
  return job.status === 'waiting_permission' && !(isRecord(job.result) && 'permissionRequest' in job.result);
}

/** Renews this browser's wallet access if it lapsed, hands it to the worker, and resumes the job. */
export async function renewJobAccess(job: BackgroundJob, reason?: ApprovalReason): Promise<BackgroundJob> {
  const owner = browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet to continue this request.');
  try {
    await withApprovalReason(reason ?? { purpose: `Continue “${job.title}”.` }, async () => {
      if (!['active', 'expiring-soon'].includes(browserData.getSnapshot().connection ?? '')) await browserData.renew();
      await browserBackground.sync();
    });
  } catch (error) {
    if (isConnectDeniedError(error) || (error instanceof Error && error.message === CONNECT_CANCELLED)) throw new Error('Access was not refreshed, so the request is still paused.');
    throw error;
  }
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  return (await backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' })).job;
}

export async function cancelJob(jobId: string): Promise<BackgroundJob> {
  const reply = await backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
  return reply.job;
}

export async function approveJobAccess(job: BackgroundJob, reason?: ApprovalReason): Promise<BackgroundJob> {
  const permission = jobPermission(job);
  if (!permission) throw new Error('This access request is no longer available.');
  const owner = browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet to review this request.');
  try {
    const why = reason ?? (permission.connectorName ? { purpose: `${permission.connectorName} asked to use this through Briand.` } : undefined);
    await withApprovalReason(why, () => browserBackground.authorize(permission.modules, true, permission.access));
  } catch (error) {
    // The SDK returns a typed denial from the wallet and a plain error when
    // the user closes its local connect dialog. A transport error is retryable.
    if (browserData.getSnapshot().did === owner &&
      (isConnectDeniedError(error) || (error instanceof Error && error.message === CONNECT_CANCELLED))) {
      return cancelJob(job.id);
    }
    throw error;
  }
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  const reply = await backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(job.id)}/authorize`, {
    method: 'POST', body: JSON.stringify({ modules: permission.modules, access: permission.access }),
  });
  return reply.job;
}
