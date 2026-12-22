import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';

export interface WorkerMachineSpec {
  readonly cpus: number;
  readonly memoryMb: number;
  readonly volumeGb: number;
}

export const DEFAULT_WORKER_MACHINE_SPEC: WorkerMachineSpec = {
  cpus: 2,
  memoryMb: 2048,
  volumeGb: 2,
};

export interface ProvisionedMachine {
  machineId: string;
  volumeId: string;
  region: string;
  state: 'suspended' | 'awake';
  vcpus: number;
  memoryMb: number;
  volumeGb: number;
  internalUrl?: string;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
}

export interface EnsureMachineInput {
  ownerDid?: string;
  /** Legacy alias for `ownerDid`. */
  accountId?: string;
  ownerDidHash?: string;
  tier?: string;
  knownMachineId?: string;
  knownVolumeId?: string;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface WakeMachineOptions {
  ownerDid?: string;
  tier?: string;
  gatewayPrivateKey?: CryptoKey;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface SuspendMachineOptions {
  ownerDid?: string;
  tier?: string;
  gatewayPrivateKey?: CryptoKey;
}

export interface WakeMachineResult {
  machineId: string;
  state: 'awake';
  wokeAt: string;
  wakeLatencyMs: number;
  internalUrl?: string;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
}

export interface LiveMachineInfo {
  id: string;
  name?: string;
  state: string;
  region: string;
  volumeId?: string;
  ownerDidHash?: string;
  tier?: string;
  image?: string;
  createdAt?: string;
}

export interface LiveVolumeInfo {
  id: string;
  name?: string;
  region: string;
  sizeGb: number;
  state: string;
  attachedMachineId: string | null;
}

export interface MachineProvisioner {
  ensureMachine(input: EnsureMachineInput): Promise<ProvisionedMachine>;
  wakeMachine(machineId: string, options?: WakeMachineOptions): Promise<WakeMachineResult>;
  suspendMachine(
    machineId: string,
    options?: SuspendMachineOptions,
  ): Promise<{ machineId: string; state: 'suspended'; suspendedAt: string }>;
  listLiveMachines?(): Promise<LiveMachineInfo[]>;
  listLiveVolumes?(): Promise<LiveVolumeInfo[]>;
  destroyMachine?(
    machineId: string,
    options?: { deleteVolumeId?: string },
  ): Promise<{ machineDestroyed: boolean; volumeDeleted: boolean }>;
  deleteVolume?(volumeId: string): Promise<boolean>;
  close?(): Promise<void>;
}
