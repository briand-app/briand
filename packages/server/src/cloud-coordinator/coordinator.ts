import { hkdfSync } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import {
  getBackgroundDataOperationMeta,
  type BackgroundDataOperation,
  type BackgroundDataResult,
} from '@briand/shared/background-data';
import type {
  ConnectorRegistrationEntry,
  SealedMachineDelegatedSessionEnvelope,
} from '@briand/shared/capability-contract';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { DEFAULT_DWN_ENDPOINTS } from '../dwn-endpoints.js';
import type { FleetLedger, FleetMachineState } from '../fleet-ledger.js';
import { loadOrCreateGatewaySigningKey } from '../gateway-signing-key.js';
import { LocalWorkerMachineProvisioner } from '../local-worker-provisioner.js';
import { WORKER_MACHINE_SPEC, type MachineProvisioner, type ProvisionedMachine } from '../machine-provisioner.js';
import { MemoryMcpError } from '../mcp/server/index.js';
import type {
  EnclaveDelegatedReadExecutor,
  MachineDelegatedReadOperation,
  MachineDelegatedReadResult,
} from '../mcp/stores/index.js';
import type { EnclaveDelegatedSessionBridge, SealedDelegatePayload } from '../wallet-oauth/workload-sealer.js';
import {
  evictMachineDelegatedSession as evictSessionOp,
  executeDelegatedRead as executeDelegatedReadOp,
  purgeOwner as purgeOwnerOp,
  storeMachineDelegatedSession as storeSessionOp,
} from './delegated-sessions.js';
import { sendSignedMachineRequest, syncStateToAwakeMachine } from './machine-rpc.js';
import {
  fullOwnerHash,
  isWorkerUnreachable,
  ledgerMachineToProvisioned,
  MACHINE_OP_DELEGATED_SESSION,
  resolveDefaultLotsRootDir,
  resolveDefaultTriggerMasterSecret,
  toPublicMachineStatus,
  VERIFIED_AWAKE_MS,
  type CloudCoordinatorOptions,
  type GatewaySigningKeys,
  type MachineStatusView,
  type QueuedDelegatedSession,
} from './types.js';

/**
 * Split-Plane Gateway Cloud Coordinator (`ENBOX_RUNTIME_ROLE=gateway`).
 *
 * Security Invariants (`Option A2`):
 * - NEVER unseals `SealedWorkerVaultEnvelope`, NEVER holds `workerPrivateKeyJwk`,
 *   and NEVER calls `signWorkerProposal` on the Gateway.
 * - Orchestrates single-tenant per-user isolated Worker Machines over mutually
 *   authenticated Ed25519 split-plane assertions (`GatewayToMachineClaims`).
 * - Keeps `OPENROUTER_API_KEY` and provider credentials on the Gateway: workers
 *   receive no model or search credentials.
 */
export class CloudCoordinator implements EnclaveDelegatedSessionBridge, EnclaveDelegatedReadExecutor {
  readonly jobs: BackgroundJobLedger;
  readonly jobRunner: BackgroundJobRunner;
  readonly fleetLedger: FleetLedger;
  readonly provisioner: MachineProvisioner;
  private readonly ownsProvisioner: boolean;
  private readonly lotsRootDir: string;
  private readonly defaultDwnEndpoints: string[];
  private readonly idleTimeoutMs: number;
  /** @internal */ fetchImpl: typeof fetch;
  private readonly requestTimeouts: { check: number; data: number; build: number };
  private readonly slowOperationMs: number;
  private readonly beforeMachineWake?: (accountId: string) => void | Promise<void>;
  /** @internal */ readonly now: () => string;

  /** @internal */ readonly gatewayKeysPromise: Promise<GatewaySigningKeys>;

  /** Machine operations in flight per account; a busy machine is never idle-suspended. */
  private readonly inFlight = new Map<string, number>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** @internal */ readonly syncedAwakeMachines = new Set<string>();
  /** @internal */ readonly backgroundSyncs = new Map<string, Promise<void>>();
  private readonly wakeInFlight = new Map<string, Promise<ProvisionedMachine>>();
  /** Suspensions under way. A wake waits for one to finish: a request sent to a machine that is being frozen is never answered. */
  /** @internal */ readonly suspending = new Map<string, Promise<void>>();
  /** When each account's machine last proved it was up, by passing a wake or answering a request. */
  /** @internal */ readonly verifiedAwake = new Map<string, number>();
  private readonly triggerMasterSecret: Buffer;
  /** @internal */ closed = false;
  private closing?: Promise<void>;

