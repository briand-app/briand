import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import type { FleetTierId } from '@briand/shared/fleet-tiers';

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
  tier: FleetTierId;
  knownMachineId?: string;
  knownVolumeId?: string;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  skipLaunch?: boolean;
}

export interface WakeMachineOptions {
  ownerDid?: string;
  tier?: FleetTierId;
  gatewayPrivateKey?: CryptoKey;
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface SuspendMachineOptions {
  ownerDid?: string;
  tier?: FleetTierId;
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
  resizeMachine?(machineId: string, tier: FleetTierId): Promise<ProvisionedMachine>;
  getMachineStatus(machineId: string): Promise<ProvisionedMachine>;
  listLiveMachines?(): Promise<LiveMachineInfo[]>;
  listLiveVolumes?(): Promise<LiveVolumeInfo[]>;
  destroyMachine?(
    machineId: string,
    options?: { deleteVolumeId?: string },
  ): Promise<{ machineDestroyed: boolean; volumeDeleted: boolean }>;
  deleteVolume?(volumeId: string): Promise<boolean>;
  close?(): Promise<void>;
}
