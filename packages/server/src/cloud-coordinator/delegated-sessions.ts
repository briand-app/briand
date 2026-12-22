import type {
  ConnectorRegistrationEntry,
  SealedMachineDelegatedSessionEnvelope,
} from '@briand/shared/capability-contract';
import type { BackgroundJobLedger } from '../background-jobs.js';
import type { BackgroundJobRunner } from '../background-job-runner.js';
import type { ProvisionedMachine } from '../machine-provisioner.js';
import { MemoryMcpError } from '../mcp/server/index.js';
import type { MachineDelegatedReadOperation, MachineDelegatedReadResult } from '../mcp/stores/index.js';
import type { SealedDelegatePayload } from '../wallet-oauth/workload-sealer.js';
import { sendSignedMachineRequest } from './machine-rpc.js';
import {
  ledgerMachineToProvisioned,
  MACHINE_OP_DELEGATED_SESSION,
  MACHINE_OP_PURGE,
  type MachineRpcContext,
  type QueuedDelegatedSession,
  type QueuedPurge,
} from './types.js';

export async function storeMachineDelegatedSession(
  ctx: MachineRpcContext,
  now: () => string,
  input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  },
): Promise<void> {
  const payload: QueuedDelegatedSession = {
    contextId: input.contextId,
    grantGeneration: input.grantGeneration,
    allowedProtocols: [...input.allowedProtocols],
    envelope: input.envelope,
  };
  // Persist first so a Gateway restart or unreachable machine never drops the session.
  const opId = ctx.fleetLedger.enqueueMachineOp({
    accountId: input.ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: input.contextId,
    payload,
  });

  ctx.syncedAwakeMachines.delete(input.ownerDid);
  const ledgerMachine = ctx.fleetLedger.getMachine(input.ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    const machine = ledgerMachineToProvisioned(ledgerMachine, now);
    try {
      await sendSignedMachineRequest(
        ctx,
        input.ownerDid,
        machine,
        'POST',
        '/internal/worker/dwn/delegated-session',
        payload,
      );
      ctx.fleetLedger.deleteMachineOp(opId);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 400 || status === 403 || status === 409) {
        ctx.fleetLedger.deleteMachineOp(opId);
        console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_DELEGATED_SESSION, status }));
      }
      throw error;
    }
  }
}

export async function evictMachineDelegatedSession(
  ctx: MachineRpcContext,
  now: () => string,
  ownerDid: string,
  contextId: string,
): Promise<void> {
  const opId = ctx.fleetLedger.enqueueMachineOp({
    accountId: ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: contextId,
    payload: { contextId, evict: true },
  });
  ctx.syncedAwakeMachines.delete(ownerDid);
  const ledgerMachine = ctx.fleetLedger.getMachine(ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    const machine = ledgerMachineToProvisioned(ledgerMachine, now);
    await sendSignedMachineRequest(ctx, ownerDid, machine, 'DELETE', '/internal/worker/dwn/delegated-session', {
      contextId,
    })
      .then(() => ctx.fleetLedger.deleteMachineOp(opId))
      .catch(() => {});
  }
}

