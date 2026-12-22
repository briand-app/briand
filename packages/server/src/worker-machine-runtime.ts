import { closeDwnSockets, dwnTransportCounts } from './dwn-rpc-client.js';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { Enbox } from '@enbox/api';
import { DwnInterface } from '@enbox/agent';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { DEFAULT_DWN_ENDPOINTS } from './dwn-endpoints.js';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle, BriandProtocol } from '@briand/shared/workspace-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import {
  attestWorkloadSocket,
  buildConnectorSpiffeId,
  buildCoordinatorSpiffeId,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  generateEd25519KeyPair,
  ownerDidHash,
  unsealDelegatedSessionInMachine,
  verifyWorkerProposalSignature,
  type ConnectorRegistrationEntry,
  type FidesTaintLabel,
  type JevSafetyStage,
  type SealedMachineDelegatedSessionEnvelope,
  type SealedWorkerVaultEnvelope,
  type WorkloadRegistrationEntry,
} from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import {
  SoftwareEnclaveAttestationProvider,
  type EnclaveAttestationDocument,
  type EnclaveAttestationProvider,
} from '@briand/shared/enclave-attestation';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { matchWorkerNodePurgeImpact } from '@briand/shared/purge-plan';
import { canonicalJson } from '@briand/shared/record-schema';
import {
  type WorkerActionRecord,
  type WorkerContextRecord,
  type WorkerMemoryRecord,
  type WorkerProposalRecord,
  type WorkerRunRecord,
  type WorkerThinkingRecord,
  type WorkerTraceRecord,
} from '@briand/shared/worker-node-protocol';
import type { FleetWorkerSlot } from './fleet-ledger.js';
import {
  DelegatedDwnSessionPool,
  queryMemoriesWithCoverageFromEnbox,
  queryModuleRecordByIdFromEnbox,
  queryModuleRecordsFromEnbox,
  queryModuleRecordsPageFromEnbox,
  queryProfileFromEnbox,
  hasCurrentModuleGrants,
  queryPurgedDigestsWithCoverageFromEnbox,
  querySessionsFromEnbox,
  querySessionsPageFromEnbox,
  resolveCatalogBundleFromEnbox,
  type MachineDelegatedReadOperation,
  type MachineDelegatedReadResult,
} from './mcp/delegated-dwn-store.js';
import { MemoryMcpError } from './mcp/mcp-server.js';
import type { SafetyCategory } from './safety-classifier.js';
import type { SealedDelegatePayload, SealedDelegatedSessionPayload } from './wallet-oauth/workload-sealer.js';
import { WorkerSandboxManager, type AuthorizedUserGrant, type UseBwrapMode } from './worker-sandbox.js';

export class MachineJevViolationError extends Error {
  constructor(
    message: string,
    public readonly stage: JevSafetyStage,
    public readonly categories: readonly SafetyCategory[],
    public readonly status = 403,
  ) {
    super(message);
    this.name = 'JevPolicyViolationError';
  }
}

export interface MachineWorkerNodeState {
  slot: FleetWorkerSlot;
  registrationEntry?: WorkloadRegistrationEntry;
  activeGrants?: Array<Omit<AuthorizedUserGrant, 'dwnPermissionGrant'>>;
  context: WorkerContextRecord;
  memories: WorkerMemoryRecord[];
  runs: WorkerRunRecord[];
  thinking: (WorkerThinkingRecord & { id: string })[];
  actions: (WorkerActionRecord & { id: string })[];
  traces: (WorkerTraceRecord & { id: string })[];
  proposals: (WorkerProposalRecord & { id: string })[];
}

interface SealedEnclaveKeysEnvelope {
  version: 1 | 2;
  saltHex: string;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

interface UnsealedMachineKeyMaterial {
  enclavePrivateKeyJwk: JsonWebKey;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPrivateKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

interface PersistedWorkerSlotRow {
  slot_index: number;
  slot_json: string;
  registration_entry_json: string;
  grants_json: string;
  sealed_vault_envelope_json: string | null;
  worker_public_key_jwk_json: string | null;
  context_json: string;
  memories_json: string;
  runs_json: string;
  thinking_json: string;
  actions_json: string;
  traces_json: string;
  proposals_json: string;
  updated_at: string;
}

interface RuntimeSlotRecord {
  slot: FleetWorkerSlot;
  registrationEntry: WorkloadRegistrationEntry;
  grants: Map<string, AuthorizedUserGrant>;
  sealedVaultEnvelope?: SealedWorkerVaultEnvelope;
  workerPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  context: WorkerContextRecord;
  memories: WorkerMemoryRecord[];
  runs: WorkerRunRecord[];
  thinking: (WorkerThinkingRecord & { id: string })[];
  actions: (WorkerActionRecord & { id: string })[];
  traces: (WorkerTraceRecord & { id: string })[];
  proposals: (WorkerProposalRecord & { id: string })[];
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    /* non-POSIX fallback */
  }
}

function writeFile0600(filePath: string, content: string | Buffer): void {
  ensureDir0700(dirname(filePath));
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* non-POSIX fallback */
  }
}

function resolveVolumeSecretBytes(dataDir: string): Buffer {
  const envSecret = process.env.ENBOX_MACHINE_VOLUME_SECRET;
  if (envSecret && envSecret.length >= 16) {
    return Buffer.from(envSecret, 'utf8');
  }
  const keyFile = join(dataDir, '.volume.key');
  if (existsSync(keyFile)) {
    return Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
  }
  const generated = randomBytes(32);
  writeFile0600(keyFile, generated.toString('hex'));
  return generated;
}

function deriveEnclaveSealKey(secret: Buffer, salt: Buffer, ownerDid: string, machineId: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', secret, salt, Buffer.from(`enbox-machine-enclave-v1:${ownerDid}:${machineId}`, 'utf8'), 32),
  );
}

function deriveEnclaveSealKeyV2(secret: Buffer, salt: Buffer, ownerDid: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, Buffer.from(`enbox-machine-enclave-v2:${ownerDid}`, 'utf8'), 32));
}

/**
 * Ensures `/data/enclave-keys.sealed.json` (`0600`, AES-256-GCM via HKDF) exists on the
 * per-user `/data` directory and returns ONLY the public keys without retaining private keys.
 */
