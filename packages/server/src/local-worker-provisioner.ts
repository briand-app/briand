import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { EnclaveAttestationProvider } from '@briand/shared/enclave-attestation';
import { FLEET_TIERS, type FleetTierId } from '@briand/shared/fleet-tiers';
import {
  sha256BodyHex,
  signSplitPlaneAssertion,
  type GatewayToMachineClaims,
} from '@briand/shared/split-plane-auth';
import type {
  EnsureMachineInput,
  MachineProvisioner,
  ProvisionedMachine,
  SuspendMachineOptions,
  WakeMachineOptions,
  WakeMachineResult,
} from './machine-provisioner.js';
import {
  WorkerMachineRuntime,
  ensureSealedMachinePublicKeys,
  issueSealedMachineAttestation,
} from './worker-machine-runtime.js';
import { WorkerMachineServer } from './worker-machine-server.js';
import type { UseBwrapMode } from './worker-sandbox.js';

export interface LocalWorkerMachineProvisionerOptions {
  rootDir?: string;
  region?: string;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  defaultDwnEndpoints?: string[];
  useBwrap?: UseBwrapMode;
  bwrapBinary?: string;
  attestationProvider?: EnclaveAttestationProvider;
  dwnSessionPoolOptions?: {
    production?: boolean;
    didResolver?: ConnectAuthenticationResolver;
    didDhtNetwork?: DidDhtNetworkConfig;
    rpcClient?: EnboxRpc;
  };
  now?: () => string;
}

interface LocalMachineEntry {
  ownerDid: string;
  ownerDidHash: string;
  tier: FleetTierId;
  dataDir: string;
  machine: ProvisionedMachine;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  activeServer?: WorkerMachineServer;
  wakeInFlight?: Promise<WakeMachineResult>;
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    /* non-POSIX fallback */
  }
}

/**
 * Local split-plane `MachineProvisioner` for development and integration testing.
 * Spawns a real single-tenant `WorkerMachineRuntime` + `WorkerMachineServer` on an
 * ephemeral loopback port (`127.0.0.1:0`) per `ownerDid` with its own isolated
 * `<rootDir>/machines/<ownerHash16>/data` directory (`0700`).
 *
 * Suspending a machine genuinely closes its `WorkerMachineServer` (`ECONNREFUSED`),
 * flushes SQLite WAL, and clears all in-memory non-extractable `CryptoKey`s; waking
 * cold-boots a fresh `WorkerMachineRuntime` + `WorkerMachineServer` from `/data`.
 */
export class LocalWorkerMachineProvisioner implements MachineProvisioner {
  private readonly rootDir: string;
  private readonly region: string;
  private defaultGatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  private readonly defaultDwnEndpoints?: string[];
  private readonly useBwrap?: UseBwrapMode;
  private readonly bwrapBinary?: string;
  private readonly attestationProvider?: EnclaveAttestationProvider;
  private readonly dwnSessionPoolOptions?: LocalWorkerMachineProvisionerOptions['dwnSessionPoolOptions'];
  private readonly now: () => string;

  private readonly byMachineId = new Map<string, LocalMachineEntry>();
  private readonly byOwnerDid = new Map<string, string>();
  private readonly ensureInFlight = new Map<string, Promise<ProvisionedMachine>>();

