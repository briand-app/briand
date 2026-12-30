import {
  getBackgroundDataOperationMeta,
  type BackgroundDataOperation,
  type BackgroundDataResult,
} from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { findModule } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { isRecord } from '@briand/shared/record-schema';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError, type JobExecutionContext } from '../background-job-runner.js';
import { EntitlementError } from '../http-error.js';
import { BackgroundJobError } from '../jobs/index.js';
import type { BackgroundWorkspace } from './service.js';
import type { WorkspaceAccess } from './types.js';

/** Wallet operations this slow are logged, so a slow spell names its cause. */
const SLOW_DATA_MS = 2000;
export const UNATTENDED_WAKE_WRITE_MESSAGE =
  'This action requires your browser wallet session. Open private.briand.app to sync conversations, build apps, or approve direct writes.';

export async function executeWorkspaceData(
  host: BackgroundWorkspace,
  owner: string,
  request: BackgroundDataOperation,
  context?: JobExecutionContext,
): Promise<BackgroundDataResult> {
  const origin = context?.lease.job.origin;
  const isFileOp =
    request.operation === 'write-file' ||
    request.operation === 'promote-attachment-to-file' ||
    request.operation === 'read-file';
  const isNotebookOp = request.operation === 'notebook-read' || request.operation === 'notebook-write';
  const effectiveModule =
    'module' in request
      ? request.module
      : isFileOp
        ? FILES_PROTOCOL_URI
        : isNotebookOp
          ? NOTEBOOK_PROTOCOL_URI
          : undefined;
  const domainModule = effectiveModule && !isReservedModule(effectiveModule) ? effectiveModule : undefined;
  const saving = context?.savingRecords || context?.lease.job.kind === 'capture.records';
  const opKind = getBackgroundDataOperationMeta(request).kind;
  const access: WorkspaceAccess | 'delete' =
    request.operation === 'check-access'
      ? request.access
      : opKind === 'delete'
        ? 'delete'
        : opKind === 'write' || saving
          ? 'write'
          : 'read';
  const checkActive = () => {
    context?.assertActive();
    if (
      origin?.channel === 'mcp' &&
      domainModule &&
      ['capture.records', 'module.access', 'apps.build'].includes(context!.lease.job.kind)
    ) {
      host.requireConnectorAccess(owner, origin, domainModule, access === 'read' ? 'read' : 'write');
    }
  };
  checkActive();
  const started = Date.now();
  try {
    return await host.coordinator.executeBackgroundData(
      owner,
      context ? { ...request, sourceJobId: context.lease.job.id } : request,
      context
        ? {
            signal: context.signal,
            assertActive: checkActive,
            expiresAt: () => context.lease.expiresAt,
          }
        : {},
    );
  } catch (error) {
    if (error instanceof EntitlementError) throw error;
    if ((error as { code?: unknown })?.code === 'UNATTENDED_WRITE_FORBIDDEN') {
      if (context) throw new JobExecutionError('UNATTENDED_WAKE_READ_ONLY', UNATTENDED_WAKE_WRITE_MESSAGE, false);
      throw new BackgroundJobError(UNATTENDED_WAKE_WRITE_MESSAGE, 'UNATTENDED_WAKE_READ_ONLY', 403);
    }
    if (context && effectiveModule && [401, 403].includes((error as { status?: number }).status ?? 0)) {
      let module = effectiveModule;
      const appStorage = effectiveModule === APPS_PROTOCOL_URI && context.lease.job.kind.startsWith('apps.');
      if (origin?.channel === 'mcp' && !domainModule && !appStorage) {
        const input = context.lease.input;
        const target =
          isRecord(input) && (input.module ?? (Array.isArray(input.candidates) && input.candidates[0]?.module));
        if (typeof target !== 'string' || !findModule(target)) throw error;
        module = target;
      }
      const requester = origin?.channel === 'mcp' ? host.connector(owner, origin, module).name : undefined;
      const connectorName = requester && appStorage ? `Briand (for ${requester})` : requester;
      let requested = access;
      if (
        access === 'read' &&
        domainModule &&
        origin?.channel !== 'mcp' &&
        context.lease.job.kind === 'assistant.turn'
      ) {
        const policy = await host.capture.policies(owner, context).then(
          rows => rows.find(row => row.module === module),
          () => undefined,
        );
        if (policy?.mode !== 'disabled') requested = 'write';
      }
      throw new JobWaitError(
        'waiting_permission',
        'BACKGROUND_PERMISSION_REQUIRED',
        'Allow this module in your wallet to continue.',
        { permissionRequest: { modules: [module], access: requested, ...(connectorName ? { connectorName } : {}) } },
      );
    }
    throw error;
  } finally {
    const ms = Date.now() - started;
    if (ms >= SLOW_DATA_MS)
      console.warn(
        JSON.stringify({
          event: 'slow_background_data',
          operation: request.operation,
          ...('module' in request ? { module: request.module } : {}),
          ...('path' in request ? { path: request.path } : {}),
          ms,
          job: context?.lease.job.kind,
        }),
      );
  }
}

