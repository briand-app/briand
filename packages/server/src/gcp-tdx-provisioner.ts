import { randomBytes } from 'node:crypto';
import { ConfidentialSecurityError } from './confidential-contracts.js';
import type {
  EnsureMachineInput,
  LiveMachineInfo,
  MachineProvisioner,
  ProvisionedMachine,
  SuspendMachineOptions,
  WakeMachineOptions,
  WakeMachineResult,
} from './machine-provisioner.js';

export const GCP_TDX_MACHINE_TYPE = 'c3-standard-4' as const;
export const GCP_TDX_VCPUS = 4;
export const GCP_TDX_MEMORY_MB = 16_384;
export const DEFAULT_MAX_CONCURRENT_VMS = 10;
export const DEFAULT_MAX_VM_LIFETIME_MS = 4 * 60 * 60_000;

export type GcpTdxSecureBootMode = 'custom' | 'disabled-tdvf';

export interface GcpTdxProvisionerOptions {
  projectId: string;
  zone: string;
  /** Self-link or short name of the isolated VPC subnet (Cloud NAT egress, no public IP). */
  subnetSelfLink: string;
  /** Immutable measured UKI boot image self-link. */
  sourceImage: string;
  /** Optional custom UEFI Secure Boot initial state (`shieldedInstanceInitialState`). */
  secureBootMode?: GcpTdxSecureBootMode;
  /** Required when `secureBootMode === 'custom'`. */
  shieldedInstanceInitialState?: Record<string, unknown>;
  /** Hard concurrent active VM cap (Day 0 cost & abuse guardrail). */
  maxConcurrentVms?: number;
  /** Maximum lifetime assigned via opaque `briand-expires-at` label for orphan reaping. */
  maxVmLifetimeMs?: number;
  /** GCP REST API base URL (override for tests). */
  apiBaseUrl?: string;
  /** Supplies Bearer access token for GCP Compute API. */
  getAccessToken: () => Promise<string>;
  /** Custom `fetch` implementation for tests. */
  fetch?: typeof fetch;
  /** Clock provider (defaults to `Date.now`). */
  nowMs?: () => number;
}

export interface GcpTdxInstanceBody {
  name: string;
  machineType: string;
  confidentialInstanceConfig: {
    confidentialInstanceType: 'TDX';
  };
  scheduling: {
    onHostMaintenance: 'TERMINATE';
    automaticRestart: false;
  };
  shieldedInstanceConfig: {
    enableSecureBoot: boolean;
    enableVtpm: boolean;
    enableIntegrityMonitoring: boolean;
  };
  shieldedInstanceInitialState?: Record<string, unknown>;
  disks: Array<{
    boot: true;
    autoDelete: true;
    mode: 'READ_ONLY' | 'READ_WRITE';
    initializeParams: {
      sourceImage: string;
      diskType: string;
      diskSizeGb: string;
    };
  }>;
  networkInterfaces: Array<{
    subnetwork: string;
    accessConfigs: [];
  }>;
  serviceAccounts: [];
  metadata: {
    items: Array<{ key: string; value: string }>;
  };
  labels: Record<string, string>;
}

const FORBIDDEN_METADATA_AND_LABEL_TOKENS = [
  'did:',
  'ownerdid',
  'pk_b',
  'pkb',
  'challenge_b',
  'challengeb',
  'k_user',
  'kuser',
  'delegate',
  'startup-script',
  'shutdown-script',
  'user-data',
  'ssh-keys',
  'tinfoil_endpoint',
  'openrouter',
  'debug',
  'secret',
  'token',
];

function sanitizeOpaqueSessionId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
  if (!cleaned || cleaned.length < 8 || cleaned.length > 48) {
    throw new ConfidentialSecurityError('Invalid opaque sessionId for GCP TDX VM.', 'INVALID_SESSION_ID', 400);
  }
  return cleaned;
}

