import { createHash, randomUUID } from 'node:crypto';
import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import { FLEET_TIERS, type FleetTierId } from '@briand/shared/fleet-tiers';
import {
  sha256BodyHex,
  signSplitPlaneAssertion,
  type GatewayToMachineClaims,
} from '@briand/shared/split-plane-auth';
import type {
  EnsureMachineInput,
  LiveMachineInfo,
  LiveVolumeInfo,
  MachineProvisioner,
  ProvisionedMachine,
  SuspendMachineOptions,
  WakeMachineOptions,
  WakeMachineResult,
} from './machine-provisioner.js';

export interface CloudflareContainerProvisionerOptions {
  controlUrl: string;
  region?: string;
  healthPollAttempts?: number;
  healthPollIntervalMs?: number;
  wakeTimeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => string;
}

/**
 * Cloudflare Containers provisioner implementing `MachineProvisioner` for single-tenant
 * per-user Worker Containers (`BriandWorkerDO`), communicating exclusively over the
 * Gateway Container's internal `workers.briand.internal` outbound binding.
 */
export class CloudflareContainerProvisioner implements MachineProvisioner {
  private readonly controlUrl: string;
  private readonly region: string;
  private readonly healthPollAttempts: number;
  private readonly healthPollIntervalMs: number;
  private readonly wakeTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => string;

  constructor(options: CloudflareContainerProvisionerOptions) {
    this.controlUrl = options.controlUrl.replace(/\/+$/, '');
    this.region = options.region ?? 'cloudflare';
    this.healthPollAttempts = options.healthPollAttempts ?? 80;
    this.healthPollIntervalMs = options.healthPollIntervalMs ?? 350;
    this.wakeTimeoutMs = options.wakeTimeoutMs ?? 90_000;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private async signMachineInternalHeaders(
    machineId: string,
    method: string,
    path: string,
    bodyStr: string,
    options?: { ownerDid?: string; tier?: FleetTierId; gatewayPrivateKey?: CryptoKey },
  ): Promise<Record<string, string>> {
    const privKey = options?.gatewayPrivateKey;
    const ownerDid = options?.ownerDid;
    if (!privKey || !ownerDid) {
      return { 'Content-Type': 'application/json' };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const ownerDidHash = createHash('sha256').update(ownerDid).digest('hex');
    const claims: GatewayToMachineClaims = {
      purpose: 'enbox-gateway-to-machine-v1',
      iss: 'enbox-gateway',
      aud: machineId,
      ownerDid,
      ownerDidHash,
      tier: options?.tier ?? 'starter',
      method,
      path,
      bodySha256: await sha256BodyHex(bodyStr),
      iat: nowSec,
      exp: nowSec + 30,
      jti: randomUUID(),
    };
    const token = await signSplitPlaneAssertion(claims, privKey);
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  }

  async ensureMachine(input: EnsureMachineInput): Promise<ProvisionedMachine> {
    const ownerDid = (input.ownerDid ?? input.accountId ?? '').trim();
    if (!ownerDid) {
      throw new Error('ensureMachine requires ownerDid.');
    }
    const ownerHash = input.ownerDidHash ?? createHash('sha256').update(ownerDid).digest('hex');
    const spec = FLEET_TIERS[input.tier];

    const res = await this.fetchImpl(`${this.controlUrl}/machines/ensure`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ownerDid,
        ownerDidHash: ownerHash,
        tier: input.tier,
        ...(input.knownMachineId ? { knownMachineId: input.knownMachineId } : {}),
        ...(input.knownVolumeId ? { knownVolumeId: input.knownVolumeId } : {}),
        ...(input.gatewayPublicKeyJwk ? { gatewayPublicKeyJwk: input.gatewayPublicKeyJwk } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Cloudflare worker container ensure failed (${res.status}).`);
    }
    const json = (await res.json()) as Partial<ProvisionedMachine>;
    if (!json.machineId) {
      throw new Error('Cloudflare worker container ensure returned no machineId.');
    }
    return {
      machineId: json.machineId,
      volumeId: json.volumeId ?? `cf-r2-${ownerHash.slice(0, 16)}`,
      region: json.region ?? this.region,
      state: json.state === 'awake' ? 'awake' : 'suspended',
      vcpus: json.vcpus ?? Math.max(2, spec.cpus),
      memoryMb: json.memoryMb ?? Math.max(2048, spec.memoryMb),
      volumeGb: json.volumeGb ?? Math.max(2, spec.volumeGb),
      internalUrl: json.internalUrl ?? `${this.controlUrl}/proxy/${ownerHash}`,
      ...(json.enclavePublicKeyJwk ? { enclavePublicKeyJwk: json.enclavePublicKeyJwk } : {}),
      ...(json.coordinatorPublicKeyJwk ? { coordinatorPublicKeyJwk: json.coordinatorPublicKeyJwk } : {}),
      ...(json.enclaveAttestation ? { enclaveAttestation: json.enclaveAttestation } : {}),
    };
  }

  async wakeMachine(machineId: string, options?: WakeMachineOptions): Promise<WakeMachineResult> {
    const startMs = Date.now();
    const deadline = startMs + this.wakeTimeoutMs;
    const ownerHash = options?.ownerDid ? createHash('sha256').update(options.ownerDid).digest('hex') : undefined;

    const wakeRes = await this.fetchImpl(`${this.controlUrl}/machines/${encodeURIComponent(machineId)}/wake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(options?.ownerDid ? { ownerDid: options.ownerDid } : {}),
        ...(ownerHash ? { ownerDidHash: ownerHash } : {}),
        ...(options?.tier ? { tier: options.tier } : {}),
        ...(options?.gatewayPublicKeyJwk ? { gatewayPublicKeyJwk: options.gatewayPublicKeyJwk } : {}),
      }),
      signal: AbortSignal.timeout(Math.min(60_000, this.wakeTimeoutMs)),
    });
    if (!wakeRes.ok) {
      await wakeRes.body?.cancel();
      throw new Error(`Cloudflare worker container wake failed (${wakeRes.status}).`);
    }
    const wakeJson = (await wakeRes.json()) as {
      machineId?: string;
      internalUrl?: string;
      ownerDidHash?: string;
    };
    const resolvedHash = wakeJson.ownerDidHash ?? ownerHash;
    const internalUrl =
      wakeJson.internalUrl ?? (resolvedHash ? `${this.controlUrl}/proxy/${resolvedHash}` : undefined);
    if (!internalUrl) {
      throw new Error(`Worker container ${machineId} did not return an internalUrl.`);
    }

    const nonce = randomUUID();
    const healthPath = '/internal/worker/healthz';
    const healthQuery = `?nonce=${encodeURIComponent(nonce)}`;
    let enclavePublicKeyJwk: JsonWebKey | undefined;
    let coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string } | undefined;
    let enclaveAttestation: EnclaveAttestationDocument | undefined;
    let healthy = false;

