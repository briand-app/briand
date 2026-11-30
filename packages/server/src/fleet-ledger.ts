import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  FLEET_TIERS,
  isFleetTierId,
  estimateMonthlyInfraCost,
  type FleetTierId,
  type FleetTierSpec,
} from '@briand/shared/fleet-tiers';
import type { MachineStatus, WorkerStatus } from '@briand/shared/worker-fleet-protocol';
import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import type {
  PendingWorkerProposal,
  WorkerProposalRecord,
  WorkerProposalStatus,
} from '@briand/shared/worker-node-protocol';

export class FleetQuotaError extends Error {
  constructor(
    message: string,
    public readonly status = 403,
    public readonly code = 'FLEET_QUOTA_EXCEEDED',
  ) {
    super(message);
  }
}

export interface FleetMachineState {
  accountId: string;
  tier: FleetTierId;
  tierSpec: FleetTierSpec;
  machineId: string;
  volumeId: string;
  coordinatorDid: string;
  region: string;
  status: MachineStatus;
  activeComputeSeconds: number;
  activeHours: number;
  activeStartedAt: string | null;
  internalUrl?: string;
  enclavePublicKeyJwk?: JsonWebKey;
  coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  enclaveAttestation?: EnclaveAttestationDocument;
  updatedAt: string;
}

export interface FleetWorkerSlot {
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
}

const FORBIDDEN_SNAPSHOT_KEYS = new Set([
  'workerPrivateKeyJwk',
  'enclavePrivateKeyJwk',
  'coordinatorPrivateKeyJwk',
  'sealedVaultEnvelope',
  'privateKeys',
]);

function assertKeyFreeSnapshot(value: unknown, path = 'snapshot'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertKeyFreeSnapshot(value[i], `${path}[${i}]`);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.kty === 'string' && typeof obj.d === 'string') {
    throw new Error(`Security violation: JWK private scalar "d" forbidden in Gateway FleetLedger (${path}).`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_SNAPSHOT_KEYS.has(k) && v !== undefined && v !== null) {
      throw new Error(`Security violation: "${k}" forbidden in Gateway FleetLedger (${path}.${k}).`);
    }
    assertKeyFreeSnapshot(v, `${path}.${k}`);
  }
}

export class FleetLedger {
  readonly databasePath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly defaultTier: FleetTierId;
  private readonly getMachineStmt: StatementSync;
  private readonly insertMachineStmt: StatementSync;
  private readonly updateMachineMetaStmt: StatementSync;
  private readonly markAwakeStmt: StatementSync;
  private readonly markSuspendedStmt: StatementSync;
  private readonly listWorkersStmt: StatementSync;
  private readonly getWorkerSlotStmt: StatementSync;
  private readonly updateWorkerStmt: StatementSync;
  private readonly insertWorkerStmt: StatementSync;
  private readonly updateWorkerStatusStmt: StatementSync;
  private readonly upsertNodeSnapshotStmt: StatementSync;
  private readonly loadNodeSnapshotStmt: StatementSync;
  private readonly upsertPendingProposalStmt: StatementSync;
  private readonly listPendingProposalsStmt: StatementSync;
  private readonly listAllProposalsForAccountStmt: StatementSync;
  private readonly listSlotPendingProposalsStmt: StatementSync;
  private readonly updatePendingProposalVerdictStmt: StatementSync;
  private readonly deletePendingProposalStmt: StatementSync;