function assertZeroSensitiveGceFields(body: GcpTdxInstanceBody): void {
  const serialized = JSON.stringify({
    name: body.name,
    labels: body.labels,
    metadata: body.metadata,
  }).toLowerCase();
  for (const token of FORBIDDEN_METADATA_AND_LABEL_TOKENS) {
    if (serialized.includes(token)) {
      throw new ConfidentialSecurityError(
        `Refusing to place forbidden token "${token}" in GCE instance name, labels, or metadata.`,
        'SENSITIVE_GCE_FIELD',
        400,
      );
    }
  }
  if (body.serviceAccounts.length !== 0) {
    throw new ConfidentialSecurityError('TDX worker VMs must attach zero GCP service accounts.', 'SA_FORBIDDEN', 400);
  }
  if (body.networkInterfaces.some(ni => ni.accessConfigs.length !== 0)) {
    throw new ConfidentialSecurityError('TDX worker VMs must have zero public IPs.', 'PUBLIC_IP_FORBIDDEN', 400);
  }
  if (body.confidentialInstanceConfig.confidentialInstanceType !== 'TDX') {
    throw new ConfidentialSecurityError('Worker VM must use Intel TDX confidential computing.', 'TDX_REQUIRED', 400);
  }
  if (body.scheduling.onHostMaintenance !== 'TERMINATE' || body.scheduling.automaticRestart !== false) {
    throw new ConfidentialSecurityError(
      'TDX worker VMs require onHostMaintenance=TERMINATE and automaticRestart=false.',
      'SCHEDULING_POLICY_INVALID',
      400,
    );
  }
}

export interface OrphanReapResult {
  inspected: number;
  deleted: string[];
  kept: string[];
  errors: Array<{ name: string; status: number }>;
}

/**
 * Ephemeral cold-start GCP Intel TDX user worker provisioner.
 * - Launches one fresh `c3-standard-4` TDX VM per session (never reuses used VMs).
 * - Zero public IP, zero service accounts, zero SSH/OS Login/serial console, zero startup scripts.
 * - Zero secrets, `challenge_B`, `PK_B`, or `ownerDid` in GCE names, labels, or metadata.
 * - Enforces hard concurrent VM cap and supports orphan-VM reaping by opaque `sessionId`.
 * - `suspendMachine` deletes the ephemeral VM immediately (no disk snapshots, no BRST01/BRST02).
 */
export class GcpTdxProvisioner implements MachineProvisioner {
  private readonly apiBaseUrl: string;
  private readonly maxConcurrentVms: number;
  private readonly maxVmLifetimeMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly secureBootMode: GcpTdxSecureBootMode;

  constructor(private readonly options: GcpTdxProvisionerOptions) {
    if (!options.projectId || !options.zone || !options.subnetSelfLink || !options.sourceImage) {
      throw new ConfidentialSecurityError(
        'GcpTdxProvisioner requires projectId, zone, subnetSelfLink, and sourceImage.',
        'INVALID_PROVISIONER_CONFIG',
        400,
      );
    }
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://compute.googleapis.com').replace(/\/+$/, '');
    this.maxConcurrentVms = Math.max(1, options.maxConcurrentVms ?? DEFAULT_MAX_CONCURRENT_VMS);
    this.maxVmLifetimeMs = Math.max(60_000, options.maxVmLifetimeMs ?? DEFAULT_MAX_VM_LIFETIME_MS);
    this.fetchImpl = options.fetch ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.secureBootMode = options.secureBootMode ?? 'disabled-tdvf';
    if (this.secureBootMode === 'custom' && !options.shieldedInstanceInitialState) {
      throw new ConfidentialSecurityError(
        'Custom Secure Boot mode requires shieldedInstanceInitialState.',
        'INVALID_SECURE_BOOT_CONFIG',
        400,
      );
    }
  }

