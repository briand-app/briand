import { hkdfSync } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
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
import type { MachineProvisioner, ProvisionedMachine } from '../machine-provisioner.js';
import { MemoryMcpError } from '../mcp/server/index.js';
import type {
  EnclaveDelegatedReadExecutor,
  MachineDelegatedReadOperation,
  MachineDelegatedReadResult,
} from '../mcp/stores/index.js';
import type { EnclaveDelegatedSessionBridge, SealedDelegatePayload } from '../wallet-oauth/workload-sealer.js';
import {
  adminDestroyAllMachines as destroyAllMachinesOp,
  adminDestroyMachine as destroyMachineOp,
  adminListMachines as listMachinesOp,
  type AdminMachineDeps,
} from './admin.js';
import {
  evictMachineDelegatedSession as evictSessionOp,
  executeDelegatedRead as executeDelegatedReadOp,
  purgeOwner as purgeOwnerOp,
  storeMachineDelegatedSession as storeSessionOp,
} from './delegated-sessions.js';
import {
  clearIdleTimer,
  ensureMachine as ensureMachineOp,
  getMachineStatus as getMachineStatusOp,
  resolveOwnerEnclaveKey as resolveOwnerEnclaveKeyOp,
  scheduleIdleSuspendIfNeeded,
  suspendMachine as suspendMachineOp,
  wakeMachine as wakeMachineOp,
  whileActive,
  type MachineLifecycleDeps,
} from './lifecycle.js';
import { sendSignedMachineRequest } from './machine-rpc.js';
import {
  isWorkerUnreachable,
  resolveDefaultLotsRootDir,
  resolveDefaultTriggerMasterSecret,
  toPublicMachineStatus,
  type CloudCoordinatorOptions,
  type GatewaySigningKeys,
  type MachineRpcContext,
  type MachineStatusView,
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
 * - Maintains a key-free read mirror of `WorkerNodeDwnState` in `FleetLedger` so
 *   `GET /api/fleet/status` and `GET /api/fleet/workers/:slot` respond in `<2ms`
 *   without waking suspended Worker Machines ($0/hr idle compute).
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
  private fetchImpl: typeof fetch;
  private readonly requestTimeouts: { check: number; data: number; build: number };
  private readonly slowOperationMs: number;
  private readonly beforeMachineWake?: (accountId: string) => void | Promise<void>;
  private readonly now: () => string;

  private readonly gatewayKeysPromise: Promise<GatewaySigningKeys>;

  /** Machine operations in flight per account; a busy machine is never idle-suspended. */
  private readonly inFlight = new Map<string, number>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly syncedAwakeMachines = new Set<string>();
  private readonly backgroundSyncs = new Map<string, Promise<void>>();
  private readonly wakeInFlight = new Map<string, Promise<ProvisionedMachine>>();
  /** Suspensions under way. A wake waits for one to finish: a request sent to a machine that is being frozen is never answered. */
  private readonly suspending = new Map<string, Promise<void>>();
  /** When each account's machine last proved it was up, by passing a wake or answering a request. */
  private readonly verifiedAwake = new Map<string, number>();
  private readonly triggerMasterSecret: Buffer;
  private readonly rpcCtx: MachineRpcContext;
  private readonly lifecycleDeps: MachineLifecycleDeps;
  private closed = false;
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
    const gatewayKeysPromise = options.gatewaySigningKeyPair
      ? Promise.resolve(options.gatewaySigningKeyPair)
      : loadOrCreateGatewaySigningKey(
          options.fleetLedger,
          explicitMasterKey ? Buffer.from(explicitMasterKey, 'utf8') : undefined,
        );
    this.gatewayKeysPromise = gatewayKeysPromise;

    this.rpcCtx = {
      fleetLedger: this.fleetLedger,
      gatewayKeysPromise: this.gatewayKeysPromise,
      syncedAwakeMachines: this.syncedAwakeMachines,
      verifiedAwake: this.verifiedAwake,
      getFetch: () => this.fetchImpl,
    };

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

    this.lifecycleDeps = {
      rpcCtx: this.rpcCtx,
      provisioner: this.provisioner,
      inFlight: this.inFlight,
      idleTimers: this.idleTimers,
      backgroundSyncs: this.backgroundSyncs,
      wakeInFlight: this.wakeInFlight,
      suspending: this.suspending,
      idleTimeoutMs: this.idleTimeoutMs,
      slowOperationMs: this.slowOperationMs,
      beforeMachineWake: this.beforeMachineWake,
      now: this.now,
      isClosed: () => this.closed,
    };

    if (provisioner instanceof LocalWorkerMachineProvisioner) {
      void gatewayKeysPromise.then(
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
    const readOnly =
      request.operation === 'status' ||
      request.operation === 'check-access' ||
      request.operation === 'query' ||
      request.operation === 'exists' ||
      request.operation === 'read-file' ||
      request.operation === 'notebook-read';
    const timeoutMs =
      request.operation === 'status' || request.operation === 'check-access'
        ? this.requestTimeouts.check
        : this.requestTimeouts.data;
    return whileActive(this.lifecycleDeps, accountId, async () => {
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
            this.rpcCtx,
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
    return whileActive(this.lifecycleDeps, accountId, async () => {
      const machine = await this.wakeMachine(accountId);
      signal?.throwIfAborted();
      const response = await sendSignedMachineRequest<{ artifact: AppArtifact }>(
        this.rpcCtx,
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
    await whileActive(this.lifecycleDeps, accountId, async () => {
      const machine = await this.wakeMachine(accountId);
      signal?.throwIfAborted();
      await sendSignedMachineRequest<{ ok: boolean }>(
        this.rpcCtx,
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
      scheduleIdleSuspendIfNeeded(this.lifecycleDeps, accountId);
    }
    return accounts;
  }

  ensureMachine(accountId: string, tier?: string): Promise<ProvisionedMachine> {
    return ensureMachineOp(this.lifecycleDeps, accountId, tier);
  }

  wakeMachine(accountId: string): Promise<ProvisionedMachine> {
    return wakeMachineOp(this.lifecycleDeps, accountId);
  }

  suspendMachine(accountId: string, options: { onlyIfIdle?: boolean } = {}): Promise<ProvisionedMachine | undefined> {
    return suspendMachineOp(this.lifecycleDeps, accountId, options);
  }

  resolveOwnerEnclaveKey(
    ownerDid: string,
  ): Promise<{ machineId: string; enclavePublicKeyJwk: JsonWebKey } | undefined> {
    return resolveOwnerEnclaveKeyOp(this.lifecycleDeps, ownerDid);
  }

  storeMachineDelegatedSession(input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  }): Promise<void> {
    return storeSessionOp(this.rpcCtx, this.now, input);
  }

  evictMachineDelegatedSession(ownerDid: string, contextId: string): Promise<void> {
    return evictSessionOp(this.rpcCtx, this.now, ownerDid, contextId);
  }

  executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult> {
    return executeDelegatedReadOp(this.rpcCtx, accountId => this.wakeMachine(accountId), input);
  }

  toPublicMachineStatus(machine: ProvisionedMachine, row?: FleetMachineState): MachineStatusView {
    return toPublicMachineStatus(machine, row);
  }

  getMachineStatus(accountId: string): Promise<MachineStatusView> {
    return getMachineStatusOp(this.lifecycleDeps, accountId);
  }

  purgeOwner(
    accountId: string,
    input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
  ): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
    return purgeOwnerOp(
      this.rpcCtx,
      {
        jobs: this.jobs,
        jobRunner: this.jobRunner,
        backgroundSyncs: this.backgroundSyncs,
        now: this.now,
        isClosed: () => this.closed,
      },
      accountId,
      input,
    );
  }

  private adminDeps(): AdminMachineDeps {
    return {
      fleetLedger: this.fleetLedger,
      provisioner: this.provisioner,
      idleTimers: this.idleTimers,
      verifiedAwake: this.verifiedAwake,
      syncedAwakeMachines: this.syncedAwakeMachines,
      suspending: this.suspending,
      backgroundSyncs: this.backgroundSyncs,
      clearIdleTimer: accountId => clearIdleTimer(this.lifecycleDeps, accountId),
      now: this.now,
    };
  }

  adminListMachines() {
    return listMachinesOp(this.fleetLedger, this.provisioner, this.now);
  }

  adminDestroyMachine(machineIdOrAccountId: string, options: { deleteVolume?: boolean } = {}) {
    return destroyMachineOp(this.adminDeps(), machineIdOrAccountId, options);
  }

  adminDestroyAllMachines(options: { deleteVolumes?: boolean } = {}) {
    return destroyAllMachinesOp(this.adminDeps(), options);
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
