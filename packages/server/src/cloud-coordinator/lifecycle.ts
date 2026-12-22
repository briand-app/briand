import type { MachineProvisioner, ProvisionedMachine } from '../machine-provisioner.js';
import { syncStateToAwakeMachine } from './machine-rpc.js';
import {
  fullOwnerHash,
  ledgerMachineToProvisioned,
  MACHINE_OP_DELEGATED_SESSION,
  toPublicMachineStatus,
  VERIFIED_AWAKE_MS,
  type MachineRpcContext,
  type MachineStatusView,
  type QueuedDelegatedSession,
} from './types.js';

export interface MachineLifecycleDeps {
  readonly rpcCtx: MachineRpcContext;
  readonly provisioner: MachineProvisioner;
  readonly inFlight: Map<string, number>;
  readonly idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly backgroundSyncs: Map<string, Promise<void>>;
  readonly wakeInFlight: Map<string, Promise<ProvisionedMachine>>;
  readonly suspending: Map<string, Promise<void>>;
  readonly idleTimeoutMs: number;
  readonly slowOperationMs: number;
  readonly beforeMachineWake?: (accountId: string) => void | Promise<void>;
  readonly now: () => string;
  readonly isClosed: () => boolean;
}

export function clearIdleTimer(deps: MachineLifecycleDeps, accountId: string): void {
  const existing = deps.idleTimers.get(accountId);
  if (existing) {
    clearTimeout(existing);
    deps.idleTimers.delete(accountId);
  }
}

export function scheduleIdleSuspendIfNeeded(deps: MachineLifecycleDeps, accountId: string): void {
  if (deps.isClosed()) return;
  clearIdleTimer(deps, accountId);
  if (deps.inFlight.has(accountId)) return;

  const timer = setTimeout(() => {
    deps.idleTimers.delete(accountId);
    if (deps.isClosed() || deps.inFlight.has(accountId)) return;
    void suspendMachine(deps, accountId, { onlyIfIdle: true }).catch(error => {
      console.warn(
        JSON.stringify({
          event: 'machine_idle_suspend_failed',
          reason: error instanceof Error ? error.message : 'unknown',
        }),
      );
      // Still running, so still owed a suspension: try again after another idle period.
      scheduleIdleSuspendIfNeeded(deps, accountId);
    });
  }, deps.idleTimeoutMs);
  timer.unref?.();
  deps.idleTimers.set(accountId, timer);
}

/** Keeps the account's machine awake while `work` runs, then re-arms idle suspension. */
export async function whileActive<T>(
  deps: MachineLifecycleDeps,
  accountId: string,
  work: () => Promise<T>,
): Promise<T> {
  deps.inFlight.set(accountId, (deps.inFlight.get(accountId) ?? 0) + 1);
  clearIdleTimer(deps, accountId);
  try {
    return await work();
  } finally {
    const remaining = (deps.inFlight.get(accountId) ?? 1) - 1;
    if (remaining > 0) deps.inFlight.set(accountId, remaining);
    else deps.inFlight.delete(accountId);
    scheduleIdleSuspendIfNeeded(deps, accountId);
  }
}

export async function ensureMachine(
  deps: MachineLifecycleDeps,
  accountId: string,
  tier?: string,
): Promise<ProvisionedMachine> {
  await deps.beforeMachineWake?.(accountId);
  const { fleetLedger, gatewayKeysPromise, syncedAwakeMachines } = deps.rpcCtx;
  const existing = fleetLedger.getMachine(accountId);
  const targetTier = tier ?? existing?.tier ?? 'standard';
  const keys = await gatewayKeysPromise;
  const provisioned = await deps.provisioner.ensureMachine({
    ownerDid: accountId,
    accountId,
    ownerDidHash: fullOwnerHash(accountId),
    tier: targetTier,
    knownMachineId: existing?.machineId,
    knownVolumeId: existing?.volumeId,
    gatewayPublicKeyJwk: keys.publicKeyJwk,
  });
  if (existing && existing.machineId !== provisioned.machineId) {
    // Sealed credentials cannot be transplanted to a replacement machine.
    // Keep historical records; the next background run asks for new access.
    for (const op of fleetLedger.listMachineOps<QueuedDelegatedSession | { evict: true }>(
      accountId,
      MACHINE_OP_DELEGATED_SESSION,
    )) {
      if ('envelope' in op.payload && op.payload.envelope.machineId !== provisioned.machineId) {
        fleetLedger.deleteMachineOp(op.opId);
      }
    }
    syncedAwakeMachines.delete(accountId);
  }
  const row = fleetLedger.ensureMachine(accountId, {
    tier: targetTier,
    machineId: provisioned.machineId,
    volumeId: provisioned.volumeId,
    region: provisioned.region,
    internalUrl: provisioned.internalUrl,
    enclavePublicKeyJwk: provisioned.enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: provisioned.coordinatorPublicKeyJwk,
    enclaveAttestation: provisioned.enclaveAttestation,
  });
  return ledgerMachineToProvisioned(row, deps.now);
}

