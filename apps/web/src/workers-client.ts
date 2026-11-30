import { mapWithConcurrency } from './dwn-client-pacing';
import type {
  WorkerActionRecord,
  WorkerContextRecord,
  WorkerMemoryRecord,
  WorkerProposalRecord,
  WorkerRunRecord,
  WorkerThinkingRecord,
  WorkerTraceRecord,
} from '@briand/shared/worker-node-protocol';
import {
  WorkerFleetProtocol,
  WORKER_FLEET_PROTOCOL_URI,
  type FleetWorkerRecord,
  type FleetWorkflowRecord,
  type WorkerStatus,
} from '@briand/shared/worker-fleet-protocol';
import {
  type FleetTierId,
  type FleetTierSpec,
} from '@briand/shared/fleet-tiers';
import {
  buildWorkerSpiffeId,
  extractEd25519PublicKeyFromDidJwk,
  ownerDidHash,
  STANDARD_CAPABILITIES,
  verifyWorkerProposalSignature,
  type CapabilityId,
  type CustomCapabilityId,
  type FidesTaintLabel,
  type SpiffeActorProvenance,
  type StandardCapabilityId,
  type StandardCapabilitySpec,
  type TaintedSearchMode,
  type UserCapabilitySpec,
  type WorkloadRegistrationEntry,
} from '@briand/shared/capability-contract';
import {
  DefaultEnclaveAttestationVerifier,
  EnclaveKeyPinMismatchError,
  EnclaveKeyPinRegistry,
  type EnclaveAttestationDocument,
  type EnclaveAttestationVerifier,
  type PinnedMachineEnclave,
} from '@briand/shared/enclave-attestation';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { ApiError, api } from './api';
import { BrowserProtocolService } from './browser-protocols';
import { browserData, browserProtocols } from './enbox-client';
import { ensureGatewaySession } from './inference-auth';

export type WorkerTierId = FleetTierId;
export type WorkerTierSpec = FleetTierSpec;

export {
  STANDARD_CAPABILITIES,
  WORKER_FLEET_PROTOCOL_URI,
  DefaultEnclaveAttestationVerifier,
  EnclaveKeyPinMismatchError,
  EnclaveKeyPinRegistry,
};

export type {
  CapabilityId,
  CustomCapabilityId,
  FidesTaintLabel,
  FleetWorkerRecord,
  FleetWorkflowRecord,
  PinnedMachineEnclave,
  StandardCapabilityId,
  StandardCapabilitySpec,
  TaintedSearchMode,
  UserCapabilitySpec,
  WorkerActionRecord,
  WorkerContextRecord,
  WorkerMemoryRecord,
  WorkerProposalRecord,
  WorkerRunRecord,
  WorkerStatus,
  WorkerThinkingRecord,
  WorkerTraceRecord,
  WorkloadRegistrationEntry,
};

export interface WorkerMachineView {
  machineId: string;
  volumeId: string;
  region: string;
  state: 'suspended' | 'awake';
  vcpus: number;
  memoryMb: number;
  volumeGb: number;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
}

export interface WorkerSlotSummaryView {
  accountId: string;
  slotIndex: number;
  workerDid: string;
  spiffeId?: string;
  parentSpiffeId?: string;
  name: string;
  role: string;
  specialty: string;
  dwnEndpoints: string[];
  status: WorkerStatus;
  createdAt: string;
  updatedAt: string;
  activeGoal: string;
  summary: string;
  pendingProposals: number;
  totalRuns: number;
}

export interface FleetOverviewResponse {
  machine: WorkerMachineView;
  workers: WorkerSlotSummaryView[];
  tiers?: WorkerTierSpec[];
}

export type SignedWorkerProposalView = WorkerProposalRecord & {
  id: string;
  sourceConversationIds?: string[];
  sourceRecordIds?: string[];
};

export interface PendingFleetProposalItem extends SignedWorkerProposalView {
  workerName?: string;
  workerRole?: string;
}

export interface WorkerActiveGrantView {
  grantId: string;
  protocol: string;
  allowWrite?: boolean;
  allowedPaths?: string[];
  expiresAt: string;
}