export async function ensureSealedMachinePublicKeys(
  dataDir: string,
  ownerDid: string,
  machineId: string,
): Promise<{
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}> {
  ensureDir0700(dataDir);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  if (existsSync(sealedPath)) {
    const parsed = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
    if (
      (parsed.version === 1 || parsed.version === 2) &&
      parsed.enclavePublicKeyJwk &&
      parsed.coordinatorPublicKeyJwk
    ) {
      return {
        enclavePublicKeyJwk: parsed.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: parsed.coordinatorPublicKeyJwk,
      };
    }
  }

  const ecdhPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
    'deriveBits',
  ])) as CryptoKeyPair;
  const [enclavePrivateKeyJwk, enclavePublicKeyJwk, coordinatorKeys] = await Promise.all([
    crypto.subtle.exportKey('jwk', ecdhPair.privateKey),
    crypto.subtle.exportKey('jwk', ecdhPair.publicKey),
    generateEd25519KeyPair(),
  ]);

  const material: UnsealedMachineKeyMaterial = {
    enclavePrivateKeyJwk,
    enclavePublicKeyJwk,
    coordinatorPrivateKeyJwk: coordinatorKeys.privateKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };

  const secret = resolveVolumeSecretBytes(dataDir);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const aesKey = deriveEnclaveSealKeyV2(secret, salt, ownerDid);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(ownerDid, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(material), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  // Scrub transient JWK private scalars immediately
  if (enclavePrivateKeyJwk.d) enclavePrivateKeyJwk.d = '';
  if (coordinatorKeys.privateKeyJwk.d) coordinatorKeys.privateKeyJwk.d = '';
  plaintext.fill(0);
  aesKey.fill(0);

  const envelope: SealedEnclaveKeysEnvelope = {
    version: 2,
    saltHex: salt.toString('hex'),
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextHex: encrypted.toString('hex'),
    enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };
  writeFile0600(sealedPath, JSON.stringify(envelope, null, 2));

  return {
    enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };
}

async function loadMachineCryptoKeys(
  dataDir: string,
  ownerDid: string,
  machineId: string,
): Promise<{
  enclavePrivateKey: CryptoKey;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPrivateKey: CryptoKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}> {
  await ensureSealedMachinePublicKeys(dataDir, ownerDid, machineId);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  const envelope = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
  const secret = resolveVolumeSecretBytes(dataDir);
  const salt = Buffer.from(envelope.saltHex, 'hex');
  const iv = Buffer.from(envelope.ivHex, 'hex');
  const tag = Buffer.from(envelope.tagHex, 'hex');
  const ciphertext = Buffer.from(envelope.ciphertextHex, 'hex');
  const isV2 = envelope.version === 2;
  const aesKey = isV2
    ? deriveEnclaveSealKeyV2(secret, salt, ownerDid)
    : deriveEnclaveSealKey(secret, salt, ownerDid, machineId);

  const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  decipher.setAAD(Buffer.from(isV2 ? ownerDid : `${ownerDid}:${machineId}`, 'utf8'));
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  aesKey.fill(0);

  const material = JSON.parse(decrypted.toString('utf8')) as UnsealedMachineKeyMaterial;
  decrypted.fill(0);

  // Import both private keys as non-extractable Web Crypto CryptoKeys!
  const [enclavePrivateKey, coordinatorPrivateKey] = await Promise.all([
    crypto.subtle.importKey('jwk', material.enclavePrivateKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [
      'deriveKey',
      'deriveBits',
    ]),
    crypto.subtle.importKey('jwk', material.coordinatorPrivateKeyJwk, { name: 'Ed25519' }, false, ['sign']),
  ]);

  if (material.enclavePrivateKeyJwk.d) {
    material.enclavePrivateKeyJwk.d = '';
    delete material.enclavePrivateKeyJwk.d;
  }
  if (material.coordinatorPrivateKeyJwk.d) {
    material.coordinatorPrivateKeyJwk.d = '';
    delete material.coordinatorPrivateKeyJwk.d;
  }

  return {
    enclavePrivateKey,
    enclavePublicKeyJwk: material.enclavePublicKeyJwk,
    coordinatorPrivateKey,
    coordinatorPublicKeyJwk: material.coordinatorPublicKeyJwk,
  };
}

export async function issueSealedMachineAttestation(
  dataDir: string,
  ownerDid: string,
  machineId: string,
  options?: { nonce?: string; ttlSeconds?: number; now?: () => number },
): Promise<EnclaveAttestationDocument> {
  const [keys, resolvedOwnerHash] = await Promise.all([
    loadMachineCryptoKeys(dataDir, ownerDid, machineId),
    ownerDidHash(ownerDid),
  ]);
  const provider = new SoftwareEnclaveAttestationProvider({
    machineId,
    ownerDidHash: resolvedOwnerHash,
    enclavePublicKeyJwk: keys.enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: keys.coordinatorPublicKeyJwk,
    coordinatorPrivateKey: keys.coordinatorPrivateKey,
    now: options?.now,
  });
  return provider.issueAttestation({ nonce: options?.nonce, ttlSeconds: options?.ttlSeconds });
}

export interface WorkerMachineRuntimeOptions {
  machineId: string;
  ownerDid: string;
  dataDir: string;
  defaultDwnEndpoints?: string[];
  useBwrap?: UseBwrapMode;
  bwrapBinary?: string;
  remoteBuilderUrl?: string;
  remoteBuilderFetch?: typeof fetch;
  onPrepareSuspend?: () => Promise<void>;
  attestationProvider?: EnclaveAttestationProvider;
  dwnSessionPoolOptions?: {
    production?: boolean;
    didResolver?: ConnectAuthenticationResolver;
    didDhtNetwork?: DidDhtNetworkConfig;
    rpcClient?: EnboxRpc;
  };
  now?: () => string;
}

/**
 * Single-tenant Per-User Isolated Worker Machine Runtime (`Option A2`).
 * - Strictly bound to ONE `ownerDid`.
 * - Persists `/data/enclave-keys.sealed.json` (`0600`) and `/data/worker-state.sqlite` (`0600`, WAL).
 * - NEVER writes `identity.json` to disk and NEVER retains `workerPrivateKeyJwk` on any JS object.
 * - Holds unsealed worker Ed25519 keys solely as non-extractable Web Crypto `CryptoKey`s in a RAM `Map`
 *   that is `.clear()`ed on `prepareSuspend()` and `close()`.
 * - Persists FIDES taint labels across runs on `WorkerContextRecord` & `WorkerMemoryRecord` to defeat
 *   cross-run FIDES laundering.
 */
export class WorkerMachineRuntime {
  readonly machineId: string;
  readonly ownerDid: string;
  readonly ownerHash: string;
  readonly dataDir: string;
  readonly sandboxManager: WorkerSandboxManager;
  private readonly db: DatabaseSync;
  private readonly delegatedSessionPool: DelegatedDwnSessionPool;
  private readonly backgroundSessionPool: DelegatedDwnSessionPool;
  /** Sessions the owner's DWN was found to refuse for a collection; cleared whenever the stored sessions change. */
  private readonly refusedSessions = new Set<string>();
  private readonly sessionMutations = new Map<string, Promise<unknown>>();
  private readonly backgroundDwn: BackgroundDwnStore;
  readonly appArtifacts: MicroAppArtifactStore;
  private readonly onPrepareSuspend?: () => Promise<void>;
  private readonly customAttestationProvider?: EnclaveAttestationProvider;
  private readonly defaultDwnEndpoints: string[];
  private readonly now: () => string;

  private readonly keysPromise: Promise<{
    enclavePrivateKey: CryptoKey;
    enclavePublicKeyJwk: JsonWebKey;
    coordinatorPrivateKey: CryptoKey;
    coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }>;

