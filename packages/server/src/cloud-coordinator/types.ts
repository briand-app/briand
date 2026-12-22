import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SealedMachineDelegatedSessionEnvelope } from '@briand/shared/capability-contract';
import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import type { JobDiagnosticEvent } from '../background-job-runner.js';
import type { FleetLedger, FleetMachineState, MachineStatus } from '../fleet-ledger.js';
import type { LocalWorkerMachineProvisionerOptions } from '../local-worker-provisioner.js';
import type { MachineProvisioner, ProvisionedMachine } from '../machine-provisioner.js';
import type { UseBwrapMode } from '../worker-sandbox.js';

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
export const MACHINE_OP_DELEGATED_SESSION = 'delegated-session';
export const MACHINE_OP_PURGE = 'purge';

/** How long a machine that answered is trusted to still be up without asking the provisioner again. Well under the idle time. */
export const VERIFIED_AWAKE_MS = 45_000;

export interface QueuedDelegatedSession {
  contextId: string;
  grantGeneration: number;
  allowedProtocols: string[];
  envelope: SealedMachineDelegatedSessionEnvelope;
}

export interface QueuedPurge {
  recordIds: string[];
  conversationIds: string[];
  jobIds?: string[];
}

export interface GatewaySigningKeys {
  privateKey: CryptoKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface MachineRpcContext {
  readonly fleetLedger: FleetLedger;
  readonly gatewayKeysPromise: Promise<GatewaySigningKeys>;
  readonly syncedAwakeMachines: Set<string>;
  readonly verifiedAwake: Map<string, number>;
  readonly getFetch: () => typeof fetch;
}

/**
 * Associates an ephemeral local machine root directory with a `FleetLedger` instance when
 * `lotsRootDir` is omitted, so simulated Gateway restarts sharing the same `FleetLedger`
 * reconnect to the same `/data` directories without leaking state across unrelated tests.
 */
const defaultRootByLedger = new WeakMap<FleetLedger, string>();
const defaultTriggerKeyByLedger = new WeakMap<FleetLedger, Buffer>();

/** The request never got an answer from the worker (as opposed to the worker refusing it). */
export function isWorkerUnreachable(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === 'WORKER_TIMEOUT' || code === 'WORKER_UNREACHABLE';
}

export function fullOwnerHash(accountId: string): string {
  return createHash('sha256').update(accountId).digest('hex');
}

export function resolveDefaultTriggerMasterSecret(ledger: FleetLedger, explicitKey?: string): Buffer {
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

export function resolveDefaultLotsRootDir(ledger: FleetLedger): string {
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

export function ledgerMachineToProvisioned(row: FleetMachineState, now: () => string): ProvisionedMachine {
  const nowMs = Date.parse(now()) || Date.now();
  const validAttestation =
    row.enclaveAttestation && Date.parse(row.enclaveAttestation.expiresAt) > nowMs ? row.enclaveAttestation : undefined;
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

export function toPublicMachineStatus(machine: ProvisionedMachine, row?: FleetMachineState): MachineStatusView {
  const { internalUrl: _internalUrl, ...rest } = machine;
  return {
    ...rest,
    status: row?.status ?? (machine.state === 'awake' ? 'running' : 'suspended'),
    ...(row?.updatedAt ? { updatedAt: row.updatedAt } : {}),
  };
}
