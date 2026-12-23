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
import { whileActive, type MachineLifecycleDeps } from './lifecycle.js';
import { sendSignedMachineRequest } from './machine-rpc.js';
import {
  ledgerMachineToProvisioned,
  MACHINE_OP_DELEGATED_SESSION,
  MACHINE_OP_PURGE,
  type QueuedDelegatedSession,
  type QueuedPurge,
} from './types.js';

const evictDedupeKey = (contextId: string) => `evict:${contextId}`;
const storeDedupeKey = (contextId: string) => `store:${contextId}`;

function listPendingContextOps(deps: MachineLifecycleDeps, ownerDid: string, contextId: string) {
  return deps.rpcCtx.fleetLedger
    .listMachineOps<QueuedDelegatedSession | { contextId: string; evict: true }>(ownerDid, MACHINE_OP_DELEGATED_SESSION)
    .filter(op => op.payload.contextId === contextId);
}

export async function storeMachineDelegatedSession(
  deps: MachineLifecycleDeps,
  input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  },
): Promise<void> {
  const ctx = deps.rpcCtx;
  const payload: QueuedDelegatedSession = {
    contextId: input.contextId,
    grantGeneration: input.grantGeneration,
    allowedProtocols: [...input.allowedProtocols],
    envelope: input.envelope,
  };
  // Clean up any legacy non-evict store op sharing bare contextId, while NEVER
  // overwriting a pending `{ evict: true }` op for this contextId.
  for (const op of listPendingContextOps(deps, input.ownerDid, input.contextId)) {
    if (!('evict' in op.payload) && op.dedupeKey === input.contextId) {
      ctx.fleetLedger.deleteMachineOp(op.opId);
    }
  }
  // Persist first so a Gateway restart or unreachable machine never drops the session.
  const opId = ctx.fleetLedger.enqueueMachineOp({
    accountId: input.ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: storeDedupeKey(input.contextId),
    payload,
  });

  ctx.syncedAwakeMachines.delete(input.ownerDid);
  if (deps.suspending.has(input.ownerDid)) return;
  const ledgerMachine = ctx.fleetLedger.getMachine(input.ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    await whileActive(deps, input.ownerDid, async () => {
      if (deps.suspending.has(input.ownerDid)) return;
      const current = ctx.fleetLedger.getMachine(input.ownerDid);
      if (current?.status !== 'running' || !current.internalUrl) return;
      const machine = ledgerMachineToProvisioned(current, deps.now);
      // Execute any pending eviction for this contextId BEFORE storing the new session,
      // so archived revoked delegates are cleared first.
      const pendingEvicts = listPendingContextOps(deps, input.ownerDid, input.contextId).filter(
        op => 'evict' in op.payload,
      );
      for (const evictOp of pendingEvicts) {
        await sendSignedMachineRequest(
          ctx,
          input.ownerDid,
          machine,
          'DELETE',
          '/internal/worker/dwn/delegated-session',
          { contextId: input.contextId },
        );
        ctx.fleetLedger.deleteMachineOp(evictOp.opId);
      }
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
    });
  }
}

export async function evictMachineDelegatedSession(
  deps: MachineLifecycleDeps,
  ownerDid: string,
  contextId: string,
): Promise<void> {
  const ctx = deps.rpcCtx;
  // An eviction supersedes any queued (unsent) store for this contextId.
  for (const op of listPendingContextOps(deps, ownerDid, contextId)) {
    if (!('evict' in op.payload) || op.dedupeKey === contextId) {
      ctx.fleetLedger.deleteMachineOp(op.opId);
    }
  }
  const opId = ctx.fleetLedger.enqueueMachineOp({
    accountId: ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: evictDedupeKey(contextId),
    payload: { contextId, evict: true },
  });
  ctx.syncedAwakeMachines.delete(ownerDid);
  if (deps.suspending.has(ownerDid)) return;
  const ledgerMachine = ctx.fleetLedger.getMachine(ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    await whileActive(deps, ownerDid, async () => {
      if (deps.suspending.has(ownerDid)) return;
      const current = ctx.fleetLedger.getMachine(ownerDid);
      if (current?.status !== 'running' || !current.internalUrl) return;
      const machine = ledgerMachineToProvisioned(current, deps.now);
      await sendSignedMachineRequest(ctx, ownerDid, machine, 'DELETE', '/internal/worker/dwn/delegated-session', {
        contextId,
      })
        .then(() => ctx.fleetLedger.deleteMachineOp(opId))
        .catch(() => {});
    });
  }
}

export async function executeDelegatedRead(
  deps: MachineLifecycleDeps,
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
  const ctx = deps.rpcCtx;
  return whileActive(deps, input.ownerDid, async () => {
    const machine = await wakeMachine(input.ownerDid);
    if (input.unsealed.enclaveDelegatedEnvelope!.machineId !== machine.machineId) {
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
  });
}

/**
 * Cascading Clean Forget for an account: forgets matching background job sources,
 * cancels active jobs referencing them, and propagates the forget-set to the
 * single-tenant Worker Machine (`BackgroundDwnStore.forget`) immediately if awake
 * or durably queued for its next wake.
 */
export function purgeOwner(
  deps: MachineLifecycleDeps,
  extras: {
    jobs: BackgroundJobLedger;
    jobRunner: BackgroundJobRunner;
  },
  accountId: string,
  input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
  const ctx = deps.rpcCtx;
  const cleanRecordIds = [...new Set(input.recordIds.filter(Boolean))];
  const cleanConvIds = [...new Set((input.conversationIds ?? []).filter(Boolean))];
  const jobIds = extras.jobs.forgetSources(accountId, [...cleanRecordIds, ...cleanConvIds]);
  for (const id of jobIds) extras.jobRunner.cancel(accountId, id);

  if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
    const opId = ctx.fleetLedger.enqueueMachineOp({
      accountId,
      kind: MACHINE_OP_PURGE,
      payload: { recordIds: cleanRecordIds, conversationIds: cleanConvIds, jobIds } satisfies QueuedPurge,
    });
    ctx.syncedAwakeMachines.delete(accountId);
    const ledgerMachine = ctx.fleetLedger.getMachine(accountId);
    if (!deps.suspending.has(accountId) && ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
      const prev = deps.backgroundSyncs.get(accountId) ?? Promise.resolve();
      const bg = prev
        .catch(() => {})
        .then(async () => {
          if (deps.isClosed() || deps.suspending.has(accountId)) return;
          await whileActive(deps, accountId, async () => {
            if (deps.isClosed() || deps.suspending.has(accountId)) return;
            const current = ctx.fleetLedger.getMachine(accountId);
            if (current?.status !== 'running' || !current.internalUrl) return;
            const machine = ledgerMachineToProvisioned(current, deps.now);
            await sendSignedMachineRequest(ctx, accountId, machine, 'POST', '/internal/worker/purge', {
              recordIds: cleanRecordIds,
              conversationIds: cleanConvIds,
              jobIds,
            });
            if (deps.isClosed()) return;
            ctx.fleetLedger.deleteMachineOp(opId);
          });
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