  private instancesBaseUrl(): string {
    return `${this.apiBaseUrl}/compute/v1/projects/${encodeURIComponent(this.options.projectId)}/zones/${encodeURIComponent(this.options.zone)}/instances`;
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const token = await this.options.getAccessToken();
    if (!token) {
      throw new ConfidentialSecurityError('Missing GCP access token.', 'GCP_AUTH_MISSING', 401);
    }
    return {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
  }

  buildInstanceBody(opaqueSessionId: string): GcpTdxInstanceBody {
    const sid = sanitizeOpaqueSessionId(opaqueSessionId);
    const shortId = randomBytes(4).toString('hex');
    const name = `bw-${sid.slice(0, 24)}-${shortId}`;
    const expiresAtSec = Math.floor((this.nowMs() + this.maxVmLifetimeMs) / 1000);
    const body: GcpTdxInstanceBody = {
      name,
      machineType: `zones/${this.options.zone}/machineTypes/${GCP_TDX_MACHINE_TYPE}`,
      confidentialInstanceConfig: {
        confidentialInstanceType: 'TDX',
      },
      scheduling: {
        onHostMaintenance: 'TERMINATE',
        automaticRestart: false,
      },
      shieldedInstanceConfig: {
        enableSecureBoot: this.secureBootMode === 'custom',
        enableVtpm: false,
        enableIntegrityMonitoring: false,
      },
      ...(this.secureBootMode === 'custom' && this.options.shieldedInstanceInitialState
        ? { shieldedInstanceInitialState: this.options.shieldedInstanceInitialState }
        : {}),
      disks: [
        {
          boot: true,
          autoDelete: true,
          mode: 'READ_ONLY',
          initializeParams: {
            sourceImage: this.options.sourceImage,
            diskType: `zones/${this.options.zone}/diskTypes/pd-ssd`,
            diskSizeGb: '10',
          },
        },
      ],
      networkInterfaces: [
        {
          subnetwork: this.options.subnetSelfLink,
          accessConfigs: [],
        },
      ],
      serviceAccounts: [],
      metadata: {
        items: [
          { key: 'enable-oslogin', value: 'FALSE' },
          { key: 'serial-port-enable', value: 'FALSE' },
          { key: 'disable-legacy-endpoints', value: 'TRUE' },
          { key: 'briand-session-id', value: sid },
        ],
      },
      labels: {
        'briand-role': 'user-worker',
        'briand-session-id': sid,
        'briand-expires-at': String(expiresAtSec),
      },
    };
    assertZeroSensitiveGceFields(body);
    return body;
  }

  /**
   * Allocates a brand-new single-use Intel TDX VM for an opaque session ID.
   * Deliberately ignores `knownMachineId` and `ownerDid` so used VMs are never reassigned
   * and owner identifiers never touch GCE metadata or audit logs.
   */
  async allocateSessionVm(opaqueSessionId: string): Promise<ProvisionedMachine> {
    const live = await this.listLiveMachines();
    if (live.length >= this.maxConcurrentVms) {
      throw new ConfidentialSecurityError(
        `Concurrent TDX VM cap reached (${this.maxConcurrentVms}).`,
        'VM_CAP_EXCEEDED',
        429,
      );
    }
    const body = this.buildInstanceBody(opaqueSessionId);
    const res = await this.fetchImpl(this.instancesBaseUrl(), {
      method: 'POST',
      headers: await this.authHeaders(),
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ConfidentialSecurityError(`GCP TDX instance insert failed (${res.status}).`, 'GCP_INSERT_FAILED', 502);
    }
    await res.body?.cancel();
    return {
      machineId: body.name,
      volumeId: '', // Ephemeral RAM-only tmpfs — zero persistent data volume.
      region: this.options.zone,
      state: 'awake',
      vcpus: GCP_TDX_VCPUS,
      memoryMb: GCP_TDX_MEMORY_MB,
      volumeGb: 0,
    };
  }

  async ensureMachine(input: EnsureMachineInput): Promise<ProvisionedMachine> {
    // Always mint an opaque session ID — never pass `input.ownerDid` or `ownerDidHash` to GCP.
    void input.ownerDid;
    void input.knownMachineId;
    const opaqueSessionId = `sess-${randomBytes(8).toString('hex')}`;
    return this.allocateSessionVm(opaqueSessionId);
  }

  async wakeMachine(machineId: string, _options?: WakeMachineOptions): Promise<WakeMachineResult> {
    // Cold-start ephemeral model: VM is already booted on allocate; worker dials outbound WS.
    return {
      machineId,
      state: 'awake',
      wokeAt: new Date(this.nowMs()).toISOString(),
      wakeLatencyMs: 1,
    };
  }

  async suspendMachine(
    machineId: string,
    _options?: SuspendMachineOptions,
  ): Promise<{ machineId: string; state: 'suspended'; suspendedAt: string }> {
    // Ephemeral TDX VMs are deleted on idle/shutdown rather than snapshotted or suspended to disk.
    await this.destroyMachine(machineId);
    return {
      machineId,
      state: 'suspended',
      suspendedAt: new Date(this.nowMs()).toISOString(),
    };
  }

  async listLiveMachines(): Promise<LiveMachineInfo[]> {
    const filter = encodeURIComponent('labels.briand-role = "user-worker"');
    const res = await this.fetchImpl(`${this.instancesBaseUrl()}?filter=${filter}`, {
      method: 'GET',
      headers: await this.authHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ConfidentialSecurityError(`GCP TDX instance list failed (${res.status}).`, 'GCP_LIST_FAILED', 502);
    }
    const json = (await res.json()) as {
      items?: Array<{
        name: string;
        status?: string;
        creationTimestamp?: string;
        labels?: Record<string, string>;
      }>;
    };
    return (json.items ?? []).map(item => ({
      id: item.name,
      name: item.name,
      state: item.status ?? 'UNKNOWN',
      region: this.options.zone,
      createdAt: item.creationTimestamp,
      // Intentionally omit any ownerDidHash — only opaque session metadata exists on GCP.
    }));
  }

  async destroyMachine(machineId: string): Promise<{ machineDestroyed: boolean; volumeDeleted: boolean }> {
    if (!/^bw-[a-z0-9-]{4,60}$/.test(machineId)) {
      throw new ConfidentialSecurityError(
        'Refusing to delete non-worker GCP instance name.',
        'INVALID_INSTANCE_NAME',
        400,
      );
    }
    const res = await this.fetchImpl(`${this.instancesBaseUrl()}/${encodeURIComponent(machineId)}`, {
      method: 'DELETE',
      headers: await this.authHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    await res.body?.cancel();
    if (res.status === 404) {
      return { machineDestroyed: false, volumeDeleted: false };
    }
    if (!res.ok) {
      throw new ConfidentialSecurityError(`GCP TDX instance delete failed (${res.status}).`, 'GCP_DELETE_FAILED', 502);
    }
    return { machineDestroyed: true, volumeDeleted: true }; // autoDelete boot disk, zero data disk
  }

  /**
   * Reaps orphaned confidential worker VMs whose opaque `briand-session-id` is no longer active
   * OR whose `briand-expires-at` label has passed.
   */
  async reapOrphanedVms(activeSessionIds: ReadonlySet<string>): Promise<OrphanReapResult> {
    const filter = encodeURIComponent('labels.briand-role = "user-worker"');
    const res = await this.fetchImpl(`${this.instancesBaseUrl()}?filter=${filter}`, {
      method: 'GET',
      headers: await this.authHeaders(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ConfidentialSecurityError(`GCP orphan reaper list failed (${res.status}).`, 'GCP_LIST_FAILED', 502);
    }
    const json = (await res.json()) as {
      items?: Array<{
        name: string;
        labels?: Record<string, string>;
      }>;
    };
    const nowSec = Math.floor(this.nowMs() / 1000);
    const items = json.items ?? [];
    const deleted: string[] = [];
    const kept: string[] = [];
    const errors: Array<{ name: string; status: number }> = [];

    for (const item of items) {
      const sid = item.labels?.['briand-session-id'] ?? '';
      const exp = Number(item.labels?.['briand-expires-at'] ?? '0');
      const isExpired = !Number.isFinite(exp) || exp <= nowSec;
      const isOrphan = !sid || !activeSessionIds.has(sid);
      if (!isExpired && !isOrphan) {
        kept.push(item.name);
        continue;
      }
      try {
        await this.destroyMachine(item.name);
        deleted.push(item.name);
      } catch (err) {
        errors.push({
          name: item.name,
          status: err instanceof ConfidentialSecurityError ? err.status : 500,
        });
      }
    }

    return {
      inspected: items.length,
      deleted,
      kept,
      errors,
    };
  }
}
