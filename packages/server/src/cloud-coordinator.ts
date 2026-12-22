import { TRANSPORT_REASONS } from './error-origin.js';
import { DEFAULT_DWN_ENDPOINTS } from './dwn-endpoints.js';
import { createHash, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConnectorRegistrationEntry,
  SealedMachineDelegatedSessionEnvelope,
} from '@briand/shared/capability-contract';
import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import { sha256BodyHex, signSplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';
import { FleetLedger, type FleetMachineState, type MachineStatus } from './fleet-ledger.js';
import type { MachineProvisioner, ProvisionedMachine } from './machine-provisioner.js';
import { loadOrCreateGatewaySigningKey } from './gateway-signing-key.js';
import {
  LocalWorkerMachineProvisioner,
  type LocalWorkerMachineProvisionerOptions,
} from './local-worker-provisioner.js';
import type {
  EnclaveDelegatedReadExecutor,
  MachineDelegatedReadOperation,
  MachineDelegatedReadResult,
} from './mcp/delegated-dwn-store.js';
import { MemoryMcpError } from './mcp/mcp-server.js';
import type { EnclaveDelegatedSessionBridge, SealedDelegatePayload } from './wallet-oauth/workload-sealer.js';
import type { UseBwrapMode } from './worker-sandbox.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, type JobDiagnosticEvent } from './background-job-runner.js';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';

export interface MachineStatusView {
  machineId: string;
  volumeId: string;
  region: string;
  state: 'suspended' | 'awake';
  status: MachineStatus;
  vcpus: number;
  memoryMb: number;
  volumeGb: number;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
  updatedAt?: string;
}

export interface CloudCoordinatorOptions {
  fleetLedger: FleetLedger;
  provisioner?: MachineProvisioner;
  lotsRootDir?: string;
  defaultDwnEndpoints?: string[];
  idleTimeoutMs?: number;
  idleTimeoutSeconds?: number;
  gatewaySigningKeyPair?: {
    privateKey: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  };
  useBwrap?: UseBwrapMode;
  bwrapBinary?: string;
  dwnSessionPoolOptions?: LocalWorkerMachineProvisionerOptions['dwnSessionPoolOptions'];
  oauthMasterKey?: string;
  fetchImpl?: typeof fetch;
  /** How long a request to an account's machine may go unanswered: access checks, wallet reads and writes, app builds. */
  machineRequestTimeouts?: Partial<{ check: number; data: number; build: number }>;
  /** Operations and wakes at least this slow are logged with where the time went. */
  slowOperationMs?: number;
  /** Optional entitlement hook checked before provisioning or waking an account worker VM. */
  beforeMachineWake?: (accountId: string) => void | Promise<void>;
  /** Optional non-sensitive diagnostic hook for background job attempt failures and runner alerts. */
  onJobDiagnostic?: (event: JobDiagnosticEvent) => void;
  now?: () => string;
}

/** Durable queue kinds for operations delivered to a worker machine on its next wake. */
const MACHINE_OP_DELEGATED_SESSION = 'delegated-session';
const MACHINE_OP_PURGE = 'purge';

interface QueuedDelegatedSession {
  contextId: string;
  grantGeneration: number;
  allowedProtocols: string[];
  envelope: SealedMachineDelegatedSessionEnvelope;
}

interface QueuedPurge {
  recordIds: string[];
  conversationIds: string[];
  jobIds?: string[];
}

interface GatewaySigningKeys {
  privateKey: CryptoKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

/**
 * Associates an ephemeral local machine root directory with a `FleetLedger` instance when
 * `lotsRootDir` is omitted, so simulated Gateway restarts sharing the same `FleetLedger`
 * reconnect to the same `/data` directories without leaking state across unrelated tests.
 */
const defaultRootByLedger = new WeakMap<FleetLedger, string>();
const defaultTriggerKeyByLedger = new WeakMap<FleetLedger, Buffer>();

/** The request never got an answer from the worker (as opposed to the worker refusing it). */
/** How long a machine that answered is trusted to still be up without asking the provisioner again. Well under the idle time. */
const VERIFIED_AWAKE_MS = 45_000;
function isWorkerUnreachable(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === 'WORKER_TIMEOUT' || code === 'WORKER_UNREACHABLE';
}

function resolveDefaultTriggerMasterSecret(ledger: FleetLedger, explicitKey?: string): Buffer {
  const candidate = explicitKey || process.env.ENBOX_OAUTH_MASTER_KEY;
  if (candidate && candidate.length > 0) {
    return Buffer.from(candidate, 'utf8');
  }
  if (ledger.databasePath !== ':memory:') {
    const path = `${ledger.databasePath}.local-key`;
    try {
      writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error('The local background storage key is invalid.');
    return key;
  }
  let fallback = defaultTriggerKeyByLedger.get(ledger);
  if (!fallback) {
    fallback = randomBytes(32);
    defaultTriggerKeyByLedger.set(ledger, fallback);
  }
  return fallback;
}

function resolveDefaultLotsRootDir(ledger: FleetLedger): string {
  let existing = defaultRootByLedger.get(ledger);
  if (!existing) {
    existing = mkdtempSync(join(tmpdir(), 'enbox-split-plane-'));
    try {
      chmodSync(existing, 0o700);
    } catch {
      /* non-POSIX fallback */
    }
    defaultRootByLedger.set(ledger, existing);
  }
  return existing;
}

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
  private readonly fetchImpl: typeof fetch;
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
    if (!this.fleetLedger.getMachine(accountId))
      throw new MemoryMcpError('Connect your wallet before starting this operation.', 401, 'NO_DELEGATED_SESSION');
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
    return this.whileActive(accountId, async () => {
      for (let attempt = 1; ; attempt++) {
        const began = performance.now();
        const machine = await this.wakeMachine(accountId);
        const sent = performance.now();
        options.signal?.throwIfAborted();
        options.assertActive?.();
        try {
          const response = await this.sendSignedMachineRequest<{
            result: BackgroundDataResult;
            timing?: { workerMs?: number; sessionMs?: number };
          }>(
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
          if (ms >= this.slowOperationMs)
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
      const response = await this.sendSignedMachineRequest<{ artifact: AppArtifact }>(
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
      await this.sendSignedMachineRequest<{ ok: boolean }>(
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

  /** Keeps the account's machine awake while `work` runs, then re-arms idle suspension. */
  private async whileActive<T>(accountId: string, work: () => Promise<T>): Promise<T> {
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

  private fullOwnerHash(accountId: string): string {
    return createHash('sha256').update(accountId).digest('hex');
  }

  async getTrustedSpirePublicKeyJwk(): Promise<{ kty: 'OKP'; crv: 'Ed25519'; x: string }> {
    const keys = await this.gatewayKeysPromise;
    return keys.publicKeyJwk;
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

  private ledgerMachineToProvisioned(row: FleetMachineState): ProvisionedMachine {
    const nowMs = Date.parse(this.now()) || Date.now();
    const validAttestation =
      row.enclaveAttestation && Date.parse(row.enclaveAttestation.expiresAt) > nowMs
        ? row.enclaveAttestation
        : undefined;
    return {
      machineId: row.machineId,
      volumeId: row.volumeId,
      region: row.region,
      state: row.status === 'running' ? 'awake' : 'suspended',
      vcpus: Math.max(2, row.tierSpec.cpus),
      memoryMb: Math.max(2048, row.tierSpec.memoryMb),
      volumeGb: Math.max(2, row.tierSpec.volumeGb),
      ...(row.internalUrl ? { internalUrl: row.internalUrl } : {}),
      ...(row.enclavePublicKeyJwk ? { enclavePublicKeyJwk: row.enclavePublicKeyJwk } : {}),
      ...(row.coordinatorPublicKeyJwk ? { coordinatorPublicKeyJwk: row.coordinatorPublicKeyJwk } : {}),
      ...(validAttestation ? { enclaveAttestation: validAttestation } : {}),
    };
  }

  async ensureMachine(accountId: string, tier?: string): Promise<ProvisionedMachine> {
    await this.beforeMachineWake?.(accountId);
    const existing = this.fleetLedger.getMachine(accountId);
    const targetTier = tier ?? existing?.tier ?? 'standard';
    const keys = await this.gatewayKeysPromise;
    const provisioned = await this.provisioner.ensureMachine({
      ownerDid: accountId,
      accountId,
      ownerDidHash: this.fullOwnerHash(accountId),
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
        if ('envelope' in op.payload && op.payload.envelope.machineId !== provisioned.machineId)
          this.fleetLedger.deleteMachineOp(op.opId);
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
    return this.ledgerMachineToProvisioned(row);
  }

  async wakeMachine(accountId: string): Promise<ProvisionedMachine> {
    await this.beforeMachineWake?.(accountId);
    this.clearIdleTimer(accountId);
    const inflight = this.wakeInFlight.get(accountId);
    if (inflight) {
      return inflight;
    }
    // A machine that proved it was up moments ago, with nothing queued for it and no suspension since, is used
    // as it is. Asking the provisioner about it and probing its health before every operation made a burst of work (saving
    // a dozen records) spend most of its time on those checks. Only this gateway suspends machines, so the
    // answer cannot have changed; if the machine has gone anyway, the request fails fast and clears this.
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
        return this.ledgerMachineToProvisioned(row);
      }
    }

    const wakeTask = (async (): Promise<ProvisionedMachine> => {
      // Let a suspension that has already begun finish; then this wake sees a suspended machine and starts it.
      // The provisioner bounds its own calls; the cap here is so that nothing can keep an account from waking.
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
          // A wake that failed may still have started the machine: the runtime may have completed a start after this side gave
          // up on it, and the machine then ran for ten minutes recorded as suspended, so nothing suspended it.
          // Record it as running. It is then owed a suspension, by the idle timer or after a restart, and
          // suspending a machine that never came up does nothing.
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

      const provisionResult = this.ledgerMachineToProvisioned(updated);
      const awake = Date.now();

      if (!this.syncedAwakeMachines.has(accountId) || this.fleetLedger.countMachineOps(accountId) > 0) {
        await this.syncStateToAwakeMachine(accountId, provisionResult);
      }

      // Where a slow wake spent its time: waiting out a suspension, finding/ensuring the container (lookupMs),
      // starting it and seeing it healthy (startMs), and handing it what was queued (syncMs).
      const ms = Date.now() - began;
      if (ms >= this.slowOperationMs)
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
    const pendingSync = this.backgroundSyncs.get(accountId);
    if (pendingSync) {
      await pendingSync.catch(() => {});
    }
    await this.suspending.get(accountId);
    const row = this.fleetLedger.getMachine(accountId);
    if (!row || row.status !== 'running') return row && this.ledgerMachineToProvisioned(row);
    // Work that began while this was waiting keeps the machine: idling out is never worth a lost request.
    if (options.onlyIfIdle && (this.inFlight.has(accountId) || this.wakeInFlight.has(accountId)))
      return this.ledgerMachineToProvisioned(row);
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
      return this.ledgerMachineToProvisioned(this.fleetLedger.markMachineSuspended(accountId));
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

  async resolveOwnerEnclaveKey(ownerDid: string): Promise<
    | {
        machineId: string;
        enclavePublicKeyJwk: JsonWebKey;
      }
    | undefined
  > {
    let machine = await this.ensureMachine(ownerDid);
    if (!machine.enclavePublicKeyJwk) {
      machine = await this.wakeMachine(ownerDid);
    }
    if (!machine.enclavePublicKeyJwk) {
      return undefined;
    }
    return {
      machineId: machine.machineId,
      enclavePublicKeyJwk: machine.enclavePublicKeyJwk,
    };
  }

  async storeMachineDelegatedSession(input: {
    ownerDid: string;
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  }): Promise<void> {
    const payload: QueuedDelegatedSession = {
      contextId: input.contextId,
      grantGeneration: input.grantGeneration,
      allowedProtocols: [...input.allowedProtocols],
      envelope: input.envelope,
    };
    // Persist first so a Gateway restart or unreachable machine never drops the session.
    const opId = this.fleetLedger.enqueueMachineOp({
      accountId: input.ownerDid,
      kind: MACHINE_OP_DELEGATED_SESSION,
      dedupeKey: input.contextId,
      payload,
    });

    this.syncedAwakeMachines.delete(input.ownerDid);
    const ledgerMachine = this.fleetLedger.getMachine(input.ownerDid);
    if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
      const machine = this.ledgerMachineToProvisioned(ledgerMachine);
      try {
        await this.sendSignedMachineRequest(
          input.ownerDid,
          machine,
          'POST',
          '/internal/worker/dwn/delegated-session',
          payload,
        );
        this.fleetLedger.deleteMachineOp(opId);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 400 || status === 403 || status === 409) {
          this.fleetLedger.deleteMachineOp(opId);
          console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_DELEGATED_SESSION, status }));
        }
        throw error;
      }
    }
  }

  async evictMachineDelegatedSession(ownerDid: string, contextId: string): Promise<void> {
    const opId = this.fleetLedger.enqueueMachineOp({
      accountId: ownerDid,
      kind: MACHINE_OP_DELEGATED_SESSION,
      dedupeKey: contextId,
      payload: { contextId, evict: true },
    });
    this.syncedAwakeMachines.delete(ownerDid);
    const ledgerMachine = this.fleetLedger.getMachine(ownerDid);
    if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
      const machine = this.ledgerMachineToProvisioned(ledgerMachine);
      await this.sendSignedMachineRequest(ownerDid, machine, 'DELETE', '/internal/worker/dwn/delegated-session', {
        contextId,
      })
        .then(() => this.fleetLedger.deleteMachineOp(opId))
        .catch(() => {});
    }
  }

  async executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult> {
    if (!input.unsealed.enclaveDelegatedEnvelope) {
      throw new Error(`Connector "${input.entry.entryId}" has no enclave-sealed delegated session envelope.`);
    }
    const machine = await this.wakeMachine(input.ownerDid);
    if (input.unsealed.enclaveDelegatedEnvelope.machineId !== machine.machineId)
      throw new MemoryMcpError(
        'This connector was authorized for an earlier worker machine. Renew its wallet access in Briand.',
        401,
        'NO_DELEGATED_SESSION',
      );
    const invokeRead = async () =>
      this.sendSignedMachineRequest<{ ok: true; result: MachineDelegatedReadResult }>(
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
        await this.sendSignedMachineRequest(input.ownerDid, machine, 'POST', '/internal/worker/dwn/delegated-session', {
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

  private async sendSignedMachineRequest<T>(
    accountId: string,
    machine: ProvisionedMachine,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<T> {
    if (!machine.internalUrl) {
      throw new Error(`Worker Machine ${machine.machineId} does not expose an internalUrl while ${machine.state}.`);
    }
    const keys = await this.gatewayKeysPromise;
    const ledgerMachine = this.fleetLedger.getMachine(accountId);
    const hasBody = method === 'POST' || method === 'DELETE';
    const bodyStr = hasBody ? JSON.stringify(body ?? {}) : '';
    const bodySha256 = await sha256BodyHex(bodyStr);
    const nowSec = Math.floor(Date.now() / 1000);
    const claims: GatewayToMachineClaims = {
      purpose: 'enbox-gateway-to-machine-v1',
      iss: 'enbox-gateway',
      aud: machine.machineId,
      ownerDid: accountId,
      ownerDidHash: this.fullOwnerHash(accountId),
      tier: ledgerMachine?.tier ?? 'starter',
      method,
      path,
      bodySha256,
      iat: nowSec,
      exp: nowSec + 120,
      jti: randomUUID(),
    };
    const token = await signSplitPlaneAssertion(claims, keys.privateKey);
    // Without a deadline of its own this waits out the HTTP client's five minutes when a machine stops answering.
    const deadline = AbortSignal.timeout(timeoutMs);
    let res: Response, json: Record<string, any>;
    try {
      res = await this.fetchImpl(`${machine.internalUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        ...(hasBody ? { body: bodyStr } : {}),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      json = (await res.json()) as Record<string, any>;
    } catch (error) {
      if (signal?.aborted) throw error;
      // Whatever the reason, the machine can no longer be taken on trust: the next request checks it properly.
      this.verifiedAwake.delete(accountId);
      if (deadline.aborted) {
        console.warn(JSON.stringify({ event: 'worker_request_timeout', path, ms: timeoutMs }));
        throw Object.assign(new Error('Briand’s worker for your account did not answer in time. Try again.'), {
          status: 504,
          code: 'WORKER_TIMEOUT',
        });
      }
      // A refused or reset connection: the machine was not reachable at all.
      if (error instanceof TypeError)
        throw Object.assign(new Error('Briand’s worker for your account could not be reached. Try again.'), {
          status: 503,
          code: 'WORKER_UNREACHABLE',
          cause: error,
        });
      throw error;
    }
    // It answered, so it is up: keep trusting it through a burst of requests.
    if (this.verifiedAwake.has(accountId)) this.verifiedAwake.set(accountId, Date.now());
    if (!res.ok || json.ok === false) {
      const err = new Error(
        String(json.error ?? `Worker Machine request ${method} ${path} failed (${res.status}).`),
      ) as Error & {
        status?: number;
        code?: string;
        verification?: unknown;
      };
      err.status = res.status;
      if (typeof json.code === 'string') err.code = json.code;
      if (json.verification && typeof json.verification === 'object') err.verification = json.verification;
      // Where in the worker an unexpected error came from (a place, never its text).
      if (typeof json.at === 'string') (err as { workerAt?: string }).workerAt = json.at.slice(0, 80);
      if (Array.isArray(json.transport))
        (err as { transport?: string[] }).transport = json.transport.filter((reason: unknown): reason is string =>
          (TRANSPORT_REASONS as readonly unknown[]).includes(reason),
        );
      throw err;
    }
    return json as T;
  }

  private async syncStateToAwakeMachine(accountId: string, machine: ProvisionedMachine): Promise<void> {
    if (!machine.internalUrl) return;

    // Deliver queued operations in order; each is removed only after the machine accepts it,
    // so a failure mid-sync leaves the remainder queued for the next wake.
    for (const op of this.fleetLedger.listMachineOps<QueuedDelegatedSession | { contextId: string; evict: true }>(
      accountId,
      MACHINE_OP_DELEGATED_SESSION,
    )) {
      try {
        await this.sendSignedMachineRequest(
          accountId,
          machine,
          'evict' in op.payload ? 'DELETE' : 'POST',
          '/internal/worker/dwn/delegated-session',
          op.payload,
        );
        this.fleetLedger.deleteMachineOp(op.opId);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 400 || status === 403 || status === 409) {
          this.fleetLedger.deleteMachineOp(op.opId);
          console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_DELEGATED_SESSION, status }));
          continue;
        }
        throw error;
      }
    }

    for (const op of this.fleetLedger.listMachineOps<QueuedPurge>(accountId, MACHINE_OP_PURGE)) {
      try {
        await this.sendSignedMachineRequest(accountId, machine, 'POST', '/internal/worker/purge', op.payload);
        this.fleetLedger.deleteMachineOp(op.opId);
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 400 || status === 403 || status === 409) {
          this.fleetLedger.deleteMachineOp(op.opId);
          console.warn(JSON.stringify({ event: 'machine_op_dropped', kind: MACHINE_OP_PURGE, status }));
          continue;
        }
        throw error;
      }
    }

    this.syncedAwakeMachines.add(accountId);
  }

  toPublicMachineStatus(machine: ProvisionedMachine, row?: FleetMachineState): MachineStatusView {
    const { internalUrl: _internalUrl, ...rest } = machine;
    return {
      ...rest,
      status: row?.status ?? (machine.state === 'awake' ? 'running' : 'suspended'),
      ...(row?.updatedAt ? { updatedAt: row.updatedAt } : {}),
    };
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
      machine = this.ledgerMachineToProvisioned(ledgerMachine);
    }
    return this.toPublicMachineStatus(machine, ledgerMachine);
  }

  /**
   * Cascading Clean Forget for an account: forgets matching background job sources,
   * cancels active jobs referencing them, and propagates the forget-set to the
   * single-tenant Worker Machine (`BackgroundDwnStore.forget`) immediately if awake
   * or durably queued for its next wake.
   */
  purgeOwner(
    accountId: string,
    input: { recordIds: readonly string[]; conversationIds?: readonly string[] },
  ): { ok: true; forgottenCount: number; forgottenJobIds: string[] } {
    const cleanRecordIds = [...new Set(input.recordIds.filter(Boolean))];
    const cleanConvIds = [...new Set((input.conversationIds ?? []).filter(Boolean))];
    const jobIds = this.jobs.forgetSources(accountId, [...cleanRecordIds, ...cleanConvIds]);
    for (const id of jobIds) this.jobRunner.cancel(accountId, id);

    if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
      const opId = this.fleetLedger.enqueueMachineOp({
        accountId,
        kind: MACHINE_OP_PURGE,
        payload: { recordIds: cleanRecordIds, conversationIds: cleanConvIds, jobIds } satisfies QueuedPurge,
      });
      this.syncedAwakeMachines.delete(accountId);
      const ledgerMachine = this.fleetLedger.getMachine(accountId);
      if (ledgerMachine?.status === 'running' && ledgerMachine.internalUrl) {
        const machine = this.ledgerMachineToProvisioned(ledgerMachine);
        const bg = this.sendSignedMachineRequest(accountId, machine, 'POST', '/internal/worker/purge', {
          recordIds: cleanRecordIds,
          conversationIds: cleanConvIds,
          jobIds,
        })
          .then(() => {
            if (this.closed) return;
            this.fleetLedger.deleteMachineOp(opId);
          })
          .catch(() => {
            /* Already queued durably for the next wake. */
          })
          .finally(() => {
            if (this.backgroundSyncs.get(accountId) === bg) {
              this.backgroundSyncs.delete(accountId);
            }
          });
        this.backgroundSyncs.set(accountId, bg);
      }
    }

    return {
      ok: true,
      forgottenCount: jobIds.length,
      forgottenJobIds: jobIds,
    };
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
        updatedAt: live.createdAt ?? this.now(),
        volumeSizeGb: vol?.sizeGb ?? 2,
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
    const all = this.fleetLedger.listAllMachines();
    const match = all.find(m => m.machineId === machineIdOrAccountId || m.accountId === machineIdOrAccountId);

    if (match) {
      this.clearIdleTimer(match.accountId);
      this.verifiedAwake.delete(match.accountId);
      this.syncedAwakeMachines.delete(match.accountId);
      await this.suspending.get(match.accountId)?.catch(() => {});
      await this.backgroundSyncs.get(match.accountId)?.catch(() => {});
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
    const liveVolId = liveMatch?.volumeId;
    const result = this.provisioner.destroyMachine
      ? await this.provisioner.destroyMachine(machineIdOrAccountId, {
          deleteVolumeId: deleteVolume ? liveVolId : undefined,
        })
      : { machineDestroyed: false, volumeDeleted: false };
    return { machineId: machineIdOrAccountId, accountId: null, ...result };
  }

  async adminDestroyAllMachines(options: { deleteVolumes?: boolean } = {}) {
    const deleteVolumes = options.deleteVolumes ?? true;
    const ledgerRows = this.fleetLedger.listAllMachines();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.verifiedAwake.clear();
    this.syncedAwakeMachines.clear();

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