export interface WorkerSlotStateView {
  slot: {
    accountId: string;
    slotIndex: number;
    workerDid: string;
    name: string;
    role: string;
    specialty: string;
    dwnEndpoints: string[];
    status: WorkerStatus;
    createdAt: string;
    updatedAt: string;
  };
  registrationEntry?: WorkloadRegistrationEntry;
  activeGrants?: WorkerActiveGrantView[];
  context: WorkerContextRecord;
  memories: WorkerMemoryRecord[];
  runs: WorkerRunRecord[];
  thinking: (WorkerThinkingRecord & { id: string })[];
  actions: (WorkerActionRecord & { id: string })[];
  traces: (WorkerTraceRecord & { id: string })[];
  proposals: SignedWorkerProposalView[];
}

export function normalizeProposal(raw: any): SignedWorkerProposalView {
  const workerDid = typeof raw?.workerDid === 'string' ? raw.workerDid : '';
  const workerSignature = typeof raw?.workerSignature === 'string' ? raw.workerSignature : undefined;
  const workerPublicKeyJwk = raw?.workerPublicKeyJwk;
  return {
    ...raw,
    id: String(raw?.id || raw?.proposalId || ''),
    proposalId: String(raw?.proposalId || raw?.id || ''),
    workerDid,
    ...(workerSignature ? { workerSignature } : {}),
    ...(workerPublicKeyJwk ? { workerPublicKeyJwk } : {}),
  };
}

function normalizeSlotNode(raw: any): WorkerSlotStateView {
  const slot = raw?.slot ?? {};
  const workerDid = typeof slot.workerDid === 'string' ? slot.workerDid : '';
  return {
    ...raw,
    slot: {
      ...slot,
      workerDid,
    },
    activeGrants: Array.isArray(raw?.activeGrants) ? raw.activeGrants : [],
    context: {
      ...(raw?.context ?? {}),
      workerDid: raw?.context?.workerDid || workerDid,
    },
    memories: Array.isArray(raw?.memories) ? raw.memories : [],
    runs: Array.isArray(raw?.runs) ? raw.runs : [],
    thinking: Array.isArray(raw?.thinking) ? raw.thinking : [],
    actions: Array.isArray(raw?.actions) ? raw.actions : [],
    traces: Array.isArray(raw?.traces) ? raw.traces : [],
    proposals: Array.isArray(raw?.proposals) ? raw.proposals.map(normalizeProposal) : [],
  };
}

function normalizeOverview(raw: any): FleetOverviewResponse {
  const rawWorkers = Array.isArray(raw?.workers) ? raw.workers : [];
  const workers: WorkerSlotSummaryView[] = rawWorkers.map((w: any) => ({
    ...w,
    workerDid: typeof w?.workerDid === 'string' ? w.workerDid : '',
  }));
  const rawMachine = raw?.machine && typeof raw.machine === 'object' ? raw.machine : {};
  const machine = {
    machineId: rawMachine.machineId ?? '',
    volumeId: rawMachine.volumeId ?? '',
    region: rawMachine.region ?? 'iad',
    state: rawMachine.state ?? 'suspended',
    vcpus: typeof rawMachine.vcpus === 'number' ? rawMachine.vcpus : 2,
    memoryMb: typeof rawMachine.memoryMb === 'number' ? rawMachine.memoryMb : 2048,
    volumeGb: typeof rawMachine.volumeGb === 'number' ? rawMachine.volumeGb : 2,
    ...rawMachine,
  };
  return {
    ...raw,
    machine,
    workers,
  };
}

export interface WorkersBrowserDataLike {
  getSnapshot(): { phase: string; did?: string };
  fleetAuthorized?(owner: string): Promise<boolean>;
  localAccess?(expectedOwner?: string): Promise<any>;
  createDurable<T>(type: 'memory', data: Record<string, unknown>, owner: string): Promise<T>;
}

export interface WorkersBrowserProtocolsLike {
  list(): Promise<
    | Array<{ id: string; protocol: string; authorized?: boolean }>
    | { protocols: Array<{ id: string; protocol: string; authorized?: boolean }> }
  >;
  save: (...args: any[]) => Promise<any>;
}

export interface BrowserWorkersClientOptions {
  apiCall?: <T>(path: string, options?: RequestInit) => Promise<T>;
  browserData?: WorkersBrowserDataLike;
  browserProtocols?: WorkersBrowserProtocolsLike;
  enclavePinRegistry?: EnclaveKeyPinRegistry;
  requireEnclaveAttestation?: boolean;
}