export async function authorizeWorkspaceJob(
  host: BackgroundWorkspace,
  owner: string,
  id: string,
  modules: string[],
  access: WorkspaceAccess | 'delete',
  moduleAccess?: Record<string, WorkspaceAccess | 'delete'>,
) {
  const expected = JSON.stringify([...modules].sort());
  const effectiveMap = (pending: Record<string, unknown>): Record<string, WorkspaceAccess | 'delete'> | undefined => {
    if (!isRecord(pending.moduleAccess)) return undefined;
    const out: Record<string, WorkspaceAccess | 'delete'> = {};
    for (const uri of modules) {
      const val = pending.moduleAccess[uri];
      if (val !== 'read' && val !== 'write' && val !== 'delete') return undefined;
      out[uri] = val;
    }
    return out;
  };
  const waiting = () => {
    const job = host.coordinator.jobs.get(owner, id);
    const pending = isRecord(job.result) ? job.result.permissionRequest : undefined;
    if (
      job.status !== 'waiting_permission' ||
      !isRecord(pending) ||
      (pending.access ?? 'write') !== access ||
      !Array.isArray(pending.modules) ||
      JSON.stringify([...pending.modules].sort()) !== expected
    ) {
      throw new BackgroundJobError(
        'This permission request has changed. Open its current status.',
        'REQUEST_CHANGED',
        409,
      );
    }
    const pendingMap = effectiveMap(pending);
    if (pendingMap && moduleAccess) {
      for (const uri of modules) {
        if (moduleAccess[uri] !== pendingMap[uri]) {
          throw new BackgroundJobError(
            'This permission request has changed. Open its current status.',
            'REQUEST_CHANGED',
            409,
          );
        }
      }
    }
    return { job, pendingMap };
  };
  const { pendingMap } = waiting();
  const verified = await Promise.all(
    modules.map(module =>
      host.data(owner, { operation: 'check-access', module, access: pendingMap?.[module] ?? access }),
    ),
  );
  if (verified.some(result => !result.ready))
    throw new BackgroundJobError('Wallet access is still required.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
  const { job, pendingMap: currentMap } = waiting();
  const origin = job.origin;
  if (origin?.channel === 'mcp') {
    const appStorage = job.kind.startsWith('apps.') && modules.length === 1 && modules[0] === APPS_PROTOCOL_URI;
    const hasDelete =
      access === 'delete' || (currentMap ? Object.values(currentMap).some(level => level === 'delete') : false);
    if (hasDelete || (!appStorage && modules.some(isReservedModule)))
      throw new BackgroundJobError('This connector cannot request that permission.', 'INVALID_PERMISSION', 403);
    host.connector(owner, origin, modules[0]);
    const lineage = origin.lineageGeneration ?? origin.grantGeneration!;
    if (!appStorage) {
      if (currentMap) {
        const readModules = modules.filter(uri => currentMap[uri] === 'read');
        const writeModules = modules.filter(uri => currentMap[uri] === 'write');
        if (readModules.length)
          await host.connectorAccess!.approveConnectorModules(owner, origin.actorId, lineage, readModules, 'read');
        if (writeModules.length)
          await host.connectorAccess!.approveConnectorModules(owner, origin.actorId, lineage, writeModules, 'write');
      } else {
        await host.connectorAccess!.approveConnectorModules(
          owner,
          origin.actorId,
          lineage,
          modules,
          access as WorkspaceAccess,
        );
      }
    }
  }
  const resumed = host.coordinator.jobs.resume(owner, id);
  host.coordinator.jobRunner.tick();
  return resumed;
}

export async function disableWorkspace(host: BackgroundWorkspace, owner: string): Promise<void> {
  host.capture.invalidateListing(owner);
  host.semanticIndex?.evictOwner(owner);
  host.coordinator.jobs.disableSchedules(owner);
  for (const job of host.coordinator.jobs.list(owner, { activeOnly: true, limit: 100 }))
    host.coordinator.jobRunner.cancel(owner, job.id);
}
