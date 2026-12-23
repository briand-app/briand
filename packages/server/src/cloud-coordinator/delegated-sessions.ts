import type {
  ConnectorRegistrationEntry,
  SealedMachineDelegatedSessionEnvelope,
} from '@briand/shared/capability-contract';
import { MemoryMcpError } from '../mcp/server/index.js';
import type { MachineDelegatedReadOperation, MachineDelegatedReadResult } from '../mcp/stores/index.js';
import type { SealedDelegatePayload } from '../wallet-oauth/workload-sealer.js';
import type { CloudCoordinator } from './coordinator.js';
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

function listPendingContextOps(coord: CloudCoordinator, ownerDid: string, contextId: string) {
  return coord.fleetLedger
    .listMachineOps<QueuedDelegatedSession | { contextId: string; evict: true }>(ownerDid, MACHINE_OP_DELEGATED_SESSION)
    .filter(op => op.payload.contextId === contextId);
}

export async function storeMachineDelegatedSession(
  coord: CloudCoordinator,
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
  const opId = coord.fleetLedger.enqueueMachineOp({
    accountId: input.ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: storeDedupeKey(input.contextId),
    payload,
  });

  coord.syncedAwakeMachines.delete(input.ownerDid);
  if (coord.suspending.has(input.ownerDid)) return;
  const ledgerMachine = coord.fleetLedger.getMachine(input.ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    await coord.whileActive(input.ownerDid, async () => {
      if (coord.suspending.has(input.ownerDid)) return;
      const current = coord.fleetLedger.getMachine(input.ownerDid);
      if (current?.status !== 'running' || !current.internalUrl) return;
      const machine = ledgerMachineToProvisioned(current, coord.now);
      // Execute any pending eviction for this contextId BEFORE storing the new session,
      // so archived revoked delegates are cleared first.
      const pendingEvicts = listPendingContextOps(coord, input.ownerDid, input.contextId).filter(
        op => 'evict' in op.payload,
      );
      for (const evictOp of pendingEvicts) {
        await sendSignedMachineRequest(
          coord,
          input.ownerDid,
          machine,
          'DELETE',
          '/internal/worker/dwn/delegated-session',
          { contextId: input.contextId },
        );
        coord.fleetLedger.deleteMachineOp(evictOp.opId);
      }
      try {
        await sendSignedMachineRequest(
          coord,
          input.ownerDid,
          machine,
          'POST',
          '/internal/worker/dwn/delegated-session',
          payload,
        );
        coord.fleetLedger.deleteMachineOp(opId);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 400 || status === 403 || status === 409) {
          coord.fleetLedger.deleteMachineOp(opId);
          console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_DELEGATED_SESSION, status }));
        }
        throw error;
      }
    });
  }
}

export async function evictMachineDelegatedSession(
  coord: CloudCoordinator,
  ownerDid: string,
  contextId: string,
): Promise<void> {
  // An eviction supersedes any queued (unsent) store for this contextId.
  for (const op of listPendingContextOps(coord, ownerDid, contextId)) {
    if (!('evict' in op.payload)) {
      coord.fleetLedger.deleteMachineOp(op.opId);
    }
  }
  const opId = coord.fleetLedger.enqueueMachineOp({
    accountId: ownerDid,
    kind: MACHINE_OP_DELEGATED_SESSION,
    dedupeKey: evictDedupeKey(contextId),
    payload: { contextId, evict: true },
  });
  coord.syncedAwakeMachines.delete(ownerDid);
  if (coord.suspending.has(ownerDid)) return;
  const ledgerMachine = coord.fleetLedger.getMachine(ownerDid);
  if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
    await coord.whileActive(ownerDid, async () => {
      if (coord.suspending.has(ownerDid)) return;
      const current = coord.fleetLedger.getMachine(ownerDid);
      if (current?.status !== 'running' || !current.internalUrl) return;
      const machine = ledgerMachineToProvisioned(current, coord.now);
      await sendSignedMachineRequest(coord, ownerDid, machine, 'DELETE', '/internal/worker/dwn/delegated-session', {
        contextId,
      })
        .then(() => coord.fleetLedger.deleteMachineOp(opId))
        .catch(() => {});
    });
  }
}

export async function executeDelegatedRead(
  coord: CloudCoordinator,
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
  return coord.whileActive(input.ownerDid, async () => {
    const machine = await coord.wakeMachine(input.ownerDid);
    if (input.unsealed.enclaveDelegatedEnvelope!.machineId !== machine.machineId) {
      throw new MemoryMcpError(
        'This connector was authorized for an earlier worker machine. Renew its wallet access in Briand.',
        401,
        'NO_DELEGATED_SESSION',
      );
    }
    const invokeRead = async () =>
      sendSignedMachineRequest<{ ok: true; result: MachineDelegatedReadResult }>(
        coord,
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
        await sendSignedMachineRequest(
          coord,
          input.ownerDid,
          machine,
          'POST',
          '/internal/worker/dwn/delegated-session',
          {
            contextId: input.entry.entryId,
            grantGeneration: input.entry.grantGeneration,
            allowedProtocols: input.unsealed.allowedProtocols,
            envelope: input.unsealed.enclaveDelegatedEnvelope,
          },
        );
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
  coord: CloudCoordinator,
  accountId: string,
  input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
  const cleanRecordIds = [...new Set(input.recordIds.filter(Boolean))];
  const cleanConvIds = [...new Set((input.conversationIds ?? []).filter(Boolean))];
  const jobIds = coord.jobs.forgetSources(accountId, [...cleanRecordIds, ...cleanConvIds]);
  for (const id of jobIds) coord.jobRunner.cancel(accountId, id);

  if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
    const opId = coord.fleetLedger.enqueueMachineOp({
      accountId,
      kind: MACHINE_OP_PURGE,
      payload: { recordIds: cleanRecordIds, conversationIds: cleanConvIds, jobIds } satisfies QueuedPurge,
    });
    coord.syncedAwakeMachines.delete(accountId);
    const ledgerMachine = coord.fleetLedger.getMachine(accountId);
    if (!coord.suspending.has(accountId) && ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
      const prev = coord.backgroundSyncs.get(accountId) ?? Promise.resolve();
      const bg = prev
        .catch(() => {})
        .then(async () => {
          if (coord.closed || coord.suspending.has(accountId)) return;
          await coord.whileActive(accountId, async () => {
            if (coord.closed || coord.suspending.has(accountId)) return;
            const current = coord.fleetLedger.getMachine(accountId);
            if (current?.status !== 'running' || !current.internalUrl) return;
            const machine = ledgerMachineToProvisioned(current, coord.now);
            await sendSignedMachineRequest(coord, accountId, machine, 'POST', '/internal/worker/purge', {
              recordIds: cleanRecordIds,
              conversationIds: cleanConvIds,
              jobIds,
            });
            if (coord.closed) return;
            coord.fleetLedger.deleteMachineOp(opId);
          });
        })
        .catch(() => {
          /* Already queued durably for the next wake. */
        })
        .finally(() => {
          if (coord.backgroundSyncs.get(accountId) === bg) {
            coord.backgroundSyncs.delete(accountId);
          }
        });
      coord.backgroundSyncs.set(accountId, bg);
    }
  }

  return {
    ok: true,
    forgottenCount: jobIds.length,
    forgottenJobIds: jobIds,
  };
}