export async function executeDelegatedRead(
  ctx: MachineRpcContext,
  wakeMachine: (accountId: string) => Promise<ProvisionedMachine>,
  input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  },
): Promise<MachineDelegatedReadResult> {
  if (!input.unsealed.enclaveDelegatedEnvelope) {
    throw new Error(`Connector "${input.entry.entryId}" has no enclave-sealed delegated session envelope.`);
  }
  const machine = await wakeMachine(input.ownerDid);
  if (input.unsealed.enclaveDelegatedEnvelope.machineId !== machine.machineId) {
    throw new MemoryMcpError(
      'This connector was authorized for an earlier worker machine. Renew its wallet access in Briand.',
      401,
      'NO_DELEGATED_SESSION',
    );
  }
  const invokeRead = async () =>
    sendSignedMachineRequest<{ ok: true; result: MachineDelegatedReadResult }>(
      ctx,
      input.ownerDid,
      machine,
      'POST',
      '/internal/worker/dwn/delegated-read',
      {
        contextId: input.entry.entryId,
        grantGeneration: input.entry.grantGeneration,
        request: input.request,
      },
    );

  try {
    const out = await invokeRead();
    return out.result;
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const code = (err as { code?: string })?.code;
    const msg = err instanceof Error ? err.message : String(err);
    // Re-sync the sealed envelope if the VM did not yet have this session on its volume
    if (status === 404 || /not found|no delegated session/i.test(msg)) {
      await sendSignedMachineRequest(ctx, input.ownerDid, machine, 'POST', '/internal/worker/dwn/delegated-session', {
        contextId: input.entry.entryId,
        grantGeneration: input.entry.grantGeneration,
        allowedProtocols: input.unsealed.allowedProtocols,
        envelope: input.unsealed.enclaveDelegatedEnvelope,
      });
      try {
        const retried = await invokeRead();
        return retried.result;
      } catch (retryErr) {
        const rStatus = (retryErr as { status?: number })?.status;
        const rCode = (retryErr as { code?: string })?.code;
        const rMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (rStatus === 401 || rCode === 'REVOKED' || /revoked|unauthorized|forbidden/i.test(rMsg)) {
          throw new MemoryMcpError(rMsg, 401, 'REVOKED');
        }
        throw retryErr;
      }
    }
    if (status === 401 || code === 'REVOKED' || /revoked|unauthorized|forbidden/i.test(msg)) {
      throw new MemoryMcpError(msg, 401, 'REVOKED');
    }
    throw err;
  }
}

/**
 * Cascading Clean Forget for an account: forgets matching background job sources,
 * cancels active jobs referencing them, and propagates the forget-set to the
 * single-tenant Worker Machine (`BackgroundDwnStore.forget`) immediately if awake
 * or durably queued for its next wake.
 */
export function purgeOwner(
  ctx: MachineRpcContext,
  deps: {
    jobs: BackgroundJobLedger;
    jobRunner: BackgroundJobRunner;
    backgroundSyncs: Map<string, Promise<void>>;
    now: () => string;
    isClosed: () => boolean;
  },
  accountId: string,
  input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
  const cleanRecordIds = [...new Set(input.recordIds.filter(Boolean))];
  const cleanConvIds = [...new Set((input.conversationIds ?? []).filter(Boolean))];
  const jobIds = deps.jobs.forgetSources(accountId, [...cleanRecordIds, ...cleanConvIds]);
  for (const id of jobIds) deps.jobRunner.cancel(accountId, id);

  if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
    const opId = ctx.fleetLedger.enqueueMachineOp({
      accountId,
      kind: MACHINE_OP_PURGE,
      payload: { recordIds: cleanRecordIds, conversationIds: cleanConvIds, jobIds } satisfies QueuedPurge,
    });
    ctx.syncedAwakeMachines.delete(accountId);
    const ledgerMachine = ctx.fleetLedger.getMachine(accountId);
    if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
      const machine = ledgerMachineToProvisioned(ledgerMachine, deps.now);
      const bg = sendSignedMachineRequest(ctx, accountId, machine, 'POST', '/internal/worker/purge', {
        recordIds: cleanRecordIds,
        conversationIds: cleanConvIds,
        jobIds,
      })
        .then(() => {
          if (deps.isClosed()) return;
          ctx.fleetLedger.deleteMachineOp(opId);
        })
        .catch(() => {
          /* Already queued durably for the next wake. */
        })
        .finally(() => {
          if (deps.backgroundSyncs.get(accountId) === bg) {
            deps.backgroundSyncs.delete(accountId);
          }
        });
      deps.backgroundSyncs.set(accountId, bg);
    }
  }

  return {
    ok: true,
    forgottenCount: jobIds.length,
    forgottenJobIds: jobIds,
  };
}