  constructor(options: CloudCoordinatorOptions) {
    this.fleetLedger = options.fleetLedger;
    this.lotsRootDir = options.lotsRootDir ?? resolveDefaultLotsRootDir(options.fleetLedger);
    this.triggerMasterSecret = resolveDefaultTriggerMasterSecret(options.fleetLedger, options.oauthMasterKey);
    this.jobs = new BackgroundJobLedger({
      path:
        options.fleetLedger.databasePath === ':memory:'
          ? ':memory:'
          : `${options.fleetLedger.databasePath}.jobs.sqlite`,
      secret: this.triggerMasterSecret,
    });
    this.jobRunner = new BackgroundJobRunner(
      this.jobs,
      options.onJobDiagnostic ? { onDiagnostic: options.onJobDiagnostic } : undefined,
    );
    mkdirSync(this.lotsRootDir, { recursive: true, mode: 0o700 });
    this.defaultDwnEndpoints = options.defaultDwnEndpoints ?? [...DEFAULT_DWN_ENDPOINTS];
    this.idleTimeoutMs =
      options.idleTimeoutMs ??
      (typeof options.idleTimeoutSeconds === 'number' ? options.idleTimeoutSeconds * 1000 : 60_000);
    this.fetchImpl = options.fetchImpl ?? fetch;
    // Checks normally answer in seconds, but a machine fresh from a cold start has been seen to take most of a
    // minute, and a slow answer is better than a false alarm. Reads and writes reach the owner's DWN and can take
    // longer still. A build runs up to a minute in the sandbox before it answers.
    this.requestTimeouts = { check: 45_000, data: 90_000, build: 240_000, ...options.machineRequestTimeouts };
    this.slowOperationMs = options.slowOperationMs ?? 2000;
    this.beforeMachineWake = options.beforeMachineWake;
    this.now = options.now ?? (() => new Date().toISOString());

    const explicitMasterKey = options.oauthMasterKey || process.env.ENBOX_OAUTH_MASTER_KEY || '';
    this.gatewayKeysPromise = options.gatewaySigningKeyPair
      ? Promise.resolve(options.gatewaySigningKeyPair)
      : loadOrCreateGatewaySigningKey(
          options.fleetLedger,
          explicitMasterKey ? Buffer.from(explicitMasterKey, 'utf8') : undefined,
        );

    let provisioner: MachineProvisioner;
    if (options.provisioner) {
      provisioner = options.provisioner;
      this.ownsProvisioner = false;
    } else {
      provisioner = new LocalWorkerMachineProvisioner({
        rootDir: this.lotsRootDir,
        defaultDwnEndpoints: this.defaultDwnEndpoints,
        useBwrap: options.useBwrap,
        bwrapBinary: options.bwrapBinary,
        dwnSessionPoolOptions: options.dwnSessionPoolOptions,
        now: this.now,
      });
      this.ownsProvisioner = true;
    }
    this.provisioner = provisioner;

    if (provisioner instanceof LocalWorkerMachineProvisioner) {
      void this.gatewayKeysPromise.then(
        keys => provisioner.setGatewayDefaults({ gatewayPublicKeyJwk: keys.publicKeyJwk }),
        () => {},
      );
    }
  }

  /** Resolves once the Gateway signing key is loaded. */
  async ready(): Promise<void> {
    await this.gatewayKeysPromise;
  }

  deriveBackgroundSecret(purpose: string): Buffer {
    return Buffer.from(hkdfSync('sha256', this.triggerMasterSecret, 'enbox-background-services-v1', purpose, 32));
  }

  private clearIdleTimer(accountId: string): void {
    const existing = this.idleTimers.get(accountId);
    if (existing) {
      clearTimeout(existing);
      this.idleTimers.delete(accountId);
    }
  }