  constructor(options: { path: string; defaultTier?: FleetTierId; now?: () => number }) {
    this.databasePath = options.path;
    if (options.path !== ':memory:') {
      const dir = dirname(options.path);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        /* Best-effort on non-POSIX filesystems */
      }
    }
    this.db = new DatabaseSync(options.path);
    this.now = options.now ?? Date.now;
    this.defaultTier = options.defaultTier ?? 'starter';
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS fleet_machines (
        account_id TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        machine_id TEXT NOT NULL,
        volume_id TEXT NOT NULL,
        coordinator_did TEXT NOT NULL,
        region TEXT NOT NULL,
        status TEXT NOT NULL,
        active_compute_seconds INTEGER NOT NULL DEFAULT 0,
        active_started_at TEXT,
        internal_url TEXT,
        enclave_public_key_jwk TEXT,
        coordinator_public_key_jwk TEXT,
        enclave_attestation_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fleet_workers (
        account_id TEXT NOT NULL,
        slot_index INTEGER NOT NULL,
        worker_did TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        specialty TEXT NOT NULL,
        dwn_endpoints TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, slot_index)
      );
      CREATE TABLE IF NOT EXISTS fleet_node_snapshots (
        account_id TEXT NOT NULL,
        slot_index INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, slot_index)
      );
      CREATE TABLE IF NOT EXISTS fleet_pending_proposals (
        proposal_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        slot_index INTEGER NOT NULL,
        worker_did TEXT NOT NULL,
        worker_name TEXT NOT NULL,
        worker_role TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_pending_proposals_account ON fleet_pending_proposals(account_id, status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS fleet_gateway_keys (
        key_id TEXT PRIMARY KEY,
        public_jwk_json TEXT NOT NULL,
        sealed_private_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fleet_pending_machine_ops (
        op_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        dedupe_key TEXT,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fleet_pending_machine_ops_account ON fleet_pending_machine_ops(account_id, kind, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_pending_machine_ops_dedupe ON fleet_pending_machine_ops(account_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL;
    `);

    // Safe column migration for pre-existing fleet_machines tables
    const existingCols = new Set(
      (this.db.prepare(`PRAGMA table_info(fleet_machines)`).all() as Array<{ name: string }>).map(c => c.name),
    );
    if (!existingCols.has('internal_url')) {
      this.db.exec(`ALTER TABLE fleet_machines ADD COLUMN internal_url TEXT`);
    }
    if (!existingCols.has('enclave_public_key_jwk')) {
      this.db.exec(`ALTER TABLE fleet_machines ADD COLUMN enclave_public_key_jwk TEXT`);
    }
    if (!existingCols.has('coordinator_public_key_jwk')) {
      this.db.exec(`ALTER TABLE fleet_machines ADD COLUMN coordinator_public_key_jwk TEXT`);
    }
    if (!existingCols.has('enclave_attestation_json')) {
      this.db.exec(`ALTER TABLE fleet_machines ADD COLUMN enclave_attestation_json TEXT`);
    }

    this.getMachineStmt = this.db.prepare(`SELECT * FROM fleet_machines WHERE account_id = ?`);
    this.insertMachineStmt = this.db.prepare(`
      INSERT INTO fleet_machines (
        account_id, tier, machine_id, volume_id, coordinator_did, region, status,
        active_compute_seconds, active_started_at, internal_url, enclave_public_key_jwk, coordinator_public_key_jwk, enclave_attestation_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'suspended', 0, NULL, ?, ?, ?, ?, ?)
    `);
    this.updateMachineMetaStmt = this.db.prepare(`
      UPDATE fleet_machines
      SET machine_id = ?,
          volume_id = ?,
          coordinator_did = ?,
          region = ?,
          internal_url = ?,
          enclave_public_key_jwk = ?,
          coordinator_public_key_jwk = ?,
          enclave_attestation_json = ?,
          updated_at = ?
      WHERE account_id = ?
    `);
    this.markAwakeStmt = this.db.prepare(
      `UPDATE fleet_machines SET status = 'running', active_started_at = ?, updated_at = ? WHERE account_id = ?`,
    );
    this.markSuspendedStmt = this.db.prepare(`
      UPDATE fleet_machines
      SET status = 'suspended',
          active_compute_seconds = active_compute_seconds + ?,
          active_started_at = NULL,
          internal_url = NULL,
          updated_at = ?
      WHERE account_id = ?
    `);
    this.listWorkersStmt = this.db.prepare(
      `SELECT * FROM fleet_workers WHERE account_id = ? ORDER BY slot_index ASC`,
    );
    this.getWorkerSlotStmt = this.db.prepare(
      `SELECT * FROM fleet_workers WHERE account_id = ? AND slot_index = ?`,
    );
    this.updateWorkerStmt = this.db.prepare(`
      UPDATE fleet_workers
      SET worker_did = ?, name = ?, role = ?, specialty = ?, dwn_endpoints = ?, status = ?, updated_at = ?
      WHERE account_id = ? AND slot_index = ?
    `);
    this.insertWorkerStmt = this.db.prepare(`
      INSERT INTO fleet_workers (
        account_id, slot_index, worker_did, name, role, specialty, dwn_endpoints, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.updateWorkerStatusStmt = this.db.prepare(
      `UPDATE fleet_workers SET status = ?, updated_at = ? WHERE account_id = ? AND slot_index = ?`,
    );
    this.upsertNodeSnapshotStmt = this.db.prepare(`
      INSERT INTO fleet_node_snapshots (account_id, slot_index, state_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, slot_index) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
    `);
    this.loadNodeSnapshotStmt = this.db.prepare(
      `SELECT state_json FROM fleet_node_snapshots WHERE account_id = ? AND slot_index = ?`,
    );

    this.upsertPendingProposalStmt = this.db.prepare(`
      INSERT INTO fleet_pending_proposals (
        proposal_id, account_id, slot_index, worker_did, worker_name, worker_role, proposal_json, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(proposal_id) DO UPDATE SET
        slot_index = excluded.slot_index,
        worker_did = excluded.worker_did,
        worker_name = excluded.worker_name,
        worker_role = excluded.worker_role,
        proposal_json = excluded.proposal_json,
        status = excluded.status,
        updated_at = excluded.updated_at
    `);
    this.listPendingProposalsStmt = this.db.prepare(
      `SELECT * FROM fleet_pending_proposals WHERE account_id = ? AND status = 'pending' ORDER BY updated_at DESC`,
    );
    this.listAllProposalsForAccountStmt = this.db.prepare(
      `SELECT * FROM fleet_pending_proposals WHERE account_id = ?`,
    );
    this.listSlotPendingProposalsStmt = this.db.prepare(
      `SELECT proposal_id FROM fleet_pending_proposals WHERE account_id = ? AND slot_index = ? AND status = 'pending'`,
    );
    this.updatePendingProposalVerdictStmt = this.db.prepare(
      `UPDATE fleet_pending_proposals SET status = ?, proposal_json = COALESCE(?, proposal_json), updated_at = ? WHERE account_id = ? AND proposal_id = ?`,
    );
    this.deletePendingProposalStmt = this.db.prepare(
      `DELETE FROM fleet_pending_proposals WHERE account_id = ? AND proposal_id = ?`,
    );
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  ensureMachine(
    accountId: string,
    defaults: {
      tier?: FleetTierId;
      machineId?: string;
      volumeId?: string;
      coordinatorDid?: string;
      region?: string;
      internalUrl?: string;
      enclavePublicKeyJwk?: JsonWebKey;
      coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
      enclaveAttestation?: EnclaveAttestationDocument;
    } = {},
  ): FleetMachineState {
    const existing = this.getMachine(accountId);
    if (existing) {
      const attestationChanged =
        defaults.enclaveAttestation &&
        (!existing.enclaveAttestation ||
          defaults.enclaveAttestation.expiresAt !== existing.enclaveAttestation.expiresAt ||
          defaults.enclaveAttestation.signatureOrQuote !== existing.enclaveAttestation.signatureOrQuote);
      if (
        (defaults.machineId && defaults.machineId !== existing.machineId) ||
        (defaults.volumeId && defaults.volumeId !== existing.volumeId) ||
        (defaults.internalUrl !== undefined && defaults.internalUrl !== existing.internalUrl) ||
        (defaults.enclavePublicKeyJwk && !existing.enclavePublicKeyJwk) ||
        (defaults.coordinatorPublicKeyJwk && !existing.coordinatorPublicKeyJwk) ||
        attestationChanged
      ) {
        return this.updateMachineMetadata(accountId, defaults);
      }
      return existing;
    }
    const tier = defaults.tier ?? this.defaultTier;
    const nowIso = this.isoNow();
    const shortHash = Buffer.from(accountId).toString('hex').slice(0, 12);
    const machineId = defaults.machineId ?? `fly-vm-${shortHash}`;
    const volumeId = defaults.volumeId ?? `vol_${shortHash}`;
    const coordinatorDid = defaults.coordinatorDid ?? `did:dht:coordinator-${shortHash}`;
    const region = defaults.region ?? 'iad';
    this.insertMachineStmt.run(
      accountId,
      tier,
      machineId,
      volumeId,
      coordinatorDid,
      region,
      defaults.internalUrl ?? null,
      defaults.enclavePublicKeyJwk ? JSON.stringify(defaults.enclavePublicKeyJwk) : null,
      defaults.coordinatorPublicKeyJwk ? JSON.stringify(defaults.coordinatorPublicKeyJwk) : null,
      defaults.enclaveAttestation ? JSON.stringify(defaults.enclaveAttestation) : null,
      nowIso,
    );
    return this.getMachine(accountId)!;
  }

  updateMachineMetadata(
    accountId: string,
    updates: {
      machineId?: string;
      volumeId?: string;
      coordinatorDid?: string;
      region?: string;
      internalUrl?: string | null;
      enclavePublicKeyJwk?: JsonWebKey;
      coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
      enclaveAttestation?: EnclaveAttestationDocument;
    },
  ): FleetMachineState {
    const current = this.ensureMachine(accountId);
    const replaced = updates.machineId !== undefined && updates.machineId !== current.machineId;
    const enclaveJwk = updates.enclavePublicKeyJwk ?? (replaced ? undefined : current.enclavePublicKeyJwk);
    const coordJwk = updates.coordinatorPublicKeyJwk ?? (replaced ? undefined : current.coordinatorPublicKeyJwk);
    const attestation = updates.enclaveAttestation ?? (replaced ? undefined : current.enclaveAttestation);
    if (enclaveJwk) assertKeyFreeSnapshot(enclaveJwk, 'enclavePublicKeyJwk');
    if (coordJwk) assertKeyFreeSnapshot(coordJwk, 'coordinatorPublicKeyJwk');
    if (attestation) {
      assertKeyFreeSnapshot(attestation.enclavePublicKeyJwk, 'enclaveAttestation.enclavePublicKeyJwk');
    }

    const internalUrl =
      updates.internalUrl === null
        ? null
        : updates.internalUrl !== undefined
          ? updates.internalUrl
          : current.internalUrl ?? null;

    this.updateMachineMetaStmt.run(
      updates.machineId ?? current.machineId,
      updates.volumeId ?? current.volumeId,
      updates.coordinatorDid ?? current.coordinatorDid,
      updates.region ?? current.region,
      internalUrl,
      enclaveJwk ? JSON.stringify(enclaveJwk) : null,
      coordJwk ? JSON.stringify(coordJwk) : null,
      attestation ? JSON.stringify(attestation) : null,
      this.isoNow(),
      accountId,
    );
    return this.getMachine(accountId)!;
  }

  getMachine(accountId: string): FleetMachineState | undefined {
    const row = this.getMachineStmt.get(accountId) as Record<string, any> | undefined;
    if (!row) return undefined;
    const tier: FleetTierId = isFleetTierId(row.tier) ? row.tier : this.defaultTier;
    const tierSpec = FLEET_TIERS[tier];
    let activeComputeSeconds = Number(row.active_compute_seconds || 0);
    if (row.status === 'running' && typeof row.active_started_at === 'string') {
      const elapsed = Math.max(0, Math.floor((this.now() - Date.parse(row.active_started_at)) / 1000));
      activeComputeSeconds += elapsed;
    }
    const activeHours = Number((activeComputeSeconds / 3600).toFixed(4));
    return {
      accountId: String(row.account_id),
      tier,
      tierSpec,
      machineId: String(row.machine_id),
      volumeId: String(row.volume_id),
      coordinatorDid: String(row.coordinator_did),
      region: String(row.region),
      status: row.status as MachineStatus,
      activeComputeSeconds,
      activeHours,
      activeStartedAt: row.active_started_at ? String(row.active_started_at) : null,
      ...(row.internal_url ? { internalUrl: String(row.internal_url) } : {}),
      ...(row.enclave_public_key_jwk
        ? { enclavePublicKeyJwk: JSON.parse(String(row.enclave_public_key_jwk)) as JsonWebKey }
        : {}),
      ...(row.coordinator_public_key_jwk
        ? {
            coordinatorPublicKeyJwk: JSON.parse(String(row.coordinator_public_key_jwk)) as {
              kty: 'OKP';
              crv: 'Ed25519';
              x: string;
            },
          }
        : {}),
      ...(row.enclave_attestation_json
        ? { enclaveAttestation: JSON.parse(String(row.enclave_attestation_json)) as EnclaveAttestationDocument }
        : {}),
      updatedAt: String(row.updated_at),
    };
  }

  markMachineAwake(accountId: string): FleetMachineState {
    const machine = this.ensureMachine(accountId);
    if (machine.status === 'running') return machine;
    const nowIso = this.isoNow();
    this.markAwakeStmt.run(nowIso, nowIso, accountId);
    return this.getMachine(accountId)!;
  }

  markMachineSuspended(accountId: string): FleetMachineState {
    const machine = this.ensureMachine(accountId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let accrued = 0;
    if (machine.status === 'running' && machine.activeStartedAt) {
      accrued = Math.max(0, Math.floor((nowMs - Date.parse(machine.activeStartedAt)) / 1000));
    }
    this.markSuspendedStmt.run(accrued, nowIso, accountId);
    return this.getMachine(accountId)!;
  }

  private mapWorkerRow(row: Record<string, any>): FleetWorkerSlot {
    return {
      accountId: String(row.account_id),
      slotIndex: Number(row.slot_index),
      workerDid: String(row.worker_did),
      name: String(row.name),
      role: String(row.role),
      specialty: String(row.specialty),
      dwnEndpoints: JSON.parse(String(row.dwn_endpoints || '[]')) as string[],
      status: row.status as WorkerStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listWorkers(accountId: string): FleetWorkerSlot[] {
    const rows = this.listWorkersStmt.all(accountId) as Record<string, any>[];
    return rows.map(row => this.mapWorkerRow(row));
  }

  getWorkerSlot(accountId: string, slotIndex: number): FleetWorkerSlot | undefined {
    const row = this.getWorkerSlotStmt.get(accountId, slotIndex) as Record<string, any> | undefined;
    return row ? this.mapWorkerRow(row) : undefined;
  }

  /** Workers are no longer created through the API; accounts keep their legacy
   * rows, and tests seed fixtures through this. */
  registerWorker(
    accountId: string,
    input: {
      slotIndex: number;
      workerDid: string;
      name: string;
      role: string;
      specialty?: string;
      dwnEndpoints?: string[];
      status?: WorkerStatus;
    },
  ): FleetWorkerSlot {
    const machine = this.ensureMachine(accountId);
    if (!Number.isInteger(input.slotIndex) || input.slotIndex < 1 || input.slotIndex > machine.tierSpec.maxLots) {
      throw new FleetQuotaError(
        `Lot #${input.slotIndex} exceeds your ${machine.tierSpec.label} limit of ${machine.tierSpec.maxLots} worker lots. Upgrade your tier for more lots.`,
        403,
        'MAX_LOTS_EXCEEDED',
      );
    }
    if (!input.workerDid.startsWith('did:')) {
      throw new FleetQuotaError('Worker must have a valid DID.', 400, 'INVALID_WORKER_DID');
    }
    const nowIso = this.isoNow();
    const existing = this.getWorkerSlot(accountId, input.slotIndex);
    const endpoints = JSON.stringify(input.dwnEndpoints ?? []);
    const status: WorkerStatus = input.status ?? 'idle';
    const trimmedName = input.name.trim();
    const trimmedRole = input.role.trim();
    const trimmedSpecialty = (input.specialty ?? input.role).trim();
    if (existing) {
      this.updateWorkerStmt.run(
        input.workerDid,
        trimmedName,
        trimmedRole,
        trimmedSpecialty,
        endpoints,
        status,
        nowIso,
        accountId,
        input.slotIndex,
      );
    } else {
      this.insertWorkerStmt.run(
        accountId,
        input.slotIndex,
        input.workerDid,
        trimmedName,
        trimmedRole,
        trimmedSpecialty,
        endpoints,
        status,
        nowIso,
        nowIso,
      );
    }
    return this.getWorkerSlot(accountId, input.slotIndex)!;
  }

  setWorkerStatus(accountId: string, slotIndex: number, status: WorkerStatus): FleetWorkerSlot {
    const worker = this.getWorkerSlot(accountId, slotIndex);
    if (!worker) throw new FleetQuotaError(`No worker is assigned to Lot #${slotIndex}.`, 404, 'WORKER_NOT_FOUND');
    const isRunningTarget = status === 'running' || status === 'active';
    const wasRunning = worker.status === 'running' || worker.status === 'active';
    if (isRunningTarget && !wasRunning) this.markMachineAwake(accountId);
    this.updateWorkerStatusStmt.run(status, this.isoNow(), accountId, slotIndex);
    return this.getWorkerSlot(accountId, slotIndex)!;
  }

  estimateCost(accountId: string, existingMachine?: FleetMachineState) {
    const machine = existingMachine ?? this.ensureMachine(accountId);
    const infra = estimateMonthlyInfraCost(machine.tier, machine.activeHours);
    return { tier: machine.tier, tierSpec: machine.tierSpec, infra, maxLots: machine.tierSpec.maxLots };
  }

  /**
   * Saves a key-free read mirror of a worker node's DWN state on the Gateway.
   * Strictly rejects any payload containing private JWK scalars (`d`),
   * `workerPrivateKeyJwk`, or `sealedVaultEnvelope`.
   */
  saveNodeSnapshot<T>(accountId: string, slotIndex: number, state: T): void {
    assertKeyFreeSnapshot(state);
    this.upsertNodeSnapshotStmt.run(accountId, slotIndex, JSON.stringify(state), this.isoNow());
  }

  loadNodeSnapshot<T>(accountId: string, slotIndex: number): T | undefined {
    const row = this.loadNodeSnapshotStmt.get(accountId, slotIndex) as { state_json?: string } | undefined;
    if (!row?.state_json) return undefined;
    return JSON.parse(row.state_json) as T;
  }

  upsertPendingProposal(input: {
    accountId: string;
    slotIndex: number;
    workerDid: string;
    workerName: string;
    workerRole: string;
    proposal: WorkerProposalRecord & { id?: string };
  }): void {
    assertKeyFreeSnapshot(input.proposal, 'pendingProposal');
    const proposalId = input.proposal.id || input.proposal.proposalId;
    if (input.proposal.autoCommitted || input.proposal.status !== 'pending') {
      this.deletePendingProposalStmt.run(input.accountId, proposalId);
      return;
    }
    const enriched: PendingWorkerProposal = {
      ...input.proposal,
      id: proposalId,
      workerName: input.workerName,
      workerRole: input.workerRole,
    };
    this.upsertPendingProposalStmt.run(
      proposalId,
      input.accountId,
      input.slotIndex,
      input.workerDid,
      input.workerName,
      input.workerRole,
      JSON.stringify(enriched),
      'pending',
      this.isoNow(),
    );
  }

  syncSlotProposals(input: {
    accountId: string;
    slotIndex: number;
    workerDid: string;
    workerName: string;
    workerRole: string;
    proposals: readonly (WorkerProposalRecord & { id?: string })[];
  }): void {
    const activePendingIds = new Set<string>();
    for (const prop of input.proposals) {
      const pid = prop.id || prop.proposalId;
      if (!prop.autoCommitted && prop.status === 'pending') {
        activePendingIds.add(pid);
        this.upsertPendingProposal({
          accountId: input.accountId,
          slotIndex: input.slotIndex,
          workerDid: input.workerDid,
          workerName: input.workerName,
          workerRole: input.workerRole,
          proposal: prop,
        });
      } else {
        this.deletePendingProposalStmt.run(input.accountId, pid);
      }
    }
    const existingSlotPending = this.listSlotPendingProposalsStmt.all(
      input.accountId,
      input.slotIndex,
    ) as Array<{ proposal_id: string }>;
    for (const row of existingSlotPending) {
      if (!activePendingIds.has(row.proposal_id)) {
        this.deletePendingProposalStmt.run(input.accountId, row.proposal_id);
      }
    }
  }

  recordProposalVerdict(
    accountId: string,
    proposalId: string,
    verdict: WorkerProposalStatus,
    updatedProposal?: WorkerProposalRecord & { id?: string },
  ): void {
    if (updatedProposal) {
      assertKeyFreeSnapshot(updatedProposal, 'updatedProposal');
    }
    if (verdict !== 'pending') {
      this.updatePendingProposalVerdictStmt.run(
        verdict,
        updatedProposal ? JSON.stringify(updatedProposal) : null,
        this.isoNow(),
        accountId,
        proposalId,
      );
    }
  }

  listPendingProposals(accountId: string): PendingWorkerProposal[] {
    const rows = this.listPendingProposalsStmt.all(accountId) as Record<string, any>[];
    const items: PendingWorkerProposal[] = rows.map(row => {
      const parsed = JSON.parse(String(row.proposal_json)) as WorkerProposalRecord & { id?: string };
      return {
        ...parsed,
        id: parsed.id || parsed.proposalId || String(row.proposal_id),
        workerName: String(row.worker_name),
        workerRole: String(row.worker_role),
      };
    });
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
  }

  purgeCascadingRecords(
    accountId: string,
    input: {
      proposalIds?: readonly string[];
      recordIds?: readonly string[];
      conversationIds?: readonly string[];
    },
  ): number {
    const targetProposalIds = new Set((input.proposalIds ?? []).filter(Boolean));
    const targetRecords = new Set((input.recordIds ?? []).filter(Boolean));
    const targetConvs = new Set((input.conversationIds ?? []).filter(Boolean));
    for (const conv of targetConvs) targetRecords.add(conv);

    let removed = 0;
    const rows = this.listAllProposalsForAccountStmt.all(accountId) as Record<string, any>[];
    for (const row of rows) {
      const pid = String(row.proposal_id);
      let shouldDelete = targetProposalIds.has(pid);
      if (!shouldDelete && (targetRecords.size > 0 || targetConvs.size > 0)) {
        try {
          const prop = JSON.parse(String(row.proposal_json)) as WorkerProposalRecord;
          const srcRecs = prop.sourceRecordIds ?? [];
          const srcConvs = prop.sourceConversationIds ?? [];
          const dataSrcRecs = Array.isArray(prop.recordData?.sourceRecordIds)
            ? (prop.recordData.sourceRecordIds as unknown[]).map(String)
            : [];
          if (
            srcRecs.some(r => targetRecords.has(r)) ||
            srcConvs.some(c => targetConvs.has(c) || targetRecords.has(c)) ||
            dataSrcRecs.some(r => targetRecords.has(r))
          ) {
            shouldDelete = true;
          }
        } catch {
          /* ignore malformed JSON */
        }
      }
      if (shouldDelete) {
        const res = this.deletePendingProposalStmt.run(accountId, pid);
        removed += Number(res.changes ?? 0);
      }
    }
    return removed;
  }

  /**
   * Dumps all serialized JSON/text rows stored in the Gateway `FleetLedger` for
   * zero-key security verification tests.
   */
  dumpAllSerializedContent(): string {
    const tables = [
      'fleet_machines',
      'fleet_workers',
      'fleet_node_snapshots',
      'fleet_pending_proposals',
      'fleet_gateway_keys',
      'fleet_pending_machine_ops',
    ];
    const dumped: Record<string, unknown[]> = {};
    for (const table of tables) {
      dumped[table] = this.db.prepare(`SELECT * FROM ${table}`).all() as unknown[];
    }
    return JSON.stringify(dumped);
  }

  /** Account IDs whose machine is recorded as `running` (used for startup reconciliation). */
  listRunningMachineAccountIds(): string[] {
    const rows = this.db
      .prepare(`SELECT account_id FROM fleet_machines WHERE status = 'running' ORDER BY account_id ASC`)
      .all() as Array<{ account_id: string }>;
    return rows.map(row => String(row.account_id));
  }

  /** Returns the persisted (sealed) Gateway signing key, if one exists. */
  getGatewaySigningKey(): { keyId: string; publicKeyJwkJson: string; sealedPrivateJson: string } | undefined {
    const row = this.db
      .prepare(`SELECT * FROM fleet_gateway_keys ORDER BY created_at DESC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      keyId: String(row.key_id),
      publicKeyJwkJson: String(row.public_jwk_json),
      sealedPrivateJson: String(row.sealed_private_json),
    };
  }

  /** Replaces the persisted Gateway signing key (only one active key is kept). */
  saveGatewaySigningKey(input: { keyId: string; publicKeyJwkJson: string; sealedPrivateJson: string }): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`DELETE FROM fleet_gateway_keys`).run();
      this.db
        .prepare(
          `INSERT INTO fleet_gateway_keys (key_id, public_jwk_json, sealed_private_json, created_at) VALUES (?, ?, ?, ?)`,
        )
        .run(input.keyId, input.publicKeyJwkJson, input.sealedPrivateJson, this.isoNow());
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Queues an operation to deliver to a suspended/unreachable worker machine on its next wake.
   * When `dedupeKey` is set, a newer operation replaces the older one with the same key.
   */
  enqueueMachineOp(input: { accountId: string; kind: string; dedupeKey?: string; payload: unknown }): string {
    const payloadJson = JSON.stringify(input.payload);
    const nowIso = this.isoNow();
    const opId = randomUUID();
    if (input.dedupeKey) {
      this.db
        .prepare(`
          INSERT INTO fleet_pending_machine_ops (op_id, account_id, kind, dedupe_key, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(account_id, kind, dedupe_key) WHERE dedupe_key IS NOT NULL
          DO UPDATE SET op_id = excluded.op_id, payload_json = excluded.payload_json, created_at = excluded.created_at
        `)
        .run(opId, input.accountId, input.kind, input.dedupeKey, payloadJson, nowIso);
      return opId;
    }
    this.db
      .prepare(`
        INSERT INTO fleet_pending_machine_ops (op_id, account_id, kind, dedupe_key, payload_json, created_at)
        VALUES (?, ?, ?, NULL, ?, ?)
      `)
      .run(opId, input.accountId, input.kind, payloadJson, nowIso);
    return opId;
  }

  listMachineOps<T = unknown>(accountId: string, kind: string): Array<{ opId: string; dedupeKey?: string; payload: T }> {
    const rows = this.db
      .prepare(
        `SELECT op_id, dedupe_key, payload_json FROM fleet_pending_machine_ops WHERE account_id = ? AND kind = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(accountId, kind) as Array<{ op_id: string; dedupe_key: string | null; payload_json: string }>;
    return rows.map(row => ({
      opId: String(row.op_id),
      ...(row.dedupe_key ? { dedupeKey: String(row.dedupe_key) } : {}),
      payload: JSON.parse(String(row.payload_json)) as T,
    }));
  }

  countMachineOps(accountId: string, kind?: string): number {
    const row = (kind
      ? this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM fleet_pending_machine_ops WHERE account_id = ? AND kind = ?`)
          .get(accountId, kind)
      : this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM fleet_pending_machine_ops WHERE account_id = ?`)
          .get(accountId)) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  deleteMachineOp(opId: string): void {
    this.db.prepare(`DELETE FROM fleet_pending_machine_ops WHERE op_id = ?`).run(opId);
  }

  listAllMachines(): FleetMachineState[] {
    const rows = this.db
      .prepare(`SELECT account_id FROM fleet_machines ORDER BY updated_at DESC`)
      .all() as Array<{ account_id: string }>;
    return rows
      .map((row) => this.getMachine(String(row.account_id)))
      .filter((m): m is FleetMachineState => Boolean(m));
  }

  deleteAccountMachine(accountId: string): boolean {
    const res = this.db.prepare(`DELETE FROM fleet_machines WHERE account_id = ?`).run(accountId);
    this.db.prepare(`DELETE FROM fleet_pending_machine_ops WHERE account_id = ?`).run(accountId);
    return Number(res.changes ?? 0) > 0;
  }

  clearAllMachines(): number {
    const res = this.db.prepare(`DELETE FROM fleet_machines`).run();
    this.db.prepare(`DELETE FROM fleet_pending_machine_ops`).run();
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}