  constructor(options: LocalWorkerMachineProvisionerOptions = {}) {
    this.rootDir = options.rootDir ?? join(tmpdir(), 'enbox-local-worker-machines');
    ensureDir0700(this.rootDir);
    this.region = options.region ?? 'iad';
    this.defaultGatewayPublicKeyJwk = options.gatewayPublicKeyJwk;
    this.defaultDwnEndpoints = options.defaultDwnEndpoints;
    this.useBwrap = options.useBwrap;
    this.bwrapBinary = options.bwrapBinary;
    this.attestationProvider = options.attestationProvider;
    this.dwnSessionPoolOptions = options.dwnSessionPoolOptions;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  setGatewayDefaults(defaults: {
    gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }): void {
    if (defaults.gatewayPublicKeyJwk) {
      this.defaultGatewayPublicKeyJwk = defaults.gatewayPublicKeyJwk;
    }
  }

  getActiveMachineServer(machineId: string): WorkerMachineServer | undefined {
    return this.byMachineId.get(machineId)?.activeServer;
  }

  getMachineDataDir(machineId: string): string | undefined {
    return this.byMachineId.get(machineId)?.dataDir;
  }

  async ensureMachine(input: EnsureMachineInput): Promise<ProvisionedMachine> {
    const ownerDid = (input.ownerDid ?? input.accountId ?? '').trim();
    if (!ownerDid) {
      throw new Error('LocalWorkerMachineProvisioner.ensureMachine requires ownerDid (or accountId).');
    }
    const pendingEnsure = this.ensureInFlight.get(ownerDid);
    if (pendingEnsure) {
      await pendingEnsure;
    }
    const spec = FLEET_TIERS[input.tier];
    const existingMachineId = this.byOwnerDid.get(ownerDid);
    if (existingMachineId && this.byMachineId.has(existingMachineId)) {
      const existing = this.byMachineId.get(existingMachineId)!;
      existing.tier = input.tier;
      existing.machine.vcpus = Math.max(2, spec.cpus);
      existing.machine.memoryMb = Math.max(2048, spec.memoryMb);
      existing.machine.volumeGb = Math.max(2, spec.volumeGb);
      if (input.gatewayPublicKeyJwk) existing.gatewayPublicKeyJwk = input.gatewayPublicKeyJwk;
      const nowMs = Date.parse(this.now()) || Date.now();
      const attExpiresMs = existing.machine.enclaveAttestation
        ? Date.parse(existing.machine.enclaveAttestation.expiresAt)
        : 0;
      if (!existing.machine.enclaveAttestation || !Number.isFinite(attExpiresMs) || attExpiresMs <= nowMs + 300_000) {
        existing.machine.enclaveAttestation = this.attestationProvider
          ? await this.attestationProvider.issueAttestation()
          : await issueSealedMachineAttestation(existing.dataDir, ownerDid, existing.machine.machineId, {
              now: () => Date.parse(this.now()) || Date.now(),
            });
      }
      return structuredClone(existing.machine);
    }

    const createTask = (async (): Promise<ProvisionedMachine> => {
      const ownerDidHash = input.ownerDidHash ?? createHash('sha256').update(ownerDid).digest('hex');
      const ownerHash16 = ownerDidHash.slice(0, 16);
      const machineId = `vm-${ownerHash16}`;
      const volumeId = `vol-${ownerHash16}`;
      const machineDir = join(this.rootDir, 'machines', ownerHash16);
      const dataDir = join(machineDir, 'data');
      ensureDir0700(machineDir);
      ensureDir0700(dataDir);

      const publicKeys = await ensureSealedMachinePublicKeys(dataDir, ownerDid, machineId);
      const enclaveAttestation = this.attestationProvider
        ? await this.attestationProvider.issueAttestation()
        : await issueSealedMachineAttestation(dataDir, ownerDid, machineId, {
            now: () => Date.parse(this.now()) || Date.now(),
          });
      const machine: ProvisionedMachine = {
        machineId,
        volumeId,
        region: this.region,
        state: 'suspended',
        vcpus: Math.max(2, spec.cpus),
        memoryMb: Math.max(2048, spec.memoryMb),
        volumeGb: Math.max(2, spec.volumeGb),
        enclavePublicKeyJwk: publicKeys.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: publicKeys.coordinatorPublicKeyJwk,
        enclaveAttestation,
      };

      const entry: LocalMachineEntry = {
        ownerDid,
        ownerDidHash,
        tier: input.tier,
        dataDir,
        machine,
        gatewayPublicKeyJwk: input.gatewayPublicKeyJwk ?? this.defaultGatewayPublicKeyJwk,
      };
      this.byMachineId.set(machineId, entry);
      this.byOwnerDid.set(ownerDid, machineId);
      return structuredClone(machine);
    })();

    this.ensureInFlight.set(ownerDid, createTask);
    try {
      return await createTask;
    } finally {
      if (this.ensureInFlight.get(ownerDid) === createTask) {
        this.ensureInFlight.delete(ownerDid);
      }
    }
  }

  async wakeMachine(machineId: string, options?: WakeMachineOptions): Promise<WakeMachineResult> {
    const entry = this.byMachineId.get(machineId);
    if (!entry) {
      throw new Error(`Machine ${machineId} is not provisioned.`);
    }
    if (options?.gatewayPublicKeyJwk) entry.gatewayPublicKeyJwk = options.gatewayPublicKeyJwk;
    if (options?.tier) entry.tier = options.tier;

    if (entry.wakeInFlight) {
      return entry.wakeInFlight;
    }

    const wakeTask = (async (): Promise<WakeMachineResult> => {
      if (entry.activeServer && entry.activeServer.isListening()) {
        const baseUrl = entry.activeServer.getBaseUrl()!;
        const [pubKeys, enclaveAttestation] = await Promise.all([
          entry.activeServer.runtime.getPublicKeys(),
          entry.activeServer.runtime.getEnclaveAttestation(),
        ]);
        entry.machine.state = 'awake';
        entry.machine.internalUrl = baseUrl;
        entry.machine.enclavePublicKeyJwk = pubKeys.enclavePublicKeyJwk;
        entry.machine.coordinatorPublicKeyJwk = pubKeys.coordinatorPublicKeyJwk;
        entry.machine.enclaveAttestation = enclaveAttestation;
        return {
          machineId,
          state: 'awake',
          wokeAt: this.now(),
          wakeLatencyMs: 2,
          internalUrl: baseUrl,
          enclavePublicKeyJwk: pubKeys.enclavePublicKeyJwk,
          coordinatorPublicKeyJwk: pubKeys.coordinatorPublicKeyJwk,
          enclaveAttestation,
        };
      }

      const gatewayPublicKeyJwk = entry.gatewayPublicKeyJwk ?? this.defaultGatewayPublicKeyJwk;
      if (!gatewayPublicKeyJwk) {
        throw new Error(
          `Cannot wake WorkerMachine ${machineId}: gatewayPublicKeyJwk is required for split-plane authentication.`,
        );
      }

      const startedMs = Date.now();
      const runtime = new WorkerMachineRuntime({
        machineId,
        ownerDid: entry.ownerDid,
        dataDir: entry.dataDir,
        defaultDwnEndpoints: this.defaultDwnEndpoints,
        useBwrap: this.useBwrap,
        bwrapBinary: this.bwrapBinary,
        attestationProvider: this.attestationProvider,
        dwnSessionPoolOptions: this.dwnSessionPoolOptions,
        now: this.now,
      });
      const [pubKeys, enclaveAttestation] = await Promise.all([
        runtime.getPublicKeys(),
        runtime.getEnclaveAttestation(),
      ]);
      const server = new WorkerMachineServer({
        machineId,
        ownerDid: entry.ownerDid,
        gatewayPublicKeyJwk,
        runtime,
        host: '127.0.0.1',
        port: 0,
      });
      const internalUrl = await server.start();

      entry.activeServer = server;
      entry.machine.state = 'awake';
      entry.machine.internalUrl = internalUrl;
      entry.machine.enclavePublicKeyJwk = pubKeys.enclavePublicKeyJwk;
      entry.machine.coordinatorPublicKeyJwk = pubKeys.coordinatorPublicKeyJwk;
      entry.machine.enclaveAttestation = enclaveAttestation;

      return {
        machineId,
        state: 'awake',
        wokeAt: this.now(),
        wakeLatencyMs: Math.max(1, Date.now() - startedMs),
        internalUrl,
        enclavePublicKeyJwk: pubKeys.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: pubKeys.coordinatorPublicKeyJwk,
        enclaveAttestation,
      };
    })();

    entry.wakeInFlight = wakeTask;
    try {
      return await wakeTask;
    } finally {
      if (entry.wakeInFlight === wakeTask) {
        entry.wakeInFlight = undefined;
      }
    }
  }

  async suspendMachine(
    machineId: string,
    options?: SuspendMachineOptions,
  ): Promise<{ machineId: string; state: 'suspended'; suspendedAt: string }> {
    const entry = this.byMachineId.get(machineId);
    if (!entry) {
      throw new Error(`Machine ${machineId} is not provisioned.`);
    }

    const active = entry.activeServer;
    if (active) {
      const baseUrl = active.getBaseUrl();
      if (baseUrl && options?.gatewayPrivateKey && active.isListening()) {
        try {
          const preparePath = '/internal/worker/prepare-suspend';
          const bodyStr = '{}';
          const nowSec = Math.floor(Date.now() / 1000);
          const claims: GatewayToMachineClaims = {
            purpose: 'enbox-gateway-to-machine-v1',
            iss: 'enbox-gateway',
            aud: machineId,
            ownerDid: entry.ownerDid,
            ownerDidHash: entry.ownerDidHash,
            tier: options.tier ?? entry.tier,
            method: 'POST',
            path: preparePath,
            bodySha256: await sha256BodyHex(bodyStr),
            iat: nowSec,
            exp: nowSec + 30,
            jti: randomUUID(),
          };
          const token = await signSplitPlaneAssertion(claims, options.gatewayPrivateKey);
          await fetch(`${baseUrl}${preparePath}`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: bodyStr,
          });
        } catch {
          /* server closing regardless below */
        }
      }

      entry.activeServer = undefined;
      await active.close();
    }

    entry.machine.state = 'suspended';
    entry.machine.internalUrl = undefined;

    return {
      machineId,
      state: 'suspended',
      suspendedAt: this.now(),
    };
  }

  async resizeMachine(machineId: string, tier: FleetTierId): Promise<ProvisionedMachine> {
    const entry = this.byMachineId.get(machineId);
    if (!entry) {
      throw new Error(`Machine ${machineId} is not provisioned.`);
    }
    const spec = FLEET_TIERS[tier];
    entry.tier = tier;
    entry.machine.vcpus = Math.max(2, spec.cpus);
    entry.machine.memoryMb = Math.max(2048, spec.memoryMb);
    entry.machine.volumeGb = Math.max(2, spec.volumeGb);
    return structuredClone(entry.machine);
  }

  async getMachineStatus(machineId: string): Promise<ProvisionedMachine> {
    const entry = this.byMachineId.get(machineId);
    if (!entry) {
      throw new Error(`Machine ${machineId} is not provisioned.`);
    }
    return structuredClone(entry.machine);
  }

  async close(): Promise<void> {
    const entries = [...this.byMachineId.values()];
    for (const entry of entries) {
      if (entry.activeServer) {
        const srv = entry.activeServer;
        entry.activeServer = undefined;
        entry.machine.state = 'suspended';
        entry.machine.internalUrl = undefined;
        await srv.close();
      }
    }
  }
}
