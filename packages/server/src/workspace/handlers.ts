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
import { EntitlementError } from '../http-error.js';
import { InferenceError, runWithMeteringContext, type MeteringTaskCategory } from '../inference.js';
import {
  BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE,
  BACKGROUND_HOLD_BUSY_TERMINAL_TASK_MESSAGE,
  resolveBackgroundHoldBusyRetry,
} from '../routine-service.js';
import { validateAppBuild } from '../microapps/index.js';
import { isExplicitSaveRequest, isExplicitUpdateRequest } from '../chat/intent.js';
import type { BackgroundWorkspace } from './service.js';
import { UNATTENDED_WAKE_WRITE_MESSAGE } from './sessions.js';
import { requestedModule } from './types.js';

const RETRYABLE_ENTITLEMENT_CODES = new Set([
  'BACKGROUND_HOLD_BUSY',
  'TOO_MANY_CONCURRENT_TASKS',
  'OPERATOR_CAPACITY_LIMIT',
]);

function resolveJobMeteringCategory(
  kind: BackgroundJobKind,
  input: unknown,
  origin?: { channel?: string },
): MeteringTaskCategory {
  if (kind === 'memory.dream') return 'dream';
  if (kind === 'routine.run') {
    return isRecord(input) && input.trigger === 'manual' ? 'interactive' : 'routine';
  }
  if (kind === 'capture.records') {
    if (origin?.channel === 'mcp') return 'safety';
    if (isRecord(input)) {
      if (input.meteringCategory === 'routine') return 'routine';
      if (
        typeof input.sourceId === 'string' &&
        input.sourceId.startsWith('routine:') &&
        input.meteringCategory !== 'interactive'
      ) {
        return 'routine';
      }
    }
  }
  return 'interactive';
}

export function registerWrappedJobHandler(
  host: BackgroundWorkspace,
  kind: BackgroundJobKind,
  handler: BackgroundJobHandler,
): void {
  host.coordinator.jobRunner.register(kind, async (input, context) => {
    const category = resolveJobMeteringCategory(kind, input, context.lease.job.origin);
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
      return await runWithMeteringContext({ taskId: context.lease.job.id, category, singleCall: false }, () =>
        handler(input, context),
      );
    } catch (error) {
      if (error instanceof JobWaitError || error instanceof JobExecutionError) throw error;
      if (error instanceof EntitlementError) {
        if (error.code === 'BACKGROUND_HOLD_BUSY') {
          const retry = resolveBackgroundHoldBusyRetry(context.lease.job);
          const message = retry.shouldRetry
            ? error.message
            : kind === 'routine.run'
              ? BACKGROUND_HOLD_BUSY_TERMINAL_SCHEDULED_MESSAGE
              : BACKGROUND_HOLD_BUSY_TERMINAL_TASK_MESSAGE;
          throw new JobExecutionError(error.code, message, true, {
            status: error.status,
            autoRetry: retry.shouldRetry,
            ...(retry.delayMs !== undefined ? { delayMs: retry.delayMs } : {}),
            maxAttempts: retry.maxAttempts,
            entitlement: error.toEntitlementMeta(),
          });
        }
        const retryable = RETRYABLE_ENTITLEMENT_CODES.has(error.code);
        throw new JobExecutionError(error.code, error.message, retryable, {
          status: error.status,
          entitlement: error.toEntitlementMeta(),
        });
      }
      const code = (error as { code?: string })?.code;
      if (code === 'UNATTENDED_WRITE_FORBIDDEN') {
        throw new JobExecutionError('UNATTENDED_WAKE_READ_ONLY', UNATTENDED_WAKE_WRITE_MESSAGE, false);
      }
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
  host: BackgroundWorkspace,
  deps: {
    runChat: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    syncConversation: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    syncMemory: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    runDream: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    runRoutine: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
    runMedia: (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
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

  register('module.access', async (input, context) => {
    const module = requestedModule(input);
    const access = isRecord(input) && input.access === 'write' ? 'write' : 'read';
    host.requireConnectorAccess(context.lease.ownerDid, context.lease.job.origin, module, access);
    await host.data(context.lease.ownerDid, { operation: 'check-access', module, access }, context);
    return { result: { module, access, installed: true } };
  });

  register('capture.undo', (input, context) => host.capture.undo(input, context));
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

  register('conversation.sync', deps.syncConversation);
  register('memory.propose', deps.syncMemory);
  register('memory.dream', deps.runDream);
  register('routine.run', deps.runRoutine);
  register('media.generate', deps.runMedia);
}