  private scheduleIdleSuspendIfNeeded(accountId: string): void {
    if (this.closed) return;
    this.clearIdleTimer(accountId);
    if (this.inFlight.has(accountId)) return;

    const timer = setTimeout(() => {
      this.idleTimers.delete(accountId);
      if (this.closed || this.inFlight.has(accountId)) return;
      void this.suspendMachine(accountId, { onlyIfIdle: true }).catch(error => {
        console.warn(
          JSON.stringify({
            event: 'machine_idle_suspend_failed',
            reason: error instanceof Error ? error.message : 'unknown',
          }),
        );
        // Still running, so still owed a suspension: try again after another idle period.
        this.scheduleIdleSuspendIfNeeded(accountId);
      });
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(accountId, timer);
  }

  /** @internal Keeps the account's machine awake while `work` runs, then re-arms idle suspension. */
  async whileActive<T>(accountId: string, work: () => Promise<T>): Promise<T> {
    this.inFlight.set(accountId, (this.inFlight.get(accountId) ?? 0) + 1);
    this.clearIdleTimer(accountId);
    try {
      return await work();
    } finally {
      const remaining = (this.inFlight.get(accountId) ?? 1) - 1;
      if (remaining > 0) this.inFlight.set(accountId, remaining);
      else this.inFlight.delete(accountId);
      this.scheduleIdleSuspendIfNeeded(accountId);
    }
  }

  /** Generic data work uses the account background delegate, with no named slot. */
  async executeBackgroundData(
    accountId: string,
    request: BackgroundDataOperation,
    options: {
      signal?: AbortSignal;
      assertActive?: () => void;
      expiresAt?: () => number;
    } = {},
  ): Promise<BackgroundDataResult> {
    options.signal?.throwIfAborted();
    options.assertActive?.();
    if (!this.fleetLedger.getMachine(accountId)) {
      throw new MemoryMcpError('Connect your wallet before starting this operation.', 401, 'NO_DELEGATED_SESSION');
    }
    const meta = getBackgroundDataOperationMeta(request);
    const readOnly = meta.readOnly;
    const timeoutMs = meta.kind === 'control' ? this.requestTimeouts.check : this.requestTimeouts.data;
    return this.whileActive(accountId, async () => {
      for (let attempt = 1; ; attempt++) {
        const began = performance.now();
        const machine = await this.wakeMachine(accountId);
        const sent = performance.now();
        options.signal?.throwIfAborted();
        options.assertActive?.();
        try {
          const response = await sendSignedMachineRequest<{
            result: BackgroundDataResult;
            timing?: { workerMs?: number; sessionMs?: number };
          }>(
            this,
            accountId,
            machine,
            'POST',
            '/internal/worker/background/data',
            { request, expiresAt: options.expiresAt?.() ?? Date.now() + 30_000 },
            options.signal,
            timeoutMs,
          );
          // Where a slow one spent its time: getting the machine ready (machineMs), the round trip to it
          // (requestMs), of which the worker took workerMs, of which checking the wallet session took sessionMs.
          // The rest of workerMs is the wallet operation itself. Durations and the collection only.
          const ended = performance.now();
          const ms = Math.max(0, Math.round(ended - began));
          const machineMs = Math.max(0, Math.round(sent - began));
          const requestMs = Math.max(0, ms - machineMs);
          if (ms >= this.slowOperationMs) {
            console.warn(
              JSON.stringify({
                event: 'slow_worker_operation',
                operation: request.operation,
                ...('module' in request ? { module: request.module } : {}),
                ...('path' in request ? { path: request.path } : {}),
                ms,
                machineMs,
                requestMs,
                workerMs: response.timing?.workerMs,
                sessionMs: response.timing?.sessionMs,
                attempt,
              }),
            );
          }
          return response.result;
        } catch (error) {
          // The worker went quiet or the connection broke. Nothing was changed by a read, so ask once more
          // (the wake above re-checks the machine); a write is left for its job to retry with its own receipt.
          if (!readOnly || attempt > 1 || options.signal?.aborted || !isWorkerUnreachable(error)) throw error;
          console.warn(
            JSON.stringify({
              event: 'worker_request_retried',
              operation: request.operation,
              code: (error as { code?: string }).code ?? 'CONNECTION',
            }),
          );
        }
      }
    });
  }

  async appArtifact(
    accountId: string,
    request: { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string },
    signal?: AbortSignal,
  ): Promise<AppArtifact> {
    signal?.throwIfAborted();
    return this.whileActive(accountId, async () => {
      const machine = await this.wakeMachine(accountId);
      signal?.throwIfAborted();
      const response = await sendSignedMachineRequest<{ artifact: AppArtifact }>(
        this,
        accountId,
        machine,
        'POST',
        `/internal/worker/background/apps/${request.operation}`,
        request.operation === 'build' ? request.package : { appId: request.appId, versionId: request.versionId },
        signal,
        request.operation === 'build' ? this.requestTimeouts.build : this.requestTimeouts.data,
      );
      return response.artifact;
    });
  }

  async deleteAppArtifact(accountId: string, appId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.fleetLedger.getMachine(accountId)) return;
    await this.whileActive(accountId, async () => {
      const machine = await this.wakeMachine(accountId);
      signal?.throwIfAborted();
      await sendSignedMachineRequest<{ ok: boolean }>(
        this,
        accountId,
        machine,
        'POST',
        '/internal/worker/background/apps/delete',
        { appId },
        signal,
        this.requestTimeouts.data,
      );
    });
  }

  /**
   * Re-arms idle suspension for machines the ledger still records as running.
   * Idle timers live in memory, so without this a Gateway restart would leave
   * those machines running (and billing) until something else touched them.
   * Returns the account IDs that were re-armed.
   */
  reconcileAfterRestart(): string[] {
    const accounts = this.fleetLedger.listRunningMachineAccountIds();
    for (const accountId of accounts) {
      this.scheduleIdleSuspendIfNeeded(accountId);
    }
    return accounts;
  }

  async ensureMachine(accountId: string, tier?: string): Promise<ProvisionedMachine> {
    await this.beforeMachineWake?.(accountId);
    const existing = this.fleetLedger.getMachine(accountId);
    const targetTier = tier ?? existing?.tier ?? 'standard';
    const keys = await this.gatewayKeysPromise;
    const provisioned = await this.provisioner.ensureMachine({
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
      for (const op of this.fleetLedger.listMachineOps<QueuedDelegatedSession | { evict: true }>(
        accountId,
        MACHINE_OP_DELEGATED_SESSION,
      )) {
        if ('envelope' in op.payload && op.payload.envelope.machineId !== provisioned.machineId) {
          this.fleetLedger.deleteMachineOp(op.opId);
        }
      }
      this.syncedAwakeMachines.delete(accountId);
    }
    const row = this.fleetLedger.ensureMachine(accountId, {
      tier: targetTier,
      machineId: provisioned.machineId,
      volumeId: provisioned.volumeId,
      region: provisioned.region,
      internalUrl: provisioned.internalUrl,
      enclavePublicKeyJwk: provisioned.enclavePublicKeyJwk,
      coordinatorPublicKeyJwk: provisioned.coordinatorPublicKeyJwk,
      enclaveAttestation: provisioned.enclaveAttestation,
    });
    return ledgerMachineToProvisioned(row, this.now);
  }

  async wakeMachine(accountId: string): Promise<ProvisionedMachine> {
    await this.beforeMachineWake?.(accountId);
    this.clearIdleTimer(accountId);
    const inflight = this.wakeInFlight.get(accountId);
    if (inflight) return inflight;

    // A machine that proved it was up moments ago, with nothing queued for it and no suspension since, is used
    // as it is. Only this gateway suspends machines, so the answer cannot have changed; if the machine has gone
    // anyway, the request fails fast and clears this.
    const checked = this.verifiedAwake.get(accountId);
    if (checked !== undefined && Date.now() - checked < VERIFIED_AWAKE_MS && !this.suspending.has(accountId)) {
      const row = this.fleetLedger.getMachine(accountId);
      if (
        row?.status === 'running' &&
        row.internalUrl &&
        this.syncedAwakeMachines.has(accountId) &&
        this.fleetLedger.countMachineOps(accountId) === 0
      ) {
        this.scheduleIdleSuspendIfNeeded(accountId);
        return ledgerMachineToProvisioned(row, this.now);
      }
    }

    const wakeTask = (async (): Promise<ProvisionedMachine> => {
      const began = Date.now();
      const suspension = this.suspending.get(accountId);
      if (suspension) await Promise.race([suspension, new Promise(resolve => setTimeout(resolve, 45_000).unref?.())]);
      const waited = Date.now();
      const ensured = await this.ensureMachine(accountId);
      const found = Date.now();
      const preCheck = this.fleetLedger.getMachine(accountId)!;

      const keys = await this.gatewayKeysPromise;
      const woke = await this.provisioner
        .wakeMachine(ensured.machineId, {
          ownerDid: accountId,
          tier: preCheck.tier,
          gatewayPrivateKey: keys.privateKey,
          gatewayPublicKeyJwk: keys.publicKeyJwk,
        })
        .catch(error => {
          // A wake that failed may still have started the machine: record it as running so it is owed a suspension.
          this.fleetLedger.markMachineAwake(accountId);
          throw error;
        });

      this.fleetLedger.markMachineAwake(accountId);
      const updated = this.fleetLedger.updateMachineMetadata(accountId, {
        internalUrl: woke.internalUrl ?? ensured.internalUrl ?? null,
        ...(woke.enclavePublicKeyJwk ? { enclavePublicKeyJwk: woke.enclavePublicKeyJwk } : {}),
        ...(woke.coordinatorPublicKeyJwk ? { coordinatorPublicKeyJwk: woke.coordinatorPublicKeyJwk } : {}),
        ...(woke.enclaveAttestation ? { enclaveAttestation: woke.enclaveAttestation } : {}),
      });

      const provisionResult = ledgerMachineToProvisioned(updated, this.now);
      const awake = Date.now();

      if (!this.syncedAwakeMachines.has(accountId) || this.fleetLedger.countMachineOps(accountId) > 0) {
        await syncStateToAwakeMachine(this, accountId, provisionResult);
      }

      const ms = Date.now() - began;
      if (ms >= this.slowOperationMs) {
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
      this.verifiedAwake.set(accountId, Date.now());
      return provisionResult;
    })();

    this.wakeInFlight.set(accountId, wakeTask);
    try {
      return await wakeTask;
    } finally {
      if (this.wakeInFlight.get(accountId) === wakeTask) {
        this.wakeInFlight.delete(accountId);
      }
      // Re-arm even when the wake failed: a machine that was already running
      // must still idle out instead of staying up with no timer.
      this.scheduleIdleSuspendIfNeeded(accountId);
    }
  }

  /**
   * Suspends the recorded machine. This never provisions: a machine destroyed
   * outside the Gateway is already idle, and the next wake recreates it.
   */
  async suspendMachine(
    accountId: string,
    options: { onlyIfIdle?: boolean } = {},
  ): Promise<ProvisionedMachine | undefined> {
    this.clearIdleTimer(accountId);
    while (this.backgroundSyncs.has(accountId)) {
      await this.backgroundSyncs.get(accountId)?.catch(() => {});
    }
    await this.suspending.get(accountId);
    const row = this.fleetLedger.getMachine(accountId);
    if (!row || row.status !== 'running') return row && ledgerMachineToProvisioned(row, this.now);
    // Work that began while this was waiting keeps the machine: idling out is never worth a lost request.
    if (options.onlyIfIdle && (this.inFlight.has(accountId) || this.wakeInFlight.has(accountId))) {
      return ledgerMachineToProvisioned(row, this.now);
    }
    this.verifiedAwake.delete(accountId);
    // Registered in the same step as the check above, with nothing awaited between: from here a new request
    // sees the suspension and waits for it, ledger update included, before waking the machine again.
    const task = (async () => {
      const keys = await this.gatewayKeysPromise;
      await this.provisioner.suspendMachine(row.machineId, {
        ownerDid: accountId,
        tier: row.tier,
        gatewayPrivateKey: keys.privateKey,
      });
      this.syncedAwakeMachines.delete(accountId);
      return ledgerMachineToProvisioned(this.fleetLedger.markMachineSuspended(accountId), this.now);
    })();
    const settled = task.then(
      () => {},
      () => {},
    );
    this.suspending.set(accountId, settled);
    try {
      return await task;
    } finally {
      if (this.suspending.get(accountId) === settled) this.suspending.delete(accountId);
    }
  }

  async resolveOwnerEnclaveKey(
    ownerDid: string,
  ): Promise<{ machineId: string; enclavePublicKeyJwk: JsonWebKey } | undefined> {
    let machine = await this.ensureMachine(ownerDid);
    if (!machine.enclavePublicKeyJwk) {
      machine = await this.wakeMachine(ownerDid);
    }
    if (!machine.enclavePublicKeyJwk) return undefined;
    return {
      machineId: machine.machineId,
      enclavePublicKeyJwk: machine.enclavePublicKeyJwk,
    };
  }

  storeMachineDelegatedSession(input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  }): Promise<void> {
    return storeSessionOp(this, input);
  }

  evictMachineDelegatedSession(ownerDid: string, contextId: string): Promise<void> {
    return evictSessionOp(this, ownerDid, contextId);
  }

  executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult> {
    return executeDelegatedReadOp(this, input);
  }

  toPublicMachineStatus(machine: ProvisionedMachine, row?: FleetMachineState): MachineStatusView {
    return toPublicMachineStatus(machine, row);
  }

  /**
   * Returns public machine metadata and enclave attestation for `accountId`,
   * ensuring the machine record if missing or attestation is stale, without
   * waking a suspended container.
   */
  async getMachineStatus(accountId: string): Promise<MachineStatusView> {
    let ledgerMachine = this.fleetLedger.getMachine(accountId);
    const nowMs = Date.parse(this.now()) || Date.now();
    const attestationStale =
      !ledgerMachine?.enclaveAttestation || Date.parse(ledgerMachine.enclaveAttestation.expiresAt) <= nowMs + 300_000;
    let machine: ProvisionedMachine;
    if (!ledgerMachine || attestationStale) {
      machine = await this.ensureMachine(accountId);
      ledgerMachine = this.fleetLedger.getMachine(accountId)!;
    } else {
      machine = ledgerMachineToProvisioned(ledgerMachine, this.now);
    }
    return toPublicMachineStatus(machine, ledgerMachine);
  }

  purgeOwner(
    accountId: string,
    input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
  ): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
    return purgeOwnerOp(this, accountId, input);
  }

  private async drainLifecycle(accountId?: string): Promise<void> {
    const clear = () => {
      if (accountId) {
        this.clearIdleTimer(accountId);
        this.verifiedAwake.delete(accountId);
        this.syncedAwakeMachines.delete(accountId);
      } else {
        for (const timer of this.idleTimers.values()) clearTimeout(timer);
        this.idleTimers.clear();
        this.verifiedAwake.clear();
        this.syncedAwakeMachines.clear();
      }
    };
    clear();
    for (let round = 0; round < 4; round++) {
      const pending = accountId
        ? [
            this.wakeInFlight.get(accountId),
            this.suspending.get(accountId),
            this.backgroundSyncs.get(accountId),
          ].filter(Boolean)
        : [...this.wakeInFlight.values(), ...this.suspending.values(), ...this.backgroundSyncs.values()];
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
    clear();
  }

  async adminListMachines() {
    const ledgerRows = this.fleetLedger.listAllMachines();
    const [liveMachines, liveVolumes] = await Promise.all([
      this.provisioner.listLiveMachines?.().catch(() => null) ?? Promise.resolve(null),
      this.provisioner.listLiveVolumes?.().catch(() => null) ?? Promise.resolve(null),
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
        volumeSizeGb: vol?.sizeGb ?? WORKER_MACHINE_SPEC.volumeGb,
        orphaned: false,
      };
    });

    for (const live of liveMachines ?? []) {
      if (matchedLiveIds.has(live.id)) continue;
      const vol = volumeByMachineId.get(live.id);
      entries.push({
        machineId: live.id,
        volumeId: live.volumeId ?? vol?.id ?? '',
        accountId: null,
        region: live.region,
        tier: live.tier ?? 'standard',
        ledgerStatus: 'orphaned',
        liveState: live.state,
        activeComputeSeconds: 0,
        activeHours: 0,
        updatedAt: live.createdAt ?? this.now(),
        volumeSizeGb: vol?.sizeGb ?? WORKER_MACHINE_SPEC.volumeGb,
        orphaned: true,
        ...(live.name ? { name: live.name } : {}),
        ...(live.ownerDidHash ? { ownerDidHash: live.ownerDidHash } : {}),
      });
    }

    return {
      machines: entries,
      volumes: liveVolumes ?? [],
      controlPlaneConfigured: Boolean(this.provisioner.listLiveMachines),
    };
  }

  async adminDestroyMachine(machineIdOrAccountId: string, options: { deleteVolume?: boolean } = {}) {
    const deleteVolume = options.deleteVolume ?? true;
    const match = this.fleetLedger
      .listAllMachines()
      .find(m => m.machineId === machineIdOrAccountId || m.accountId === machineIdOrAccountId);

    if (match) {
      await this.drainLifecycle(match.accountId);
      const result = this.provisioner.destroyMachine
        ? await this.provisioner.destroyMachine(match.machineId, {
            deleteVolumeId: deleteVolume ? match.volumeId : undefined,
          })
        : { machineDestroyed: false, volumeDeleted: false };
      this.fleetLedger.deleteAccountMachine(match.accountId);
      return { machineId: match.machineId, accountId: match.accountId, ...result };
    }

    const live = (await this.provisioner.listLiveMachines?.().catch(() => [])) ?? [];
    const liveMatch = live.find(m => m.id === machineIdOrAccountId);
    const result = this.provisioner.destroyMachine
      ? await this.provisioner.destroyMachine(machineIdOrAccountId, {
          deleteVolumeId: deleteVolume ? liveMatch?.volumeId : undefined,
        })
      : { machineDestroyed: false, volumeDeleted: false };
    return { machineId: machineIdOrAccountId, accountId: null, ...result };
  }

  async adminDestroyAllMachines(options: { deleteVolumes?: boolean } = {}) {
    const deleteVolumes = options.deleteVolumes ?? true;
    const ledgerRows = this.fleetLedger.listAllMachines();
    await this.drainLifecycle();

    const targets = new Map<string, { machineId: string; volumeId?: string }>();
    for (const row of ledgerRows) {
      targets.set(row.machineId, { machineId: row.machineId, volumeId: row.volumeId });
    }
    const liveMachines = (await this.provisioner.listLiveMachines?.().catch(() => [])) ?? [];
    for (const m of liveMachines) {
      const prev = targets.get(m.id);
      targets.set(m.id, { machineId: m.id, volumeId: m.volumeId ?? prev?.volumeId });
    }

    let destroyedMachines = 0;
    let deletedVolumes = 0;

    if (this.provisioner.destroyMachine) {
      for (const target of targets.values()) {
        const res = await this.provisioner.destroyMachine(target.machineId, {
          deleteVolumeId: deleteVolumes ? target.volumeId : undefined,
        });
        if (res.machineDestroyed) destroyedMachines += 1;
        if (res.volumeDeleted) deletedVolumes += 1;
      }
    }

    if (deleteVolumes && this.provisioner.listLiveVolumes && this.provisioner.deleteVolume) {
      const remainingVols = await this.provisioner.listLiveVolumes().catch(() => []);
      for (const vol of remainingVols) {
        if (await this.provisioner.deleteVolume(vol.id).catch(() => false)) {
          deletedVolumes += 1;
        }
      }
    }

    const clearedLedgerRows = this.fleetLedger.clearAllMachines();
    return { destroyedMachines, deletedVolumes, clearedLedgerRows };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();

    const shutdown = (async () => {
      await this.jobRunner.close();
      this.jobs.close();
      if (this.backgroundSyncs.size > 0) {
        await Promise.allSettled([...this.backgroundSyncs.values()]);
        this.backgroundSyncs.clear();
      }
      if (this.ownsProvisioner && this.provisioner.close) {
        try {
          await this.provisioner.close();
        } catch {
          /* ignore provisioner close errors */
        }
      }
    })();

    this.closing = shutdown;
    return shutdown;
  }
}
