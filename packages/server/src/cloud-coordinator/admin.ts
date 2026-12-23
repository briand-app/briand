import type { FleetLedger } from '../fleet-ledger.js';
import type { MachineProvisioner } from '../machine-provisioner.js';

export interface AdminMachineDeps {
  readonly fleetLedger: FleetLedger;
  readonly provisioner: MachineProvisioner;
  readonly idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly verifiedAwake: Map<string, number>;
  readonly syncedAwakeMachines: Set<string>;
  readonly wakeInFlight: Map<string, Promise<unknown>>;
  readonly suspending: Map<string, Promise<void>>;
  readonly backgroundSyncs: Map<string, Promise<void>>;
  readonly clearIdleTimer: (accountId: string) => void;
  readonly now: () => string;
}

async function drainAccountLifecycle(deps: AdminMachineDeps, accountId: string): Promise<void> {
  deps.clearIdleTimer(accountId);
  deps.verifiedAwake.delete(accountId);
  deps.syncedAwakeMachines.delete(accountId);
  for (let round = 0; round < 4; round++) {
    const pending = [
      deps.wakeInFlight.get(accountId),
      deps.suspending.get(accountId),
      deps.backgroundSyncs.get(accountId),
    ].filter((p): p is Promise<unknown> => Boolean(p));
    if (pending.length === 0) break;
    await Promise.allSettled(pending);
  }
  deps.clearIdleTimer(accountId);
  deps.verifiedAwake.delete(accountId);
  deps.syncedAwakeMachines.delete(accountId);
}

export async function adminListMachines(fleetLedger: FleetLedger, provisioner: MachineProvisioner, now: () => string) {
  const ledgerRows = fleetLedger.listAllMachines();
  const [liveMachines, liveVolumes] = await Promise.all([
    provisioner.listLiveMachines?.().catch(() => null) ?? Promise.resolve(null),
    provisioner.listLiveVolumes?.().catch(() => null) ?? Promise.resolve(null),
  ]);

  const liveById = new Map((liveMachines ?? []).map(m => [m.id, m]));
  const volumeByMachineId = new Map(
    (liveVolumes ?? []).filter(v => v.attachedMachineId).map(v => [v.attachedMachineId!, v]),
  );
  const matchedLiveIds = new Set<string>();

  const entries: Array<{
    machineId: string;
    volumeId: string;
    accountId: string | null;
    region: string;
    tier: string;
    ledgerStatus: string;
    liveState: string | null;
    activeComputeSeconds: number;
    activeHours: number;
    updatedAt: string;
    volumeSizeGb: number;
    orphaned: boolean;
    name?: string;
    ownerDidHash?: string;
  }> = ledgerRows.map(row => {
    const live = liveById.get(row.machineId);
    if (live) matchedLiveIds.add(live.id);
    const vol = volumeByMachineId.get(row.machineId);
    return {
      machineId: row.machineId,
      volumeId: row.volumeId,
      accountId: row.accountId,
      region: live?.region ?? row.region,
      tier: row.tier,
      ledgerStatus: row.status,
      liveState: live?.state ?? null,
      activeComputeSeconds: row.activeComputeSeconds,
      activeHours: row.activeHours,
      updatedAt: row.updatedAt,
      volumeSizeGb: vol?.sizeGb ?? row.tierSpec.volumeGb,
      orphaned: false,
    };
  });

  for (const live of liveMachines ?? []) {
    if (matchedLiveIds.has(live.id)) continue;
    const vol = volumeByMachineId.get(live.id);
    entries.push({
      machineId: live.id,
      volumeId: live.volumeId ?? vol?.id ?? '',
      accountId: null as string | null,
      region: live.region,
      tier: live.tier ?? 'standard',
      ledgerStatus: 'orphaned',
      liveState: live.state,
      activeComputeSeconds: 0,
      activeHours: 0,
      updatedAt: live.createdAt ?? now(),
      volumeSizeGb: vol?.sizeGb ?? 2,
      orphaned: true,
      ...(live.name ? { name: live.name } : {}),
      ...(live.ownerDidHash ? { ownerDidHash: live.ownerDidHash } : {}),
    });
  }

  return {
    machines: entries,
    volumes: liveVolumes ?? [],
    controlPlaneConfigured: Boolean(provisioner.listLiveMachines),
  };
}

