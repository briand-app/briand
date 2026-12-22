import type { BackgroundJobKind } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type BackgroundJobHandler,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { validateCaptureInput } from '../capture/index.js';
import { EntitlementError } from '../entitlement-ledger.js';
import { InferenceError } from '../inference.js';
import { validateAppBuild } from '../microapps/index.js';
import { isExplicitSaveRequest, isExplicitUpdateRequest } from '../record-requests.js';
import * as workspaceApps from './apps.js';
import { requestedModule, type WorkspaceHost } from './types.js';

export function registerWrappedJobHandler(
  host: WorkspaceHost,
  kind: BackgroundJobKind,
  handler: BackgroundJobHandler,
): void {
  host.coordinator.jobRunner.register(kind, async (input, context) => {
    try {
      if (kind.startsWith('apps.') && context.lease.job.origin?.channel === 'mcp') {
        const actor = context.lease.job.origin;
        const leaseActive = context.assertActive;
        context = {
          ...context,
          assertActive: () => {
            leaseActive();
            host.connector(context.lease.ownerDid, actor, APPS_PROTOCOL_URI);
          },
        };
        context.assertActive();
      }
      return await handler(input, context);
    } catch (error) {
      if (error instanceof JobWaitError || error instanceof JobExecutionError) throw error;
      if (error instanceof EntitlementError) throw new JobExecutionError(error.code, error.message, false);
      const code = (error as { code?: string })?.code;
      if (code === 'DWN_STORAGE_FULL' || code === 'DWN_PAYLOAD_TOO_LARGE') {
        throw new JobExecutionError(
          code,
          error instanceof Error ? error.message : 'Your Enbox Node cannot accept this record.',
          false,
        );
      }
      if (error instanceof InferenceError && error.status === 403)
        throw new JobExecutionError(
          'INFERENCE_POLICY_BLOCKED',
          'This request could not pass the hosted safety checks. Revise the request before retrying.',
          false,
        );
      if (error instanceof InferenceError && error.status === 401)
        throw new JobWaitError(
          'waiting_configuration',
          'INFERENCE_AUTH_REQUIRED',
          'The operator must renew the inference service credential.',
        );
      const status = (error as { status?: number })?.status;
      if (code === 'JOB_LEASE_LOST') throw error;
      if (code === 'BWRAP_REQUIRED_UNAVAILABLE')
        throw new JobWaitError(
          'waiting_configuration',
          code,
          'The operator must enable the isolated build sandbox on the worker.',
        );
      if (
        [
          'NO_DELEGATED_SESSION',
          'REVOKED',
          'BACKGROUND_PERMISSION_REQUIRED',
          'BACKGROUND_MODULE_OUTDATED',
          'BACKGROUND_ENCRYPTION_REQUIRED',
        ].includes(code ?? '') ||
        status === 401 ||
        status === 403
      ) {
        throw new JobWaitError(
          'waiting_permission',
          code ?? 'BACKGROUND_PERMISSION_REQUIRED',
          'Renew your wallet access to continue this job.',
        );
      }
      const reason = error instanceof Error && error.message ? error.message.slice(0, 300) : undefined;
      if (status === 409)
        throw new JobExecutionError(
          code ?? 'BACKGROUND_CONFLICT',
          reason ?? 'A record changed while this was running.',
          false,
        );
      if (status === 422)
        throw new JobExecutionError(
          code ?? 'BACKGROUND_REJECTED',
          reason ? `Your wallet did not accept this change: ${reason}` : 'Your wallet did not accept this change.',
          false,
        );
      throw error;
    }
  });
}

export function registerWorkspaceHandlers(
  host: WorkspaceHost,
  deps: {
    runChat: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    syncConversation: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    syncMemory: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    runDream: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    runRoutine: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
  },
): void {
  const register = (kind: BackgroundJobKind, handler: BackgroundJobHandler) =>
    registerWrappedJobHandler(host, kind, handler);

  register('capture.records', (raw, context) => {
    const input = validateCaptureInput(raw);
    if (
      context.lease.job.origin?.channel === 'mcp' &&
      !host.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'module:prepare')
    ) {
      throw new JobExecutionError(
        'INSUFFICIENT_SCOPE',
        'This connection does not have permission to prepare structured saves. Reconnect with save access to continue.',
        false,
      );
    }
    const hasUpdate = Boolean(input.candidates?.some(candidate => candidate.operation === 'update'));
    const directRequest =
      context.lease.job.origin?.channel === 'mcp' &&
      !!input.candidates?.length &&
      (isExplicitSaveRequest(input.text) || (hasUpdate && isExplicitUpdateRequest(input.text)));
    return host.capture.run(input, context, { directRequest });
  });

  register('records.read', async (input, context) => {
    await host.readConnectorRecords(context.lease.ownerDid, context.lease.job.origin, input, context);
    return { result: { readRequest: input } };
  });

  register('module.access', async (input, context) => {
    const module = requestedModule(input);
    const access = isRecord(input) && input.access === 'write' ? 'write' : 'read';
    host.requireConnectorAccess(context.lease.ownerDid, context.lease.job.origin, module, access);
    await host.data(context.lease.ownerDid, { operation: 'check-access', module, access }, context);
    return { result: { module, access, installed: true } };
  });

  register('capture.undo', (input, context) => host.capture.undo(input, context));
  register('apps.suggest', (input, context) => workspaceApps.suggestOwnerApps(host, input, context));
  register('assistant.turn', deps.runChat);

  register('apps.build', async (input, context: JobExecutionContext) => {
    const {
      ownerDid,
      job: { origin },
    } = context.lease;
    let eligibleWriteModules: string[] | undefined;
    if (origin?.channel === 'mcp') {
      if (!host.connectorHasScope(ownerDid, origin, 'apps:manage')) {
        throw new JobExecutionError(
          'INSUFFICIENT_SCOPE',
          'This connection does not have permission to build personal apps.',
          false,
        );
      }
      const validated = validateAppBuild(input, true);
      if (validated.publish && !host.connectorHasScope(ownerDid, origin, 'apps:publish', { requireExplicit: true })) {
        throw new JobExecutionError(
          'INSUFFICIENT_SCOPE',
          'Publishing requires explicit apps:publish consent. Renew access or publish in Briand.',
          false,
        );
      }
      eligibleWriteModules = [];
      for (const module of validated.modules) {
        host.requireConnectorAccess(ownerDid, origin, module, 'read');
        await host.data(ownerDid, { operation: 'check-access', module, access: 'read' }, context);
        if (host.connector(ownerDid, origin, module).write) eligibleWriteModules.push(module);
      }
    }
    await host.data(ownerDid, { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'write' }, context);
    return host.microapps.build(input, context, eligibleWriteModules);
  });

  register('apps.publish', async (input, context) => {
    if (context.lease.job.origin?.channel === 'mcp') {
      const hasManage = host.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'apps:manage', {
        requireExplicit: true,
      });
      const hasPublish = host.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'apps:publish', {
        requireExplicit: true,
      });
      if (!hasManage || !hasPublish) {
        throw new JobExecutionError(
          'INSUFFICIENT_SCOPE',
          'Publishing requires renewed apps:manage and apps:publish consent.',
          false,
        );
      }
    }
    await host.data(
      context.lease.ownerDid,
      { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'write' },
      context,
    );
    return host.microapps.publish(input, context);
  });

  register('apps.refresh', (input, context) => host.microapps.refresh(input, context));
  register('conversation.sync', deps.syncConversation);
  register('memory.propose', deps.syncMemory);
  register('memory.dream', deps.runDream);
  register('routine.run', deps.runRoutine);
}