function parseTimestampScore(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class BrowserWorkersClient {
  private readonly request: <T>(path: string, options?: RequestInit) => Promise<T>;
  private readonly localEscrow = new Map<string, FleetWorkerRecord>();
  private readonly browserData: WorkersBrowserDataLike;
  private readonly browserProtocols: WorkersBrowserProtocolsLike;
  private readonly enclaveVerifier: EnclaveAttestationVerifier;
  private readonly enclavePinRegistry: EnclaveKeyPinRegistry;
  private readonly requireEnclaveAttestation: boolean;
  private hydratedOwnerDid?: string;

  constructor(options: BrowserWorkersClientOptions = {}) {
    this.browserData = options.browserData ?? browserData;
    this.browserProtocols = options.browserProtocols ?? browserProtocols;
    this.enclaveVerifier = new DefaultEnclaveAttestationVerifier();
    this.enclavePinRegistry = options.enclavePinRegistry ?? new EnclaveKeyPinRegistry();
    this.requireEnclaveAttestation = options.requireEnclaveAttestation === true;
    this.request = options.apiCall ?? (async <T>(path: string, init?: RequestInit): Promise<T> => {
      const snap = this.browserData.getSnapshot();
      let enbox: any;
      if (snap.phase === 'connected' && snap.did && this.browserData.localAccess) {
        enbox = await this.browserData.localAccess(snap.did);
        await ensureGatewaySession(enbox, { requireManagement: true });
      } else throw new Error('Connect your wallet before using workspace controls.');
      try {
        return await api<T>(path, init);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && enbox) {
          await ensureGatewaySession(enbox, { requireManagement: true });
          return api<T>(path, init);
        }
        throw err;
      }
    });
  }

  async verifyAndPinMachineEnclave(machine?: WorkerMachineView): Promise<JsonWebKey | undefined> {
    if (!machine?.enclavePublicKeyJwk) return undefined;
    if (machine.machineId) {
      const snap = this.browserData.getSnapshot();
      await this.enclavePinRegistry.verifyAndPin({
        machineId: machine.machineId,
        enclavePublicKeyJwk: machine.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: machine.coordinatorPublicKeyJwk,
        attestation: machine.enclaveAttestation,
        expectedOwnerDid: snap.phase === 'connected' ? snap.did : undefined,
        verifier: this.enclaveVerifier,
        requireAttestation: this.requireEnclaveAttestation,
      });
    }
    return machine.enclavePublicKeyJwk;
  }

  private slotKey(slotIndex: number): string {
    return `slot-${String(slotIndex).padStart(2, '0')}`;
  }

  private async isFleetEscrowAuthorized(owner: string): Promise<boolean> {
    if (this.browserData.fleetAuthorized) {
      return this.browserData.fleetAuthorized(owner);
    }
    return false;
  }

  async listEscrowedWorkers(options?: { includeRetired?: boolean }): Promise<FleetWorkerRecord[]> {
    const collected: FleetWorkerRecord[] = [];
    try {
      const snap = this.browserData.getSnapshot();
      if (
        snap.phase === 'connected' &&
        snap.did &&
        this.browserData.localAccess &&
        await this.isFleetEscrowAuthorized(snap.did)
      ) {
        if (this.hydratedOwnerDid && this.hydratedOwnerDid !== snap.did) {
          this.localEscrow.clear();
        }
        const enbox = await this.browserData.localAccess(snap.did);
        const dwnRecords: FleetWorkerRecord[] = [];
        const seenCursors = new Set<string>();
        let page: any = await enbox.using(WorkerFleetProtocol).records.query('worker', {
          from: snap.did,
          pagination: { limit: 100 },
        });
        while (page) {
          const values = await mapWithConcurrency<any, FleetWorkerRecord>(
            page.records ?? [],
            4,
            rec => (typeof rec.value === 'function' ? rec.value() : Promise.resolve(rec)) as Promise<FleetWorkerRecord>,
          );
          dwnRecords.push(...values);
          if (typeof page.next === 'function') {
            const nextPage = await page.next();
            if (!nextPage || (!nextPage.records?.length && !nextPage.cursor)) break;
            page = nextPage;
          } else if (page.cursor) {
            const cursorKey = typeof page.cursor === 'string' ? page.cursor : JSON.stringify(page.cursor);
            if (seenCursors.has(cursorKey)) break;
            seenCursors.add(cursorKey);
            page = await enbox.using(WorkerFleetProtocol).records.query('worker', {
              from: snap.did,
              pagination: { limit: 100, cursor: page.cursor },
            });
          } else {
            break;
          }
        }
        // Put localEscrow first and reverse DWN records so later writes tie-break ahead of older writes
        for (const local of this.localEscrow.values()) {
          collected.push({ ...local });
        }
        for (const val of dwnRecords.reverse()) {
          if (val && typeof val.slotIndex === 'number' && typeof val.workerDid === 'string') {
            collected.push({ ...val });
          }
        }
        this.hydratedOwnerDid = snap.did;
      } else {
        for (const local of this.localEscrow.values()) {
          collected.push({ ...local });
        }
      }
    } catch {
      for (const local of this.localEscrow.values()) {
        collected.push({ ...local });
      }
    }

    const sorted = collected
      .filter(val => val && typeof val.slotIndex === 'number' && typeof val.workerDid === 'string')
      .sort((a, b) => {
        const diff = parseTimestampScore(b.updatedAt) - parseTimestampScore(a.updatedAt);
        if (diff !== 0) return diff;
        const strCmp = String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
        if (strCmp !== 0) return strCmp;
        return parseTimestampScore(b.createdAt) - parseTimestampScore(a.createdAt);
      });

    const newestBySlot = new Map<number, FleetWorkerRecord>();
    for (const item of sorted) {
      if (!newestBySlot.has(item.slotIndex)) {
        newestBySlot.set(item.slotIndex, item);
      }
    }

    for (const [slotIdx, item] of newestBySlot) {
      const key = this.slotKey(slotIdx);
      if ((item.status as string) === 'retired') {
        this.localEscrow.delete(key);
      } else {
        this.localEscrow.set(key, structuredClone(item));
      }
    }

    const deduped = Array.from(newestBySlot.values());
    if (options?.includeRetired) {
      return deduped;
    }
    return deduped.filter(item => (item.status as string) !== 'retired');
  }

  async getStatus(): Promise<FleetOverviewResponse> {
    const res = await this.request<any>('/fleet/status');
    const normalized = normalizeOverview(res);
    if (normalized.machine?.enclavePublicKeyJwk) {
      await this.verifyAndPinMachineEnclave(normalized.machine);
    }
    return normalized;
  }

  private async setMachinePower(
    action: 'wake' | 'suspend',
  ): Promise<{ machine: WorkerMachineView; overview: FleetOverviewResponse; enclavePublicKeyJwk?: JsonWebKey }> {
    const res = await this.request<any>(`/fleet/machine/${action}`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    const overview = normalizeOverview(res.overview);
    const machine: WorkerMachineView = res.machine ?? overview.machine;
    const enclaveKey = machine?.enclavePublicKeyJwk ?? overview.machine?.enclavePublicKeyJwk ?? res?.enclavePublicKeyJwk;
    if (enclaveKey) {
      await this.verifyAndPinMachineEnclave({
        ...(overview.machine ?? {}),
        ...(machine ?? {}),
        enclavePublicKeyJwk: enclaveKey,
      });
    }
    return {
      machine,
      overview,
      ...(enclaveKey ? { enclavePublicKeyJwk: enclaveKey } : {}),
    };
  }

  async wakeMachine(): Promise<{ machine: WorkerMachineView; overview: FleetOverviewResponse; enclavePublicKeyJwk?: JsonWebKey }> {
    return this.setMachinePower('wake');
  }

  async inspectWorkerSlot(slotIndex: number): Promise<WorkerSlotStateView> {
    const response = await this.request<any>(`/fleet/workers/${slotIndex}`);
    return normalizeSlotNode(response.node ?? response);
  }

  async approveProposal(
    slotIndex: number,
    proposal: SignedWorkerProposalView,
  ): Promise<{
    committedRecordId: string;
    proposal: SignedWorkerProposalView;
    node: WorkerSlotStateView;
    overview: FleetOverviewResponse;
  }> {
    const sig = proposal.workerSignature;
    const workerDid = proposal.workerDid || '';
    const escrowedWorkers = await this.listEscrowedWorkers();
    const pinnedEscrow = escrowedWorkers.find(w => w.slotIndex === slotIndex);

    if (!pinnedEscrow) {
      // Never derive the verification key from the proposal itself: a did:jwk embedded in the
      // proposal is supplied by whoever produced it, so it proves nothing about the worker.
      throw new Error(
        `Refusing to commit worker proposal: this browser has no escrowed identity for worker slot ${slotIndex}, so its signature cannot be verified.`,
      );
    }
    if (!workerDid || workerDid !== pinnedEscrow.workerDid) {
      throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
    }
    const pubKeys = Array.isArray((pinnedEscrow.portableIdentity as Record<string, unknown> | undefined)?.publicKeys)
      ? ((pinnedEscrow.portableIdentity as { publicKeys: Array<Record<string, unknown>> }).publicKeys)
      : [];
    const firstPub = pubKeys[0];
    let expectedPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string } | null;
    if (firstPub && firstPub.kty === 'OKP' && firstPub.crv === 'Ed25519' && typeof firstPub.x === 'string' && firstPub.x.length > 0) {
      expectedPublicKeyJwk = { kty: 'OKP', crv: 'Ed25519', x: firstPub.x };
    } else {
      const foundPub = pubKeys.find(
        k => k && k.kty === 'OKP' && k.crv === 'Ed25519' && typeof k.x === 'string' && k.x.length > 0,
      );
      expectedPublicKeyJwk = foundPub
        ? { kty: 'OKP', crv: 'Ed25519', x: String(foundPub.x) }
        : extractEd25519PublicKeyFromDidJwk(pinnedEscrow.workerDid);
    }

    if (!expectedPublicKeyJwk) {
      throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
    }
    if (workerDid.startsWith('did:jwk:')) {
      const didKey = extractEd25519PublicKeyFromDidJwk(workerDid);
      if (!didKey || didKey.x !== expectedPublicKeyJwk.x) {
        throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
      }
    }
    if (typeof sig !== 'string' || !sig.trim()) {
      throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
    }
    if (proposal.slotIndex !== undefined && proposal.slotIndex !== slotIndex) {
      throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
    }

    const validSig = await verifyWorkerProposalSignature({
      proposalId: proposal.proposalId,
      runId: proposal.runId,
      workerDid,
      slotIndex,
      targetProtocol: proposal.targetProtocol,
      targetPath: proposal.targetPath,
      recordData: proposal.recordData,
      workerSignature: sig,
      workerPublicKeyJwk: expectedPublicKeyJwk,
    });
    if (validSig !== true) {
      throw new Error('Refusing to commit worker proposal: missing or invalid pinned Ed25519 signature');
    }

    let committedRecordId: string;
    const snap = this.browserData.getSnapshot();
    if (snap.phase !== 'connected' || !snap.did) {
      throw new Error('Connect your Enbox Wallet before committing a worker proposal to your DWN.');
    }
    const ownerDid = snap.did;
    const targetProtocol = proposal.targetProtocol || ASSISTANT_PROTOCOL_URI;
    const targetPath = proposal.targetPath || 'memory';
    const isMemoryTarget =
      (targetProtocol === ASSISTANT_PROTOCOL_URI || targetProtocol === DATA_PROTOCOL_URI) &&
      targetPath === 'memory';

    if (isMemoryTarget) {
      const nowIso = new Date().toISOString();
      const spiffeId = buildWorkerSpiffeId(await ownerDidHash(ownerDid), slotIndex, workerDid);
      const sourceConversationIds = Array.isArray(proposal.sourceConversationIds)
        ? proposal.sourceConversationIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : Array.isArray(proposal.recordData?.sourceConversationIds)
          ? (proposal.recordData.sourceConversationIds as unknown[]).filter(
              (v): v is string => typeof v === 'string' && v.length > 0,
            )
          : [];
      const sourceRecordIds = Array.isArray(proposal.sourceRecordIds)
        ? proposal.sourceRecordIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : Array.isArray(proposal.recordData?.sourceRecordIds)
          ? (proposal.recordData.sourceRecordIds as unknown[]).filter(
              (v): v is string => typeof v === 'string' && v.length > 0,
            )
          : [];
      const provenance: SpiffeActorProvenance = {
        spiffeId,
        workloadKind: 'worker',
        originClass: 'agent',
        recordedAt: nowIso,
      };
      const content = String(proposal.recordData.content ?? proposal.summary);
      const category = String(proposal.recordData.category ?? 'worker-output');
      const kind = typeof proposal.recordData.kind === 'string' ? proposal.recordData.kind : 'fact';
      const created = await this.browserData.createDurable<{ id: string }>(
        'memory',
        {
          content,
          category,
          kind,
          status: 'confirmed',
          originClass: 'agent',
          ...(sourceConversationIds[0] ? { sourceConversationId: sourceConversationIds[0] } : {}),
          evidence: {
            sourceConversationIds,
            sourceRecordIds,
            actorSpiffeId: spiffeId,
          },
          provenance,
          validFrom: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        ownerDid,
      );
      committedRecordId = created.id;
    } else {
      const directory = await this.browserProtocols.list();
      const protocolsList = Array.isArray(directory)
        ? directory
        : Array.isArray(directory?.protocols)
          ? directory.protocols
          : [];
      const match = protocolsList.find(
        p => p.id === targetProtocol || p.protocol === targetProtocol,
      );
      if (!match || match.authorized === false) {
        throw new Error(
          `Target protocol "${targetProtocol}" is not installed or authorized in browser protocols.`,
        );
      }
      const rawKey = `worker-proposal-${proposal.proposalId}`.replace(/[^a-zA-Z0-9_-]/g, '-');
      const idempotencyKey = (rawKey.length >= 16 ? rawKey : `${rawKey}-0000000000000000`).slice(0, 64);
      const saved =
        this.browserProtocols instanceof BrowserProtocolService
          ? await this.browserProtocols.save(match.id, {
              path: targetPath,
              data: proposal.recordData,
              idempotencyKey,
            })
          : this.browserProtocols.save.length === 1
            ? await this.browserProtocols.save({
                protocolId: match.id,
                path: targetPath,
                data: proposal.recordData,
                idempotencyKey,
              })
            : await this.browserProtocols.save(match.id, {
                protocolId: match.id,
                path: targetPath,
                data: proposal.recordData,
                idempotencyKey,
              });
      if (saved && typeof saved === 'object' && 'committed' in saved) {
        if (!saved.committed) {
          throw new Error(saved.message || 'The DWN write is pending confirmation and could not be committed.');
        }
        committedRecordId = saved.record.id;
      } else if (typeof saved?.recordId === 'string' && saved.recordId) {
        committedRecordId = saved.recordId;
      } else if (typeof saved?.id === 'string' && saved.id) {
        committedRecordId = saved.id;
      } else {
        throw new Error('The browser protocol save did not return a committed record ID.');
      }
    }

    const pid = proposal.id || proposal.proposalId;
    const response = await this.request<any>(
      `/fleet/workers/${slotIndex}/proposals/${encodeURIComponent(pid)}/verdict`,
      {
        method: 'POST',
        body: JSON.stringify({
          status: 'accepted',
          committedRecordId,
        }),
      },
    );

    return {
      committedRecordId,
      proposal: normalizeProposal(response.proposal),
      node: normalizeSlotNode(response.node),
      overview: normalizeOverview(response.overview),
    };
  }

  async rejectProposal(
    slotIndex: number,
    proposalId: string,
  ): Promise<{
    proposal: SignedWorkerProposalView;
    node: WorkerSlotStateView;
    overview: FleetOverviewResponse;
  }> {
    const response = await this.request<any>(
      `/fleet/workers/${slotIndex}/proposals/${encodeURIComponent(proposalId)}/verdict`,
      {
        method: 'POST',
        body: JSON.stringify({
          status: 'rejected',
        }),
      },
    );
    return {
      proposal: normalizeProposal(response.proposal),
      node: normalizeSlotNode(response.node),
      overview: normalizeOverview(response.overview),
    };
  }

  async listPendingProposals(): Promise<{ proposals: PendingFleetProposalItem[] }> {
    const res = await this.request<any>('/fleet/proposals');
    const rawList = Array.isArray(res)
      ? res
      : Array.isArray(res?.proposals)
        ? res.proposals
        : [];
    const proposals: PendingFleetProposalItem[] = rawList.map((item: any) => ({
      ...normalizeProposal(item),
      ...(typeof item?.workerName === 'string' ? { workerName: item.workerName } : {}),
      ...(typeof item?.workerRole === 'string' ? { workerRole: item.workerRole } : {}),
    }));
    return { proposals };
  }

  async purgeWorkerReferences(input: {
    recordIds: string[];
    conversationIds?: string[];
  }): Promise<{
    scrubbedSlots?: number;
    scrubbedProposals: number;
    scrubbedMemories: number;
    scrubbedRuns: number;
    details: Array<{
      slotIndex: number;
      workerName?: string;
      proposalsRemoved: number;
      memoriesRemoved: number;
      contextScrubbed: boolean;
    }>;
    overview: FleetOverviewResponse;
  }> {
    const res = await this.request<any>('/fleet/purge', {
      method: 'POST',
      body: JSON.stringify({
        recordIds: input.recordIds,
        ...(input.conversationIds?.length ? { conversationIds: input.conversationIds } : {}),
      }),
    });
    return {
      ...res,
      overview: normalizeOverview(res.overview),
    };
  }
}

export const browserWorkers = new BrowserWorkersClient();
