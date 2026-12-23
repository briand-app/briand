import {
  DefaultEnclaveAttestationVerifier,
  EnclaveKeyPinRegistry,
  type EnclaveAttestationDocument,
  type EnclaveAttestationVerifier,
} from '@briand/shared/enclave-attestation';
import { gatewayApi } from './approval-service';
import { browserData } from './enbox-client';

export interface MachineStatusView {
  machineId: string;
  volumeId?: string;
  region?: string;
  state?: 'suspended' | 'awake';
  status?: 'suspended' | 'running';
  vcpus?: number;
  memoryMb?: number;
  volumeGb?: number;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
  updatedAt?: string;
}

export interface EnclaveBrowserDataLike {
  getSnapshot(): { phase: string; did?: string };
  localAccess?(expectedOwner?: string): Promise<any>;
}

export interface BrowserEnclaveClientOptions {
  apiCall?: <T>(path: string, options?: RequestInit) => Promise<T>;
  browserData?: EnclaveBrowserDataLike;
  enclavePinRegistry?: EnclaveKeyPinRegistry;
  requireEnclaveAttestation?: boolean;
}

export class BrowserEnclaveClient {
  private readonly request: <T>(path: string, options?: RequestInit) => Promise<T>;
  private readonly browserData: EnclaveBrowserDataLike;
  private readonly enclaveVerifier: EnclaveAttestationVerifier;
  private readonly enclavePinRegistry: EnclaveKeyPinRegistry;
  private readonly requireEnclaveAttestation: boolean;

  constructor(options: BrowserEnclaveClientOptions = {}) {
    this.browserData = options.browserData ?? browserData;
    this.enclaveVerifier = new DefaultEnclaveAttestationVerifier();
    this.enclavePinRegistry = options.enclavePinRegistry ?? new EnclaveKeyPinRegistry();
    this.requireEnclaveAttestation = options.requireEnclaveAttestation === true;
    this.request =
      options.apiCall ??
      (<T>(path: string, init?: RequestInit) =>
        gatewayApi<T>(path, init, { browserData: this.browserData, requireConnectedPhase: false }));
  }

  async verifyAndPinMachineEnclave(machine?: MachineStatusView | null): Promise<JsonWebKey | undefined> {
    if (!machine?.enclavePublicKeyJwk) return undefined;
    if (machine.machineId) {
      const snap = this.browserData.getSnapshot();
      await this.enclavePinRegistry.verifyAndPin({
        machineId: machine.machineId,
        enclavePublicKeyJwk: machine.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: machine.coordinatorPublicKeyJwk,
        attestation: machine.enclaveAttestation,
        expectedOwnerDid: snap.phase === 'connected' || snap.phase === 'connecting' ? snap.did : undefined,
        verifier: this.enclaveVerifier,
        requireAttestation: this.requireEnclaveAttestation,
      });
    }
    return machine.enclavePublicKeyJwk;
  }

  async getMachineStatus(): Promise<{ machine: MachineStatusView | null }> {
    const res = await this.request<{ machine?: MachineStatusView | null }>('/background/machine/status');
    const machine = res?.machine ?? null;
    if (machine?.enclavePublicKeyJwk) {
      await this.verifyAndPinMachineEnclave(machine);
    }
    return { machine };
  }

  async wakeMachine(): Promise<{ machine: MachineStatusView }> {
    const res = await this.request<{ machine: MachineStatusView }>('/background/machine/wake', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const machine = res.machine;
    if (machine?.enclavePublicKeyJwk) {
      await this.verifyAndPinMachineEnclave(machine);
    }
    return { machine };
  }
}

export const browserEnclave = new BrowserEnclaveClient();

export const getMachineStatus = () => browserEnclave.getMachineStatus();
export const wakeMachine = () => browserEnclave.wakeMachine();
export const verifyAndPinMachineEnclave = (machine?: MachineStatusView | null) =>
  browserEnclave.verifyAndPinMachineEnclave(machine);