    for (let attempt = 0; attempt < this.healthPollAttempts && Date.now() < deadline; attempt += 1) {
      try {
        const headers = await this.signMachineInternalHeaders(machineId, 'GET', healthPath, '', options);
        const hRes = await this.fetchImpl(`${internalUrl}${healthPath}${healthQuery}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(Math.max(1000, Math.min(5000, deadline - Date.now()))),
        });
        if (hRes.ok) {
          const hJson = (await hRes.json()) as {
            ok?: boolean;
            enclavePublicKeyJwk?: JsonWebKey;
            coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
            enclaveAttestation?: EnclaveAttestationDocument;
          };
          if (hJson?.ok !== true || !hJson.enclavePublicKeyJwk || !hJson.coordinatorPublicKeyJwk) {
            throw new Error('Worker container health response is incomplete.');
          }
          enclavePublicKeyJwk = hJson.enclavePublicKeyJwk;
          coordinatorPublicKeyJwk = hJson.coordinatorPublicKeyJwk;
          enclaveAttestation = hJson.enclaveAttestation;
          healthy = true;
          break;
        }
        await hRes.body?.cancel();
      } catch {
        /* container still listening / restoring state */
      }
      if (attempt + 1 < this.healthPollAttempts) {
        await new Promise(resolve => setTimeout(resolve, this.healthPollIntervalMs));
      }
    }

    if (!healthy) {
      throw new Error(`Worker container ${machineId} failed internal health check after start.`);
    }

    return {
      machineId,
      state: 'awake',
      wokeAt: this.now(),
      wakeLatencyMs: Math.max(1, Date.now() - startMs),
      internalUrl,
      ...(enclavePublicKeyJwk ? { enclavePublicKeyJwk } : {}),
      ...(coordinatorPublicKeyJwk ? { coordinatorPublicKeyJwk } : {}),
      ...(enclaveAttestation ? { enclaveAttestation } : {}),
    };
  }

  async suspendMachine(
    machineId: string,
    options?: SuspendMachineOptions,
  ): Promise<{ machineId: string; state: 'suspended'; suspendedAt: string }> {
    const ownerHash = options?.ownerDid ? createHash('sha256').update(options.ownerDid).digest('hex') : undefined;
    if (ownerHash && options?.gatewayPrivateKey && options?.ownerDid) {
      const preparePath = '/internal/worker/prepare-suspend';
      const bodyStr = '{}';
      try {
        const headers = await this.signMachineInternalHeaders(machineId, 'POST', preparePath, bodyStr, options);
        const prep = await this.fetchImpl(`${this.controlUrl}/proxy/${ownerHash}${preparePath}`, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(15_000),
        });
        await prep.body?.cancel();
      } catch {
        /* container may already be sleeping */
      }
    }

    const res = await this.fetchImpl(`${this.controlUrl}/machines/${encodeURIComponent(machineId)}/suspend`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(ownerHash ? { ownerDidHash: ownerHash } : {}) }),
      signal: AbortSignal.timeout(20_000),
    });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) {
      throw new Error(`Cloudflare worker container suspend failed (${res.status}).`);
    }
    return {
      machineId,
      state: 'suspended',
      suspendedAt: this.now(),
    };
  }

  async getMachineStatus(machineId: string): Promise<ProvisionedMachine> {
    const res = await this.fetchImpl(`${this.controlUrl}/machines/${encodeURIComponent(machineId)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Cloudflare worker container status failed (${res.status}).`);
    }
    return (await res.json()) as ProvisionedMachine;
  }

  async listLiveMachines(): Promise<LiveMachineInfo[]> {
    const res = await this.fetchImpl(`${this.controlUrl}/machines`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Cloudflare worker container list failed (${res.status}).`);
    }
    const raw = (await res.json()) as { machines?: LiveMachineInfo[] } | LiveMachineInfo[];
    return Array.isArray(raw) ? raw : Array.isArray(raw.machines) ? raw.machines : [];
  }

  async listLiveVolumes(): Promise<LiveVolumeInfo[]> {
    const res = await this.fetchImpl(`${this.controlUrl}/volumes`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Cloudflare worker snapshot list failed (${res.status}).`);
    }
    const raw = (await res.json()) as { volumes?: LiveVolumeInfo[] } | LiveVolumeInfo[];
    return Array.isArray(raw) ? raw : Array.isArray(raw.volumes) ? raw.volumes : [];
  }

  async destroyMachine(
    machineId: string,
    options?: { deleteVolumeId?: string },
  ): Promise<{ machineDestroyed: boolean; volumeDeleted: boolean }> {
    const deleteVol = options?.deleteVolumeId ? '1' : '0';
    const res = await this.fetchImpl(
      `${this.controlUrl}/machines/${encodeURIComponent(machineId)}?deleteVolume=${deleteVol}`,
      { method: 'DELETE', signal: AbortSignal.timeout(20_000) },
    );
    if (!res.ok && res.status !== 404) {
      await res.body?.cancel();
      throw new Error(`Cloudflare worker container destroy failed (${res.status}).`);
    }
    if (res.status === 404) {
      await res.body?.cancel();
      const volumeDeleted = options?.deleteVolumeId ? await this.deleteVolume(options.deleteVolumeId) : false;
      return { machineDestroyed: false, volumeDeleted };
    }
    const json = (await res.json()) as { machineDestroyed?: boolean; volumeDeleted?: boolean };
    let volumeDeleted = Boolean(json.volumeDeleted);
    if (!volumeDeleted && options?.deleteVolumeId) {
      volumeDeleted = await this.deleteVolume(options.deleteVolumeId);
    }
    return {
      machineDestroyed: json.machineDestroyed ?? true,
      volumeDeleted,
    };
  }

  async deleteVolume(volumeId: string): Promise<boolean> {
    const res = await this.fetchImpl(`${this.controlUrl}/volumes/${encodeURIComponent(volumeId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    return res.ok;
  }
}
