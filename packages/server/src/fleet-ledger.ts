import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { EnclaveAttestationDocument } from '@briand/shared/enclave-attestation';
import { DEFAULT_WORKER_MACHINE_SPEC, type WorkerMachineSpec } from './machine-provisioner.js';
import { openSecureSqliteDatabase } from './sqlite.js';

export type MachineStatus = 'stopped' | 'running' | 'suspended';

export interface FleetMachineState {
  accountId: string;
  tier: string;
  tierSpec: WorkerMachineSpec;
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

const FORBIDDEN_KEY_FIELDS = new Set([
  'workerPrivateKeyJwk',
  'enclavePrivateKeyJwk',
  'coordinatorPrivateKeyJwk',
  'sealedVaultEnvelope',
  'privateKeys',
]);

function assertKeyFreeValue(value: unknown, path = 'metadata'): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertKeyFreeValue(value[i], `${path}[${i}]`);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.kty === 'string' && typeof obj.d === 'string') {
    throw new Error(`Security violation: JWK private scalar "d" forbidden in Gateway FleetLedger (${path}).`);
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEY_FIELDS.has(k) && v !== undefined && v !== null) {
      throw new Error(`Security violation: "${k}" forbidden in Gateway FleetLedger (${path}.${k}).`);
    }
    assertKeyFreeValue(v, `${path}.${k}`);
  }
}

export class FleetLedger {
  readonly databasePath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly defaultTier: string;
  private readonly getMachineStmt: StatementSync;
  private readonly insertMachineStmt: StatementSync;
  private readonly updateMachineMetaStmt: StatementSync;
  private readonly markAwakeStmt: StatementSync;
  private readonly markSuspendedStmt: StatementSync;

  constructor(options: { path: string; defaultTier?: string; now?: () => number }) {
    this.databasePath = options.path;
    this.db = openSecureSqliteDatabase(options.path, { secureDelete: false });
    this.now = options.now ?? Date.now;
    this.defaultTier = options.defaultTier ?? 'standard';
    this.db.exec(`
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
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  ensureMachine(
    accountId: string,
    defaults: {
      tier?: string;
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
    const machineId = defaults.machineId ?? `cf-wkr-${shortHash}`;
    const volumeId = defaults.volumeId ?? `vol_${shortHash}`;
    const coordinatorDid = defaults.coordinatorDid ?? `did:dht:coordinator-${shortHash}`;
    const region = defaults.region ?? 'iad';
    if (defaults.enclavePublicKeyJwk) assertKeyFreeValue(defaults.enclavePublicKeyJwk, 'enclavePublicKeyJwk');
    if (defaults.coordinatorPublicKeyJwk)
      assertKeyFreeValue(defaults.coordinatorPublicKeyJwk, 'coordinatorPublicKeyJwk');
    if (defaults.enclaveAttestation) {
      assertKeyFreeValue(defaults.enclaveAttestation.enclavePublicKeyJwk, 'enclaveAttestation.enclavePublicKeyJwk');
    }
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
    if (enclaveJwk) assertKeyFreeValue(enclaveJwk, 'enclavePublicKeyJwk');
    if (coordJwk) assertKeyFreeValue(coordJwk, 'coordinatorPublicKeyJwk');
    if (attestation) {
      assertKeyFreeValue(attestation.enclavePublicKeyJwk, 'enclaveAttestation.enclavePublicKeyJwk');
    }

    const internalUrl =
      updates.internalUrl === null
        ? null
        : updates.internalUrl !== undefined
          ? updates.internalUrl
          : (current.internalUrl ?? null);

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
    const tier = typeof row.tier === 'string' && row.tier.trim() ? row.tier : this.defaultTier;
    let activeComputeSeconds = Number(row.active_compute_seconds || 0);
    if (row.status === 'running' && typeof row.active_started_at === 'string') {
      const elapsed = Math.max(0, Math.floor((this.now() - Date.parse(row.active_started_at)) / 1000));
      activeComputeSeconds += elapsed;
    }
    const activeHours = Number((activeComputeSeconds / 3600).toFixed(4));
    return {
      accountId: String(row.account_id),
      tier,
      tierSpec: DEFAULT_WORKER_MACHINE_SPEC,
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

  /**
   * Dumps all serialized JSON/text rows stored in the Gateway `FleetLedger` for
   * zero-key security verification tests.
   */
  dumpAllSerializedContent(): string {
    const tables = ['fleet_machines', 'fleet_gateway_keys', 'fleet_pending_machine_ops'];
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
    const row = this.db.prepare(`SELECT * FROM fleet_gateway_keys ORDER BY created_at DESC LIMIT 1`).get() as
      | Record<string, unknown>
      | undefined;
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

  listMachineOps<T = unknown>(
    accountId: string,
    kind: string,
  ): Array<{ opId: string; dedupeKey?: string; payload: T }> {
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
    const row = (
      kind
        ? this.db
            .prepare(`SELECT COUNT(*) AS cnt FROM fleet_pending_machine_ops WHERE account_id = ? AND kind = ?`)
            .get(accountId, kind)
        : this.db.prepare(`SELECT COUNT(*) AS cnt FROM fleet_pending_machine_ops WHERE account_id = ?`).get(accountId)
    ) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  deleteMachineOp(opId: string): void {
    this.db.prepare(`DELETE FROM fleet_pending_machine_ops WHERE op_id = ?`).run(opId);
  }

  listAllMachines(): FleetMachineState[] {
    const rows = this.db.prepare(`SELECT account_id FROM fleet_machines ORDER BY updated_at DESC`).all() as Array<{
      account_id: string;
    }>;
    return rows.map(row => this.getMachine(String(row.account_id))).filter((m): m is FleetMachineState => Boolean(m));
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