  /** Non-extractable Web Crypto Ed25519 signing keys per slot (`extractable === false`). */
  private closed = false;

  private readonly getSlotStmt: StatementSync;
  private readonly listSlotsStmt: StatementSync;
  private readonly upsertSlotStmt: StatementSync;
  private readonly upsertDelegatedSessionStmt: StatementSync;
  private readonly getDelegatedSessionStmt: StatementSync;
  private readonly deleteDelegatedSessionStmt: StatementSync;

  constructor(options: WorkerMachineRuntimeOptions) {
    if (!options.ownerDid || !options.ownerDid.startsWith('did:')) {
      throw new Error('WorkerMachineRuntime requires a valid single-tenant ownerDid.');
    }
    this.machineId = options.machineId;
    this.ownerDid = options.ownerDid;
    this.ownerHash = createHash('sha256').update(options.ownerDid).digest('hex').slice(0, 24);
    this.dataDir = options.dataDir;
    ensureDir0700(this.dataDir);
    const lotsDir = join(this.dataDir, 'lots');
    ensureDir0700(lotsDir);

    this.sandboxManager = new WorkerSandboxManager({
      lotsBaseDir: lotsDir,
      useBwrap: options.useBwrap,
      bwrapBinary: options.bwrapBinary,
    });
    this.appArtifacts = new MicroAppArtifactStore({
      rootDir: join(this.dataDir, 'personal-apps'),
      sandbox: this.sandboxManager,
      ...(options.remoteBuilderUrl ? { remoteBuilderUrl: options.remoteBuilderUrl } : {}),
      ...(options.remoteBuilderFetch ? { remoteBuilderFetch: options.remoteBuilderFetch } : {}),
    });
    this.onPrepareSuspend = options.onPrepareSuspend;
    this.defaultDwnEndpoints = options.defaultDwnEndpoints ?? [...DEFAULT_DWN_ENDPOINTS];
    this.customAttestationProvider = options.attestationProvider;
    this.now = options.now ?? (() => new Date().toISOString());

    this.delegatedSessionPool = new DelegatedDwnSessionPool({
      defaultDwnEndpoints: this.defaultDwnEndpoints,
      production: options.dwnSessionPoolOptions?.production,
      didResolver: options.dwnSessionPoolOptions?.didResolver,
      didDhtNetwork: options.dwnSessionPoolOptions?.didDhtNetwork,
      rpcClient: options.dwnSessionPoolOptions?.rpcClient,
    });
    this.backgroundSessionPool = new DelegatedDwnSessionPool({
      defaultDwnEndpoints: this.defaultDwnEndpoints,
      ...options.dwnSessionPoolOptions,
      backgroundWrites: true,
      additionalModules: [{ module: BriandProtocol, permissions: ['read', 'write', 'delete'] }],
    });
    this.backgroundDwn = new BackgroundDwnStore({
      ownerDid: this.ownerDid,
      path: join(this.dataDir, 'background-dwn.sqlite'),
      acquire: (operation, verify) => this.acquireBackgroundHandle(operation, verify),
      resolveBundle: async (module, enbox) => {
        const internal = internalWorkspaceBundle(module);
        if (internal) return internal;
        return resolveCatalogBundleFromEnbox(enbox, module, true);
      },
    });

    const sqlitePath = join(this.dataDir, 'worker-state.sqlite');
    this.db = new DatabaseSync(sqlitePath);
    try {
      chmodSync(sqlitePath, 0o600);
    } catch {
      /* non-POSIX fallback */
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS worker_slots (
        slot_index INTEGER PRIMARY KEY,
        slot_json TEXT NOT NULL,
        registration_entry_json TEXT NOT NULL,
        grants_json TEXT NOT NULL,
        sealed_vault_envelope_json TEXT,
        worker_public_key_jwk_json TEXT,
        context_json TEXT NOT NULL,
        memories_json TEXT NOT NULL,
        runs_json TEXT NOT NULL,
        thinking_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        traces_json TEXT NOT NULL,
        proposals_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revoked_delegated_sessions (context_id TEXT PRIMARY KEY, grant_generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS delegated_dwn_sessions (
        context_id TEXT PRIMARY KEY,
        grant_generation INTEGER NOT NULL,
        allowed_protocols_json TEXT NOT NULL,
        sealed_envelope_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    this.getSlotStmt = this.db.prepare(`SELECT * FROM worker_slots WHERE slot_index = ?`);
    this.listSlotsStmt = this.db.prepare(`SELECT * FROM worker_slots ORDER BY slot_index ASC`);
    this.upsertSlotStmt = this.db.prepare(`
      INSERT INTO worker_slots (
        slot_index, slot_json, registration_entry_json, grants_json,
        sealed_vault_envelope_json, worker_public_key_jwk_json,
        context_json, memories_json, runs_json, thinking_json, actions_json, traces_json, proposals_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slot_index) DO UPDATE SET
        slot_json = excluded.slot_json,
        registration_entry_json = excluded.registration_entry_json,
        grants_json = excluded.grants_json,
        sealed_vault_envelope_json = excluded.sealed_vault_envelope_json,
        worker_public_key_jwk_json = excluded.worker_public_key_jwk_json,
        context_json = excluded.context_json,
        memories_json = excluded.memories_json,
        runs_json = excluded.runs_json,
        thinking_json = excluded.thinking_json,
        actions_json = excluded.actions_json,
        traces_json = excluded.traces_json,
        proposals_json = excluded.proposals_json,
        updated_at = excluded.updated_at
    `);
    this.upsertDelegatedSessionStmt = this.db.prepare(`
      INSERT INTO delegated_dwn_sessions (
        context_id, grant_generation, allowed_protocols_json, sealed_envelope_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(context_id) DO UPDATE SET
        grant_generation = excluded.grant_generation,
        allowed_protocols_json = excluded.allowed_protocols_json,
        sealed_envelope_json = excluded.sealed_envelope_json,
        updated_at = excluded.updated_at
    `);
    this.getDelegatedSessionStmt = this.db.prepare(`SELECT * FROM delegated_dwn_sessions WHERE context_id = ?`);
    this.deleteDelegatedSessionStmt = this.db.prepare(`DELETE FROM delegated_dwn_sessions WHERE context_id = ?`);

    this.keysPromise = loadMachineCryptoKeys(this.dataDir, this.ownerDid, this.machineId);
  }

  async getPublicKeys(): Promise<{
    enclavePublicKeyJwk: JsonWebKey;
    coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  }> {
    const keys = await this.keysPromise;
    return {
      enclavePublicKeyJwk: keys.enclavePublicKeyJwk,
      coordinatorPublicKeyJwk: keys.coordinatorPublicKeyJwk,
    };
  }

  async getEnclaveAttestation(options?: { nonce?: string; ttlSeconds?: number }): Promise<EnclaveAttestationDocument> {
    if (this.customAttestationProvider) {
      return this.customAttestationProvider.issueAttestation(options);
    }
    const [keys, resolvedOwnerHash] = await Promise.all([this.keysPromise, ownerDidHash(this.ownerDid)]);
    const provider = new SoftwareEnclaveAttestationProvider({
      machineId: this.machineId,
      ownerDidHash: resolvedOwnerHash,
      enclavePublicKeyJwk: keys.enclavePublicKeyJwk,
      coordinatorPublicKeyJwk: keys.coordinatorPublicKeyJwk,
      coordinatorPrivateKey: keys.coordinatorPrivateKey,
      now: () => Date.parse(this.now()) || Date.now(),
    });
    return provider.issueAttestation(options);
  }

  private parseSlotRow(row: PersistedWorkerSlotRow): RuntimeSlotRecord {
    return {
      slot: JSON.parse(row.slot_json) as FleetWorkerSlot,
      registrationEntry: JSON.parse(row.registration_entry_json) as WorkloadRegistrationEntry,
      grants: new Map(JSON.parse(row.grants_json) as Array<[string, AuthorizedUserGrant]>),
      sealedVaultEnvelope: row.sealed_vault_envelope_json
        ? (JSON.parse(row.sealed_vault_envelope_json) as SealedWorkerVaultEnvelope)
        : undefined,
      workerPublicKeyJwk: row.worker_public_key_jwk_json
        ? (JSON.parse(row.worker_public_key_jwk_json) as { kty: 'OKP'; crv: 'Ed25519'; x: string })
        : undefined,
      context: JSON.parse(row.context_json) as WorkerContextRecord,
      memories: JSON.parse(row.memories_json) as WorkerMemoryRecord[],
      runs: JSON.parse(row.runs_json) as WorkerRunRecord[],
      thinking: JSON.parse(row.thinking_json) as (WorkerThinkingRecord & { id: string })[],
      actions: JSON.parse(row.actions_json) as (WorkerActionRecord & { id: string })[],
      traces: JSON.parse(row.traces_json) as (WorkerTraceRecord & { id: string })[],
      proposals: JSON.parse(row.proposals_json) as (WorkerProposalRecord & { id: string })[],
    };
  }

  private loadSlotRecord(slotIndex: number): RuntimeSlotRecord | undefined {
    const row = this.getSlotStmt.get(slotIndex) as unknown as PersistedWorkerSlotRow | undefined;
    return row ? this.parseSlotRow(row) : undefined;
  }

  private saveSlotRecord(rec: RuntimeSlotRecord): void {
    const maxHistory = 200;
    if (rec.runs.length > maxHistory) rec.runs.length = maxHistory;
    if (rec.thinking.length > maxHistory) rec.thinking.length = maxHistory;
    if (rec.actions.length > maxHistory) rec.actions.length = maxHistory;
    if (rec.traces.length > maxHistory) rec.traces.length = maxHistory;
    if (rec.memories.length > maxHistory) rec.memories.length = maxHistory;
    if (rec.proposals.length > maxHistory) {
      let resolvedKept = 0;
      rec.proposals = rec.proposals.filter(prop => {
        if (prop.status === 'pending') return true;
        if (resolvedKept < maxHistory) {
          resolvedKept += 1;
          return true;
        }
        return false;
      });
    }
    const nowMs = Date.parse(this.now()) || Date.now();
    for (const [grantKey, grant] of rec.grants) {
      if (Date.parse(grant.expiresAt) <= nowMs) {
        rec.grants.delete(grantKey);
      }
    }
    const ts = this.now();
    this.upsertSlotStmt.run(
      rec.slot.slotIndex,
      JSON.stringify(rec.slot),
      JSON.stringify(rec.registrationEntry),
      JSON.stringify([...rec.grants.entries()]),
      rec.sealedVaultEnvelope ? JSON.stringify(rec.sealedVaultEnvelope) : null,
      rec.workerPublicKeyJwk ? JSON.stringify(rec.workerPublicKeyJwk) : null,
      JSON.stringify(rec.context),
      JSON.stringify(rec.memories),
      JSON.stringify(rec.runs),
      JSON.stringify(rec.thinking),
      JSON.stringify(rec.actions),
      JSON.stringify(rec.traces),
      JSON.stringify(rec.proposals),
      ts,
    );
  }

  private toKeyFreeNodeState(rec: RuntimeSlotRecord): MachineWorkerNodeState {
    const activeGrants = [...rec.grants.values()].map(({ dwnPermissionGrant: _rawGrant, ...safeGrant }) =>
      structuredClone(safeGrant),
    );
    return {
      slot: structuredClone(rec.slot),
      registrationEntry: structuredClone(rec.registrationEntry),
      activeGrants,
      context: structuredClone(rec.context),
      memories: structuredClone(rec.memories),
      runs: structuredClone(rec.runs),
      thinking: structuredClone(rec.thinking),
      actions: structuredClone(rec.actions),
      traces: structuredClone(rec.traces),
      proposals: structuredClone(rec.proposals),
    };
  }

  private async mutateSession<T>(contextId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.sessionMutations.get(contextId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    this.sessionMutations.set(contextId, pending);
    try {
      return await pending;
    } finally {
      if (this.sessionMutations.get(contextId) === pending) this.sessionMutations.delete(contextId);
    }
  }

  async storeDelegatedReadSession(input: {
    contextId: string;
    grantGeneration: number;
    allowedProtocols: string[];
    envelope: SealedMachineDelegatedSessionEnvelope;
  }): Promise<{ ok: true; contextId: string; grantGeneration: number }> {
    return this.mutateSession(input.contextId, async () => {
      // New credentials: whatever was refused before is asked about afresh.
      this.refusedSessions.clear();
      if (
        !Number.isSafeInteger(input.grantGeneration) ||
        input.grantGeneration < 1 ||
        input.envelope.grantGeneration !== input.grantGeneration
      )
        throw new MemoryMcpError('Delegated session generation mismatch.', 400, 'INVALID_DELEGATION_GENERATION');
      if (
        input.envelope.ownerDid !== this.ownerDid ||
        input.envelope.machineId !== this.machineId ||
        input.envelope.contextId !== input.contextId
      )
        throw new MemoryMcpError(
          'Delegated session does not belong to this account and machine.',
          403,
          'WRONG_DELEGATION_OWNER',
        );
      const revoked = this.db
        .prepare('SELECT grant_generation FROM revoked_delegated_sessions WHERE context_id=?')
        .get(input.contextId) as { grant_generation: number } | undefined;
      if (revoked && revoked.grant_generation >= input.grantGeneration)
        throw new MemoryMcpError('This background session was revoked. Renew wallet access.', 403, 'REVOKED');
      const keys = await this.keysPromise;
      const unsealed = await unsealDelegatedSessionInMachine(input.envelope, keys.enclavePrivateKey);
      if (unsealed.ownerDid !== this.ownerDid)
        throw new MemoryMcpError('Unsealed session owner mismatch.', 403, 'WRONG_DELEGATION_OWNER');
      const existing = this.getDelegatedSessionStmt.get(input.contextId) as
        | { grant_generation: number; sealed_envelope_json: string; allowed_protocols_json: string }
        | undefined;
      if (existing?.grant_generation === input.grantGeneration) {
        const previous = await unsealDelegatedSessionInMachine(
          JSON.parse(existing.sealed_envelope_json),
          keys.enclavePrivateKey,
        );
        // Re-sealing identical credentials produces new ciphertext and is safe.
        if (
          canonicalJson(previous) === canonicalJson(unsealed) &&
          canonicalJson(JSON.parse(existing.allowed_protocols_json).sort()) ===
            canonicalJson([...input.allowedProtocols].sort())
        )
          return { ok: true, contextId: input.contextId, grantGeneration: input.grantGeneration };
      }
      if (existing && existing.grant_generation >= input.grantGeneration)
        throw new MemoryMcpError(
          'A newer or different delegated session is already active.',
          409,
          'STALE_DELEGATION_GENERATION',
        );
      if (input.contextId === BACKGROUND_CONTEXT_ID) {
        // Keep still-authorized modules from another browser or the former
        // separate background connection. Adding one module must not remove
        // approvals already held by the account worker.
        const incoming = unsealed as unknown as SealedDelegatedSessionPayload;
        const incomingDid = incoming.delegatePortableDid?.uri;
        if (existing) {
          const previous = (await unsealDelegatedSessionInMachine(
            JSON.parse(existing.sealed_envelope_json),
            keys.enclavePrivateKey,
          )) as unknown as SealedDelegatedSessionPayload;
          if (previous.delegatePortableDid?.uri && previous.delegatePortableDid.uri !== incomingDid) {
            const archive = `${BACKGROUND_CONTEXT_ID}-${createHash('sha256').update(previous.delegatePortableDid.uri).digest('hex').slice(0, 24)}`;
            this.upsertDelegatedSessionStmt.run(
              archive,
              existing.grant_generation,
              existing.allowed_protocols_json,
              existing.sealed_envelope_json,
              this.now(),
            );
            await this.backgroundSessionPool.evictForConnector(this.ownerDid, archive);
          }
        }
        if (incomingDid) {
          const archive = `${BACKGROUND_CONTEXT_ID}-${createHash('sha256').update(incomingDid).digest('hex').slice(0, 24)}`;
          this.deleteDelegatedSessionStmt.run(archive);
          await this.backgroundSessionPool.evictForConnector(this.ownerDid, archive);
        }
        const old = this.db
          .prepare(
            'SELECT context_id FROM delegated_dwn_sessions WHERE context_id LIKE ? ORDER BY updated_at DESC LIMIT -1 OFFSET 16',
          )
          .all(`${BACKGROUND_CONTEXT_ID}-%`) as Array<{ context_id: string }>;
        for (const row of old) {
          this.deleteDelegatedSessionStmt.run(row.context_id);
          await this.backgroundSessionPool.evictForConnector(this.ownerDid, row.context_id);
        }
      }
      await this.delegatedSessionPool.evictForConnector(this.ownerDid, input.contextId);
      await this.backgroundSessionPool.evictForConnector(this.ownerDid, input.contextId);
      this.upsertDelegatedSessionStmt.run(
        input.contextId,
        input.grantGeneration,
        JSON.stringify(input.allowedProtocols),
        JSON.stringify(input.envelope),
        this.now(),
      );
      return { ok: true, contextId: input.contextId, grantGeneration: input.grantGeneration };
    });
  }

  async evictDelegatedReadSession(contextId: string): Promise<{ ok: true }> {
    return this.mutateSession(contextId, async () => {
      const current = this.getDelegatedSessionStmt.get(contextId) as { grant_generation: number } | undefined;
      if (current)
        this.db
          .prepare(
            'INSERT INTO revoked_delegated_sessions(context_id,grant_generation) VALUES(?,?) ON CONFLICT(context_id) DO UPDATE SET grant_generation=max(grant_generation,excluded.grant_generation)',
          )
          .run(contextId, current.grant_generation);
      this.deleteDelegatedSessionStmt.run(contextId);
      if (contextId === BACKGROUND_CONTEXT_ID) {
        this.db.prepare('DELETE FROM delegated_dwn_sessions WHERE context_id LIKE ?').run(`${BACKGROUND_CONTEXT_ID}-%`);
        await this.backgroundSessionPool.close();
      }
      await this.delegatedSessionPool.evictForConnector(this.ownerDid, contextId);
      await this.backgroundSessionPool.evictForConnector(this.ownerDid, contextId);
      return { ok: true };
    });
  }

  hasDelegatedReadSession(contextId: string, expectedGrantGeneration?: number): boolean {
    const row = this.getDelegatedSessionStmt.get(contextId) as { grant_generation?: number } | undefined;
    if (!row) return false;
    if (expectedGrantGeneration !== undefined && Number(row.grant_generation) !== expectedGrantGeneration) {
      return false;
    }
    return true;
  }

  private async acquireDelegatedHandle(
    contextId: string,
    grantGeneration: number | undefined,
    pool = this.delegatedSessionPool,
    verify = true,
  ) {
    const row = this.getDelegatedSessionStmt.get(contextId) as
      | {
          context_id: string;
          grant_generation: number;
          allowed_protocols_json: string;
          sealed_envelope_json: string;
        }
      | undefined;
    if (!row || (grantGeneration !== undefined && Number(row.grant_generation) !== grantGeneration)) {
      throw new MemoryMcpError(
        'Delegated DWN session is missing or superseded in Worker Machine.',
        401,
        'NO_DELEGATED_SESSION',
      );
    }

    const keys = await this.keysPromise;
    const envelope = JSON.parse(row.sealed_envelope_json) as SealedMachineDelegatedSessionEnvelope;
    const allowedProtocols = JSON.parse(row.allowed_protocols_json) as string[];
    const unsealedSession = (await unsealDelegatedSessionInMachine(
      envelope,
      keys.enclavePrivateKey,
    )) as unknown as SealedDelegatedSessionPayload;

    const syntheticEntry: ConnectorRegistrationEntry = {
      entryId: contextId,
      ownerDid: this.ownerDid,
      parentSpiffeId: buildCoordinatorSpiffeId(this.ownerHash, 'coordinator'),
      spiffeId: buildConnectorSpiffeId(this.ownerHash, contextId),
      clientId: contextId,
      displayName: `Account background service (${contextId})`,
      allowedProtocols,
      allowedMemoryScopes: [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
      allowedCapabilities: ['validator'],
      fidesPolicy: {
        allowWithPrivateDwnTaint: true,
        taintAdded: ['private-dwn'],
      },
      grantGeneration: Number(row.grant_generation),
      defaultTtlSeconds: 300,
      createdAt: unsealedSession.createdAt,
      updatedAt: unsealedSession.createdAt,
    };

    const syntheticDelegate: SealedDelegatePayload = {
      ownerDid: this.ownerDid,
      entryId: contextId,
      clientId: contextId,
      grantGeneration: Number(row.grant_generation),
      allowedProtocols,
      allowedMemoryScopes: [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
      providerDid: unsealedSession.providerDid,
      delegatePortableDid: unsealedSession.delegatePortableDid,
      delegateGrants: unsealedSession.delegateGrants,
      sessionRevocations: unsealedSession.sessionRevocations,
      dwnEndpoints: unsealedSession.dwnEndpoints,
      scopeProtocols: unsealedSession.scopeProtocols,
      delegatedSession: unsealedSession,
      sealedAt: unsealedSession.createdAt,
    };

    const handle = await pool.acquireHandle(syntheticEntry, syntheticDelegate, { verify });
    return { handle, allowedProtocols, unsealedSession };
  }

  /**
   * The session to use for a background operation. By default nothing is asked of the owner's DWN here: the DWN
   * refuses a revoked or expired permission on the operation itself, and that refusal is the answer. `verify`
   * asks first, for the one operation whose purpose is to ask (`check-access`) and to find which session a
   * refusal was about. Asking before every operation took most of each operation's time.
   */
  private async acquireBackgroundHandle(
    operation?: BackgroundDataOperation,
    verify = false,
  ): Promise<{ enbox: Enbox; allowedModules: readonly string[] }> {
    if (!this.hasDelegatedReadSession(BACKGROUND_CONTEXT_ID))
      throw new MemoryMcpError('Connect your wallet to continue.', 401, 'NO_DELEGATED_SESSION');
    // The worker keeps a session per browser, newest first. One of them can have lost a permission that a later
    // one still holds. When the DWN refuses a session, asking (verify) finds that out and it is remembered here,
    // so the choice made without asking is the same one asking would make, and the refused session is not tried
    // again for that collection. Without this, the access check answered "ready" (through the session that
    // stands) while every save went to the refused one and failed.
    const kind =
      operation?.operation === 'commit' ||
      operation?.operation === 'write-attachment' ||
      operation?.operation === 'write-file' ||
      operation?.operation === 'promote-attachment-to-file' ||
      operation?.operation === 'notebook-write'
        ? 'write'
        : operation?.operation === 'delete'
          ? 'delete'
          : operation?.operation === 'check-access'
            ? operation.access
            : 'read';
    const refusal = (contextId: string, module: string) => `${contextId}\0${module}\0${kind}`;
    const archived = this.db
      .prepare(
        'SELECT context_id, allowed_protocols_json FROM delegated_dwn_sessions WHERE context_id LIKE ? ORDER BY updated_at DESC LIMIT 16',
      )
      .all(`${BACKGROUND_CONTEXT_ID}-%`) as Array<{ context_id: string; allowed_protocols_json: string }>;
    const module =
      operation?.operation === 'attachment' || operation?.operation === 'write-attachment'
        ? DATA_PROTOCOL_URI
        : operation?.operation === 'write-file' ||
            operation?.operation === 'promote-attachment-to-file' ||
            operation?.operation === 'read-file'
          ? FILES_PROTOCOL_URI
          : operation?.operation === 'notebook-read' || operation?.operation === 'notebook-write'
            ? NOTEBOOK_PROTOCOL_URI
            : operation && 'module' in operation
              ? operation.module
              : undefined;
    const candidates = [
      BACKGROUND_CONTEXT_ID,
      ...archived
        .filter(row => !module || (JSON.parse(row.allowed_protocols_json) as string[]).includes(module))
        .map(row => row.context_id),
    ];
    let first: { enbox: Enbox; allowedModules: readonly string[] } | undefined;
    const modules = new Set<string>();
    let failure: unknown;
    if (!module && !verify) {
      // "Which collections can this worker reach?" is answered from what is stored. Opening every kept session
      // to answer it cost about four seconds per session each time the worker woke, before anything was done.
      // Whether a session still stands is learned when it is used.
      try {
        const main = await this.acquireDelegatedHandle(
          BACKGROUND_CONTEXT_ID,
          undefined,
          this.backgroundSessionPool,
          false,
        );
        return {
          enbox: main.handle.enbox,
          allowedModules: [
            ...new Set([
              ...main.allowedProtocols,
              ...archived.flatMap(row => JSON.parse(row.allowed_protocols_json) as string[]),
            ]),
          ],
        };
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (
          ![401, 403].includes(status ?? 0) &&
          !(error instanceof Error && error.name === 'PermissionGrantNotFoundError')
        )
          throw error;
        // The newest session cannot be opened: fall back to looking through the kept ones.
      }
    }
    for (const contextId of candidates) {
      if (module && !verify && this.refusedSessions.has(refusal(contextId, module))) continue;
      try {
        const { handle, allowedProtocols } = await this.acquireDelegatedHandle(
          contextId,
          undefined,
          this.backgroundSessionPool,
          verify,
        );
        if (module && !allowedProtocols.includes(module)) continue;
        if (module) {
          let methods = [DwnInterface.RecordsQuery, DwnInterface.RecordsRead];
          if (operation?.operation === 'commit') methods = [DwnInterface.RecordsWrite];
          if (operation?.operation === 'delete') methods = [DwnInterface.RecordsDelete];
          if (
            operation?.operation === 'attachment' ||
            operation?.operation === 'read-file' ||
            operation?.operation === 'notebook-read'
          )
            methods = [DwnInterface.RecordsRead, DwnInterface.RecordsQuery];
          if (
            operation?.operation === 'write-attachment' ||
            operation?.operation === 'write-file' ||
            operation?.operation === 'promote-attachment-to-file' ||
            operation?.operation === 'notebook-write'
          )
            methods = [DwnInterface.RecordsWrite, DwnInterface.RecordsRead, DwnInterface.RecordsQuery];
          if (operation?.operation === 'check-access' && operation.access === 'write')
            methods.push(DwnInterface.RecordsWrite);
          if (operation?.operation === 'check-access' && operation.access === 'delete')
            methods.push(DwnInterface.RecordsDelete);
          if (
            !(await hasCurrentModuleGrants(
              handle.enbox,
              module,
              operation && 'path' in operation ? operation.path : undefined,
              methods,
              verify,
            ))
          ) {
            if (verify) this.refusedSessions.add(refusal(contextId, module));
            continue;
          }
          if (verify) this.refusedSessions.delete(refusal(contextId, module));
          return { enbox: handle.enbox, allowedModules: allowedProtocols };
        }
        first ??= { enbox: handle.enbox, allowedModules: allowedProtocols };
        allowedProtocols.forEach(uri => modules.add(uri));
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (
          ![401, 403].includes(status ?? 0) &&
          !(error instanceof Error && error.name === 'PermissionGrantNotFoundError')
        )
          throw error;
        // The whole session was found revoked or expired.
        if (verify && module) this.refusedSessions.add(refusal(contextId, module));
        failure = error;
      }
    }
    if (!module && first) return { enbox: first.enbox, allowedModules: [...modules] };
    if (failure && !(failure instanceof Error && failure.name === 'PermissionGrantNotFoundError')) throw failure;
    throw new MemoryMcpError(
      module ? 'Allow access to this module in your wallet.' : 'Connect your wallet to continue.',
      403,
      'BACKGROUND_PERMISSION_REQUIRED',
    );
  }

  async executeBackgroundData(
    request: BackgroundDataOperation,
    expiresAt: number,
    timing?: { sessionMs?: number },
  ): Promise<BackgroundDataResult> {
    const session = this.getDelegatedSessionStmt.get(BACKGROUND_CONTEXT_ID) as { grant_generation: number } | undefined;
    return this.backgroundDwn.execute(
      request,
      () => {
        if (!session || !this.hasDelegatedReadSession(BACKGROUND_CONTEXT_ID, session.grant_generation))
          throw new MemoryMcpError('Background access was revoked or replaced.', 401, 'NO_DELEGATED_SESSION');
        if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
          throw new MemoryMcpError('The background operation lease expired.', 409, 'JOB_LEASE_LOST');
        }
      },
      timing,
    );
  }

  async executeDelegatedRead(input: {
    contextId: string;
    grantGeneration: number;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult> {
    const { handle, allowedProtocols, unsealedSession } = await this.acquireDelegatedHandle(
      input.contextId,
      input.grantGeneration,
    );
    try {
      const op = input.request;
      if (op.operation === 'listMemories') {
        const res = await queryMemoriesWithCoverageFromEnbox(handle.enbox);
        return { memories: res.memories, memoriesComplete: res.complete };
      }
      if (op.operation === 'listPurgedDigests') {
        const res = await queryPurgedDigestsWithCoverageFromEnbox(handle.enbox);
        return { purgedDigests: res.digests, purgedDigestsComplete: res.complete };
      }
      if (op.operation === 'listSessions') {
        return { sessions: await querySessionsFromEnbox(handle.enbox) };
      }
      if (op.operation === 'querySessionsPage') {
        return {
          sessionsPage: await querySessionsPageFromEnbox(handle.enbox, {
            conversationId: op.conversationId,
            state: op.state,
            maxConversations: op.maxConversations,
          }),
        };
      }
      if (op.operation === 'listModuleRecords') {
        const allowDataCatalog = new Set([...(unsealedSession.scopeProtocols ?? []), ...allowedProtocols]).has(
          DATA_PROTOCOL_URI,
        );
        return {
          moduleRecords: await queryModuleRecordsFromEnbox(
            handle.enbox,
            op.protocol,
            op.path,
            allowDataCatalog,
            undefined,
            op.parentContextId,
          ),
        };
      }
      if (op.operation === 'queryModuleRecordsPage') {
        const allowDataCatalog = new Set([...(unsealedSession.scopeProtocols ?? []), ...allowedProtocols]).has(
          DATA_PROTOCOL_URI,
        );
        return {
          moduleRecordsPage: await queryModuleRecordsPageFromEnbox(handle.enbox, {
            protocol: op.protocol,
            path: op.path,
            allowDataCatalog,
            parentContextId: op.parentContextId,
            query: op.query,
            since: op.since,
            until: op.until,
            sort: op.sort,
            limit: op.limit,
            state: op.state,
            maxScanRows: op.maxScanRows,
          }),
        };
      }
      if (op.operation === 'getModuleRecord') {
        const allowDataCatalog = new Set([...(unsealedSession.scopeProtocols ?? []), ...allowedProtocols]).has(
          DATA_PROTOCOL_URI,
        );
        return {
          moduleRecord: await queryModuleRecordByIdFromEnbox(
            handle.enbox,
            op.protocol,
            op.path,
            op.recordId,
            allowDataCatalog,
            op.parentContextId,
          ),
        };
      }
      if (op.operation === 'readProfile') {
        const allowed = new Set([...(unsealedSession.scopeProtocols ?? []), ...allowedProtocols]).has(
          PROFILE_PROTOCOL_URI,
        );
        if (!allowed) return {};
        return { profile: await queryProfileFromEnbox(handle.enbox) };
      }
      return {};
    } catch (err) {
      const code = (err as { status?: { code?: number } })?.status?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 401 || code === 403 || /unauthorized|forbidden|revoked|grant/i.test(msg)) {
        await this.delegatedSessionPool.evictForConnector(this.ownerDid, input.contextId);
        throw new MemoryMcpError('Remote DWN rejected delegated read grant (revoked or unauthorized).', 401, 'REVOKED');
      }
      throw err;
    }
  }

  listSlots(): MachineWorkerNodeState[] {
    const rows = this.listSlotsStmt.all() as unknown as PersistedWorkerSlotRow[];
    return rows.map(r => this.toKeyFreeNodeState(this.parseSlotRow(r)));
  }

  getSlot(slotIndex: number): MachineWorkerNodeState {
    const rec = this.loadSlotRecord(slotIndex);
    if (!rec) {
      throw new Error(`No worker is registered in Lot #${slotIndex}.`);
    }
    return this.toKeyFreeNodeState(rec);
  }

  async recordProposalVerdict(input: {
    slotIndex: number;
    proposalId: string;
    verdict: 'accepted' | 'rejected';
    committedRecordId?: string;
    verifiedWorkerSignature?: boolean;
  }): Promise<{ proposal: WorkerProposalRecord & { id: string }; node: MachineWorkerNodeState }> {
    const rec = this.loadSlotRecord(input.slotIndex);
    if (!rec) throw new Error(`No worker is registered in Lot #${input.slotIndex}.`);
    const proposal = rec.proposals.find(p => p.id === input.proposalId || p.proposalId === input.proposalId);
    if (!proposal) throw new Error(`Proposal ${input.proposalId} was not found in Lot #${input.slotIndex}.`);

    if (input.verdict === 'accepted') {
      if (input.verifiedWorkerSignature === false) {
        throw new Error('Worker proposal signature verification failed.');
      }
      if (proposal.workerSignature && proposal.workerPublicKeyJwk) {
        const valid = await verifyWorkerProposalSignature({
          proposalId: proposal.proposalId,
          runId: proposal.runId,
          workerDid: proposal.workerDid,
          slotIndex: proposal.slotIndex,
          targetProtocol: proposal.targetProtocol,
          targetPath: proposal.targetPath,
          recordData: proposal.recordData,
          workerSignature: proposal.workerSignature,
          workerPublicKeyJwk: proposal.workerPublicKeyJwk,
        });
        if (!valid) {
          throw new Error('Worker proposal signature verification failed.');
        }
      }
    }

    proposal.status = input.verdict;
    proposal.verdictBy = this.ownerDid;
    proposal.verdictAt = this.now();
    if (input.committedRecordId) {
      proposal.committedRecordId = input.committedRecordId;
    }
    const run = rec.runs.find(r => r.runId === proposal.runId);
    if (run) {
      run.status = input.verdict === 'accepted' ? 'accepted' : 'rejected';
    }
    rec.slot.status = rec.proposals.some(p => p.status === 'pending') ? 'proposal_ready' : 'idle';
    this.saveSlotRecord(rec);
    return {
      proposal: structuredClone(proposal),
      node: this.toKeyFreeNodeState(rec),
    };
  }

  purgeForgetSet(input: {
    recordIds: readonly string[];
    conversationIds?: readonly string[];
    jobIds?: readonly string[];
  }) {
    const targetRecords = new Set(input.recordIds.filter(Boolean));
    const targetConvs = new Set((input.conversationIds ?? []).filter(Boolean));
    for (const convId of targetConvs) targetRecords.add(convId);
    this.backgroundDwn.forget([...targetRecords], input.jobIds ?? []);

    const rows = this.listSlotsStmt.all() as unknown as PersistedWorkerSlotRow[];
    let totalPurgedProposals = 0;
    let totalPurgedMemories = 0;
    let totalPurgedActions = 0;
    let totalScrubbedContexts = 0;
    const nodesSummary: Array<{
      slotIndex: number;
      workerDid: string;
      workerName: string;
      purgedProposals: number;
      purgedMemories: number;
      purgedActions: number;
      scrubbedContext: boolean;
    }> = [];

    for (const row of rows) {
      const rec = this.parseSlotRow(row);
      const { affectedRunIds, matchingProposals, matchingMemories, contextScrubbed } = matchWorkerNodePurgeImpact(
        rec,
        targetRecords,
        targetConvs,
      );

      const removedProposalIds = new Set<string>(matchingProposals.map(prop => prop.id || prop.proposalId));
      const beforeProposals = rec.proposals.length;
      rec.proposals = rec.proposals.filter(prop => {
        const extraDataMatch =
          Array.isArray(prop.recordData?.sourceRecordIds) &&
          (prop.recordData.sourceRecordIds as unknown[]).some(id => targetRecords.has(String(id)));
        if (removedProposalIds.has(prop.id || prop.proposalId) || extraDataMatch) {
          affectedRunIds.add(prop.runId);
          removedProposalIds.add(prop.id || prop.proposalId);
          return false;
        }
        return true;
      });
      const purgedProposals = beforeProposals - rec.proposals.length;

      const matchedMemorySet = new Set(matchingMemories);
      const beforeMemories = rec.memories.length;
      rec.memories = rec.memories.filter(mem => !matchedMemorySet.has(mem));
      const purgedMemories = beforeMemories - rec.memories.length;

      const beforeActions = rec.actions.length;
      if (affectedRunIds.size > 0) {
        rec.runs = rec.runs.filter(run => !affectedRunIds.has(run.runId));
        rec.thinking = rec.thinking.filter(th => !affectedRunIds.has(th.runId));
        rec.actions = rec.actions.filter(
          act => !affectedRunIds.has(act.runId) && !act.recordIds?.some(id => targetRecords.has(id)),
        );
        rec.traces = rec.traces.filter(tr => !affectedRunIds.has(tr.runId));
      } else {
        rec.actions = rec.actions.filter(act => !act.recordIds?.some(id => targetRecords.has(id)));
      }
      const purgedActions = beforeActions - rec.actions.length;

      for (const [grantKey] of rec.grants) {
        for (const recId of targetRecords) {
          if (grantKey.includes(`-${recId}:`)) {
            rec.grants.delete(grantKey);
            break;
          }
        }
      }

      const ws = rec.context.workingState ?? {};
      const lastProposalId = typeof ws.lastProposalId === 'string' ? ws.lastProposalId : undefined;
      const scrubbedContext =
        contextScrubbed || (lastProposalId !== undefined && removedProposalIds.has(lastProposalId));

      if (scrubbedContext) {
        const nextWorkingState = { ...ws };
        delete nextWorkingState.lastRunId;
        delete nextWorkingState.lastProposalId;
        delete nextWorkingState.lastSourceRecordIds;
        const remainingTaints = new Set<FidesTaintLabel>();
        for (const m of rec.memories) {
          for (const t of m.taintLabels ?? []) remainingTaints.add(t);
        }
        for (const r of rec.runs) {
          for (const t of r.taintLabels ?? []) remainingTaints.add(t);
        }
        rec.context = {
          ...rec.context,
          summary: `${rec.slot.name} (${rec.slot.role}) initialized in Lot #${rec.slot.slotIndex}.`,
          taintLabels: [...remainingTaints],
          workingState: nextWorkingState,
          updatedAt: this.now(),
        };
      }

      if (purgedProposals > 0 || purgedMemories > 0 || purgedActions > 0 || scrubbedContext) {
        totalPurgedProposals += purgedProposals;
        totalPurgedMemories += purgedMemories;
        totalPurgedActions += purgedActions;
        if (scrubbedContext) totalScrubbedContexts++;
        rec.slot.status = rec.proposals.some(p => p.status === 'pending') ? 'proposal_ready' : 'idle';
        this.saveSlotRecord(rec);
      }

      nodesSummary.push({
        slotIndex: rec.slot.slotIndex,
        workerDid: rec.slot.workerDid,
        workerName: rec.slot.name,
        purgedProposals,
        purgedMemories,
        purgedActions,
        scrubbedContext,
      });
    }

    return {
      totalPurgedProposals,
      totalPurgedMemories,
      totalPurgedActions,
      totalScrubbedContexts,
      nodes: nodesSummary,
      updatedNodes: this.listSlots(),
    };
  }

  /**
   * Prepares the single-tenant Worker Machine for CRIU / stop suspend:
   * - Terminates any active sandboxed processes & socket harnesses
   * - Clears all in-memory non-extractable worker `CryptoKey`s
   * - Checkpoints SQLite WAL to disk
   */
  async prepareSuspend(): Promise<{ ok: true; preparedAt: string }> {
    await this.sandboxManager.terminateAll();
    await this.delegatedSessionPool.close();
    await this.backgroundSessionPool.close();
    // A frozen machine must not be holding a connection: the DWN would find it dead, and so would the next request.
    closeDwnSockets();
    // How this spell of work reached the DWN (counts only), then start counting afresh.
    if (dwnTransportCounts.socket + dwnTransportCounts.http > 0)
      console.log(JSON.stringify({ event: 'dwn_transport', ...dwnTransportCounts }));
    dwnTransportCounts.socket =
      dwnTransportCounts.http =
      dwnTransportCounts.socketFallback =
      dwnTransportCounts.refusedForRate =
        0;
    if (!this.closed) {
      try {
        this.db.exec(`PRAGMA wal_checkpoint(TRUNCATE);`);
      } catch {
        /* ignore checkpoint error on read-only/closing db */
      }
    }
    await this.onPrepareSuspend?.();
    return {
      ok: true,
      preparedAt: this.now(),
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.prepareSuspend();
    this.closed = true;
    this.backgroundDwn.close();
    this.db.close();
  }
}

export { attestWorkloadSocket };