export async function adminDestroyMachine(
  deps: AdminMachineDeps,
  machineIdOrAccountId: string,
  options: { deleteVolume?: boolean } = {},
) {
  const deleteVolume = options.deleteVolume ?? true;
  const all = deps.fleetLedger.listAllMachines();
  const match = all.find(m => m.machineId === machineIdOrAccountId || m.accountId === machineIdOrAccountId);

  if (match) {
    await drainAccountLifecycle(deps, match.accountId);
    const result = deps.provisioner.destroyMachine
      ? await deps.provisioner.destroyMachine(match.machineId, {
          deleteVolumeId: deleteVolume ? match.volumeId : undefined,
        })
      : { machineDestroyed: false, volumeDeleted: false };
    deps.fleetLedger.deleteAccountMachine(match.accountId);
    return { machineId: match.machineId, accountId: match.accountId, ...result };
  }

  const live = (await deps.provisioner.listLiveMachines?.().catch(() => [])) ?? [];
  const liveMatch = live.find(m => m.id === machineIdOrAccountId);
  const liveVolId = liveMatch?.volumeId;
  const result = deps.provisioner.destroyMachine
    ? await deps.provisioner.destroyMachine(machineIdOrAccountId, {
        deleteVolumeId: deleteVolume ? liveVolId : undefined,
      })
    : { machineDestroyed: false, volumeDeleted: false };
  return { machineId: machineIdOrAccountId, accountId: null, ...result };
}

export async function adminDestroyAllMachines(deps: AdminMachineDeps, options: { deleteVolumes?: boolean } = {}) {
  const deleteVolumes = options.deleteVolumes ?? true;
  const ledgerRows = deps.fleetLedger.listAllMachines();
  for (const timer of deps.idleTimers.values()) clearTimeout(timer);
  deps.idleTimers.clear();
  deps.verifiedAwake.clear();
  deps.syncedAwakeMachines.clear();
  for (let round = 0; round < 4; round++) {
    const pending = [...deps.wakeInFlight.values(), ...deps.suspending.values(), ...deps.backgroundSyncs.values()];
    if (pending.length === 0) break;
    await Promise.allSettled(pending);
  }
  for (const timer of deps.idleTimers.values()) clearTimeout(timer);
  deps.idleTimers.clear();
  deps.verifiedAwake.clear();
  deps.syncedAwakeMachines.clear();

  const targets = new Map<string, { machineId: string; volumeId?: string }>();
  for (const row of ledgerRows) {
    targets.set(row.machineId, { machineId: row.machineId, volumeId: row.volumeId });
  }
  const liveMachines = (await deps.provisioner.listLiveMachines?.().catch(() => [])) ?? [];
  for (const m of liveMachines) {
    const prev = targets.get(m.id);
    targets.set(m.id, { machineId: m.id, volumeId: m.volumeId ?? prev?.volumeId });
  }

  let destroyedMachines = 0;
  let deletedVolumes = 0;

  if (deps.provisioner.destroyMachine) {
    for (const target of targets.values()) {
      const res = await deps.provisioner.destroyMachine(target.machineId, {
        deleteVolumeId: deleteVolumes ? target.volumeId : undefined,
      });
      if (res.machineDestroyed) destroyedMachines += 1;
      if (res.volumeDeleted) deletedVolumes += 1;
    }
  }

  if (deleteVolumes && deps.provisioner.listLiveVolumes && deps.provisioner.deleteVolume) {
    const remainingVols = await deps.provisioner.listLiveVolumes().catch(() => []);
    for (const vol of remainingVols) {
      if (await deps.provisioner.deleteVolume(vol.id).catch(() => false)) {
        deletedVolumes += 1;
      }
    }
  }

  const clearedLedgerRows = deps.fleetLedger.clearAllMachines();
  return { destroyedMachines, deletedVolumes, clearedLedgerRows };
}