export async function wakeMachine(deps: MachineLifecycleDeps, accountId: string): Promise<ProvisionedMachine> {
  await deps.beforeMachineWake?.(accountId);
  clearIdleTimer(deps, accountId);
  const inflight = deps.wakeInFlight.get(accountId);
  if (inflight) {
    return inflight;
  }
  const { fleetLedger, gatewayKeysPromise, syncedAwakeMachines, verifiedAwake } = deps.rpcCtx;
  // A machine that proved it was up moments ago, with nothing queued for it and no suspension since, is used
  // as it is. Asking the provisioner about it and probing its health before every operation made a burst of work (saving
  // a dozen records) spend most of its time on those checks. Only this gateway suspends machines, so the
  // answer cannot have changed; if the machine has gone anyway, the request fails fast and clears this.
  const checked = verifiedAwake.get(accountId);
  if (checked !== undefined && Date.now() - checked < VERIFIED_AWAKE_MS && !deps.suspending.has(accountId)) {
    const row = fleetLedger.getMachine(accountId);
    if (
      row?.status === 'running' &&
      row.internalUrl &&
      syncedAwakeMachines.has(accountId) &&
      fleetLedger.countMachineOps(accountId) === 0
    ) {
      scheduleIdleSuspendIfNeeded(deps, accountId);
      return ledgerMachineToProvisioned(row, deps.now);
    }
  }

  const wakeTask = (async (): Promise<ProvisionedMachine> => {
    // Let a suspension that has already begun finish; then this wake sees a suspended machine and starts it.
    // The provisioner bounds its own calls; the cap here is so that nothing can keep an account from waking.
    const began = Date.now();
    const suspension = deps.suspending.get(accountId);
    if (suspension) await Promise.race([suspension, new Promise(resolve => setTimeout(resolve, 45_000).unref?.())]);
    const waited = Date.now();
    const ensured = await ensureMachine(deps, accountId);
    const found = Date.now();
    const preCheck = fleetLedger.getMachine(accountId)!;

    const keys = await gatewayKeysPromise;
    const woke = await deps.provisioner
      .wakeMachine(ensured.machineId, {
        ownerDid: accountId,
        tier: preCheck.tier,
        gatewayPrivateKey: keys.privateKey,
        gatewayPublicKeyJwk: keys.publicKeyJwk,
      })
      .catch(error => {
        // A wake that failed may still have started the machine: the runtime may have completed a start after this side gave
        // up on it, and the machine then ran for ten minutes recorded as suspended, so nothing suspended it.
        // Record it as running. It is then owed a suspension, by the idle timer or after a restart, and
        // suspending a machine that never came up does nothing.
        fleetLedger.markMachineAwake(accountId);
        throw error;
      });

    fleetLedger.markMachineAwake(accountId);
    const updated = fleetLedger.updateMachineMetadata(accountId, {
      internalUrl: woke.internalUrl ?? ensured.internalUrl ?? null,
      ...(woke.enclavePublicKeyJwk ? { enclavePublicKeyJwk: woke.enclavePublicKeyJwk } : {}),
      ...(woke.coordinatorPublicKeyJwk ? { coordinatorPublicKeyJwk: woke.coordinatorPublicKeyJwk } : {}),
      ...(woke.enclaveAttestation ? { enclaveAttestation: woke.enclaveAttestation } : {}),
    });

    const provisionResult = ledgerMachineToProvisioned(updated, deps.now);
    const awake = Date.now();

    if (!syncedAwakeMachines.has(accountId) || fleetLedger.countMachineOps(accountId) > 0) {
      await syncStateToAwakeMachine(deps.rpcCtx, accountId, provisionResult);
    }

    // Where a slow wake spent its time: waiting out a suspension, finding/ensuring the container (lookupMs),
    // starting it and seeing it healthy (startMs), and handing it what was queued (syncMs).
    const ms = Date.now() - began;
    if (ms >= deps.slowOperationMs) {
      console.warn(
        JSON.stringify({
          event: 'slow_machine_wake',
          ms,
          suspendWaitMs: waited - began,
          lookupMs: found - waited,
          startMs: awake - found,
          syncMs: Date.now() - awake,
        }),
      );
    }
    verifiedAwake.set(accountId, Date.now());
    return provisionResult;
  })();

  deps.wakeInFlight.set(accountId, wakeTask);
  try {
    return await wakeTask;
  } finally {
    if (deps.wakeInFlight.get(accountId) === wakeTask) {
      deps.wakeInFlight.delete(accountId);
    }
    // Re-arm even when the wake failed: a machine that was already running
    // must still idle out instead of staying up with no timer.
    scheduleIdleSuspendIfNeeded(deps, accountId);
  }
}

/**
 * Suspends the recorded machine. This never provisions: a machine destroyed
 * outside the Gateway is already idle, and the next wake recreates it.
 */
export async function suspendMachine(
  deps: MachineLifecycleDeps,
  accountId: string,
  options: { onlyIfIdle?: boolean } = {},
): Promise<ProvisionedMachine | undefined> {
  clearIdleTimer(deps, accountId);
  const pendingSync = deps.backgroundSyncs.get(accountId);
  if (pendingSync) {
    await pendingSync.catch(() => {});
  }
  await deps.suspending.get(accountId);
  const { fleetLedger, gatewayKeysPromise, syncedAwakeMachines, verifiedAwake } = deps.rpcCtx;
  const row = fleetLedger.getMachine(accountId);
  if (!row || row.status !== 'running') return row && ledgerMachineToProvisioned(row, deps.now);
  // Work that began while this was waiting keeps the machine: idling out is never worth a lost request.
  if (options.onlyIfIdle && (deps.inFlight.has(accountId) || deps.wakeInFlight.has(accountId))) {
    return ledgerMachineToProvisioned(row, deps.now);
  }
  verifiedAwake.delete(accountId);
  // Registered in the same step as the check above, with nothing awaited between: from here a new request
  // sees the suspension and waits for it, ledger update included, before waking the machine again.
  const task = (async () => {
    const keys = await gatewayKeysPromise;
    await deps.provisioner.suspendMachine(row.machineId, {
      ownerDid: accountId,
      tier: row.tier,
      gatewayPrivateKey: keys.privateKey,
    });
    syncedAwakeMachines.delete(accountId);
    return ledgerMachineToProvisioned(fleetLedger.markMachineSuspended(accountId), deps.now);
  })();
  const settled = task.then(
    () => {},
    () => {},
  );
  deps.suspending.set(accountId, settled);
  try {
    return await task;
  } finally {
    if (deps.suspending.get(accountId) === settled) deps.suspending.delete(accountId);
  }
}

export async function resolveOwnerEnclaveKey(
  deps: MachineLifecycleDeps,
  ownerDid: string,
): Promise<{ machineId: string; enclavePublicKeyJwk: JsonWebKey } | undefined> {
  let machine = await ensureMachine(deps, ownerDid);
  if (!machine.enclavePublicKeyJwk) {
    machine = await wakeMachine(deps, ownerDid);
  }
  if (!machine.enclavePublicKeyJwk) {
    return undefined;
  }
  return {
    machineId: machine.machineId,
    enclavePublicKeyJwk: machine.enclavePublicKeyJwk,
  };
}

/**
 * Returns public machine metadata and enclave attestation for `accountId`,
 * ensuring the machine record if missing or attestation is stale, without
 * waking a suspended container.
 */
export async function getMachineStatus(deps: MachineLifecycleDeps, accountId: string): Promise<MachineStatusView> {
  const { fleetLedger } = deps.rpcCtx;
  let ledgerMachine = fleetLedger.getMachine(accountId);
  const nowMs = Date.parse(deps.now()) || Date.now();
  const attestationStale =
    !ledgerMachine?.enclaveAttestation || Date.parse(ledgerMachine.enclaveAttestation.expiresAt) <= nowMs + 300_000;
  let machine: ProvisionedMachine;
  if (!ledgerMachine || attestationStale) {
    machine = await ensureMachine(deps, accountId);
    ledgerMachine = fleetLedger.getMachine(accountId)!;
  } else {
    machine = ledgerMachineToProvisioned(ledgerMachine, deps.now);
  }
  return toPublicMachineStatus(machine, ledgerMachine);
}
