import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Enbox } from '@enbox/api';
import { DwnInterface, EnboxUserAgent, HdIdentityVault, InMemorySecretStore, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { AuthManager, MemoryStorage, type ConnectHandler, type ModulePermissionRequest } from '@enbox/auth';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { DidDht, DidJwk, UniversalResolver, createDidDhtMethod, type DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import { DateSort } from '@enbox/dwn-sdk-js';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI, DataProtocol, type BrowserMetadata } from '@briand/shared/data-protocol';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { ASSISTANT_PROTOCOL_URI, AssistantProtocol } from '@briand/shared/protocol';
import { isRecord, canonicalJson, orderBySchema, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from '../protocols.js';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from '../dwn-endpoints.js';
import { PublicDwnRpcClient } from '../dwn-rpc-client.js';
import type { SealedDelegatePayload, WorkloadKeySealer } from '../wallet-oauth/workload-sealer.js';
import {
  MemoryMcpError,
  type McpModuleRecord,
  type McpSessionMessage,
  type McpSessionRecord,
  type MemoryMcpDataStore,
} from './mcp-server.js';
import { OwnerChangeListeners } from '../change-feed.js';

export type StagedVerdictStatus = 'pending' | 'confirmed' | 'dismissed';

export interface StagedMemoryProposal {
  proposalId: string;
  ownerDid: string;
  entryId: string;
  actorSpiffeId: string;
  idempotencyKey: string;
  status: StagedVerdictStatus;
  committedRecordId?: string;
  verdictAt?: string;
  memory: MemoryRecord;
  createdAt: string;
  updatedAt: string;
}

export interface StagedPreparedDraft {
  draftId: string;
  ownerDid: string;
  entryId: string;
  actorSpiffeId: string;
  idempotencyKey: string;
  protocol: string;
  path: string;
  data: Record<string, unknown>;
  status: StagedVerdictStatus;
  committedRecordId?: string;
  verdictAt?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Durable SQLite store for MCP `memory_propose` / `session_checkpoint` proposals
 * and `record_prepare` drafts. Survives Gateway restarts and tracks owner Confirm/Dismiss verdicts.
 */
export class PersistentMcpStagingStore {
  /** Told which owner's queue changed after a proposal or draft is staged or decided. */
  readonly changes = new OwnerChangeListeners();
  private readonly upsertProposalStmt: StatementSync;
  private readonly selectProposalByKeyStmt: StatementSync;
  private readonly selectProposalByIdStmt: StatementSync;
  private readonly listProposalsStmt: StatementSync;
  private readonly updateProposalVerdictStmt: StatementSync;

  private readonly upsertDraftStmt: StatementSync;
  private readonly selectDraftByKeyStmt: StatementSync;
  private readonly selectDraftByIdStmt: StatementSync;
  private readonly listDraftsStmt: StatementSync;
  private readonly updateDraftVerdictStmt: StatementSync;
  private readonly insertBatchKeyStmt: StatementSync;
  private readonly selectBatchKeyStmt: StatementSync;
  private readonly upsertContinuationStmt: StatementSync;
  private readonly selectContinuationStmt: StatementSync;
  private readonly settleContinuationStmt: StatementSync;


  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_memory_proposals (
        proposal_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        actor_spiffe_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        grant_generation INTEGER NOT NULL DEFAULT 0,
        payload_digest TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        committed_record_id TEXT,
        verdict_at TEXT,
        memory_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_did, actor_spiffe_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_proposals_owner ON mcp_memory_proposals(owner_did, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS mcp_prepared_drafts (
        draft_id TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        actor_spiffe_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        grant_generation INTEGER NOT NULL DEFAULT 0,
        payload_digest TEXT,
        protocol TEXT NOT NULL,
        path TEXT NOT NULL,
        data_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        committed_record_id TEXT,
        verdict_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(owner_did, actor_spiffe_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_drafts_owner ON mcp_prepared_drafts(owner_did, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS mcp_idempotency_keys (
        owner_did TEXT NOT NULL,
        actor_spiffe_id TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        operation TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS mcp_input_continuations (
        continuation_key TEXT PRIMARY KEY,
        owner_did TEXT NOT NULL,
        actor_spiffe_id TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        job_id TEXT NOT NULL,
        decision_type TEXT NOT NULL,
        decision_round TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        outcome_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_continuations_owner ON mcp_input_continuations(owner_did, actor_spiffe_id, grant_generation);

      -- Earlier releases kept plaintext copies of memories, records and chats here.
      -- Connected tools now read the owner's DWN live, so the copies are deleted.
      DROP TABLE IF EXISTS mcp_owner_context;
    `);

    const proposalCols = this.db.prepare('PRAGMA table_info(mcp_memory_proposals)').all() as Array<{ name: string }>;
    if (!proposalCols.some(c => c.name === 'payload_digest')) {
      this.db.exec('ALTER TABLE mcp_memory_proposals ADD COLUMN payload_digest TEXT');
    }
    if (!proposalCols.some(c => c.name === 'grant_generation')) {
      this.db.exec('ALTER TABLE mcp_memory_proposals ADD COLUMN grant_generation INTEGER NOT NULL DEFAULT 0');
    }
    const draftCols = this.db.prepare('PRAGMA table_info(mcp_prepared_drafts)').all() as Array<{ name: string }>;
    if (!draftCols.some(c => c.name === 'payload_digest')) {
      this.db.exec('ALTER TABLE mcp_prepared_drafts ADD COLUMN payload_digest TEXT');
    }
    if (!draftCols.some(c => c.name === 'grant_generation')) {
      this.db.exec('ALTER TABLE mcp_prepared_drafts ADD COLUMN grant_generation INTEGER NOT NULL DEFAULT 0');
    }

    this.upsertProposalStmt = this.db.prepare(`
      INSERT INTO mcp_memory_proposals (
        proposal_id, owner_did, entry_id, actor_spiffe_id, idempotency_key,
        grant_generation, payload_digest,
        status, committed_record_id, verdict_at, memory_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, idempotency_key) DO NOTHING
    `);
    this.selectProposalByKeyStmt = this.db.prepare(`
      SELECT * FROM mcp_memory_proposals
      WHERE owner_did = ? AND actor_spiffe_id = ? AND idempotency_key = ?
    `);
    this.selectProposalByIdStmt = this.db.prepare(`
      SELECT * FROM mcp_memory_proposals WHERE owner_did = ? AND proposal_id = ?
    `);
    this.listProposalsStmt = this.db.prepare(`
      SELECT * FROM mcp_memory_proposals WHERE owner_did = ? ORDER BY created_at DESC
    `);
    this.updateProposalVerdictStmt = this.db.prepare(`
      UPDATE mcp_memory_proposals
      SET status = ?, committed_record_id = ?, verdict_at = ?, memory_json = ?, updated_at = ?
      WHERE owner_did = ? AND proposal_id = ?
    `);

    this.upsertDraftStmt = this.db.prepare(`
      INSERT INTO mcp_prepared_drafts (
        draft_id, owner_did, entry_id, actor_spiffe_id, idempotency_key,
        grant_generation, payload_digest,
        protocol, path, data_json, status, committed_record_id, verdict_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, idempotency_key) DO NOTHING
    `);
    this.selectDraftByKeyStmt = this.db.prepare(`
      SELECT * FROM mcp_prepared_drafts
      WHERE owner_did = ? AND actor_spiffe_id = ? AND idempotency_key = ?
    `);
    this.selectDraftByIdStmt = this.db.prepare(`
      SELECT * FROM mcp_prepared_drafts WHERE owner_did = ? AND draft_id = ?
    `);
    this.listDraftsStmt = this.db.prepare(`
      SELECT * FROM mcp_prepared_drafts WHERE owner_did = ? ORDER BY created_at DESC
    `);
    this.updateDraftVerdictStmt = this.db.prepare(`
      UPDATE mcp_prepared_drafts
      SET status = ?, committed_record_id = ?, verdict_at = ?, updated_at = ?
      WHERE owner_did = ? AND draft_id = ?
    `);
    this.insertBatchKeyStmt = this.db.prepare(`
      INSERT INTO mcp_idempotency_keys (
        owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key, payload_digest, result_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key) DO NOTHING
    `);
    this.selectBatchKeyStmt = this.db.prepare(`
      SELECT payload_digest, result_json FROM mcp_idempotency_keys
      WHERE owner_did = ? AND actor_spiffe_id = ? AND grant_generation = ? AND operation = ? AND idempotency_key = ?
    `);
    this.upsertContinuationStmt = this.db.prepare(`
      INSERT INTO mcp_input_continuations (
        continuation_key, owner_did, actor_spiffe_id, grant_generation, tool_name,
        input_digest, job_id, decision_type, decision_round, status, outcome_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)
      ON CONFLICT(continuation_key) DO UPDATE SET
        job_id = excluded.job_id,
        decision_type = excluded.decision_type,
        decision_round = excluded.decision_round,
        status = 'pending',
        outcome_json = NULL,
        updated_at = excluded.updated_at
    `);
    this.selectContinuationStmt = this.db.prepare(`
      SELECT * FROM mcp_input_continuations WHERE continuation_key = ?
    `);
    this.settleContinuationStmt = this.db.prepare(`
      UPDATE mcp_input_continuations
      SET status = ?, outcome_json = ?, updated_at = ?
      WHERE continuation_key = ?
    `);
  }

  saveInputContinuation(input: {
    continuationKey: string;
    ownerDid: string;
    actorSpiffeId: string;
    grantGeneration: number;
    toolName: string;
    inputDigest: string;
    jobId: string;
    decisionType: string;
    decisionRound: string;
  }): void {
    const nowIso = new Date(this.now()).toISOString();
    this.runTx(() => {
      this.upsertContinuationStmt.run(
        input.continuationKey,
        input.ownerDid,
        input.actorSpiffeId,
        input.grantGeneration,
        input.toolName,
        input.inputDigest,
        input.jobId,
        input.decisionType,
        input.decisionRound,
        nowIso,
        nowIso,
      );
    });
  }

  getInputContinuation(continuationKey: string): {
    continuationKey: string;
    ownerDid: string;
    actorSpiffeId: string;
    grantGeneration: number;
    toolName: string;
    inputDigest: string;
    jobId: string;
    decisionType: string;
    decisionRound: string;
    status: 'pending' | 'accepted' | 'declined' | 'cancelled';
    outcome?: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  } | undefined {
    const row = this.selectContinuationStmt.get(continuationKey) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      continuationKey: String(row.continuation_key),
      ownerDid: String(row.owner_did),
      actorSpiffeId: String(row.actor_spiffe_id),
      grantGeneration: Number(row.grant_generation),
      toolName: String(row.tool_name),
      inputDigest: String(row.input_digest),
      jobId: String(row.job_id),
      decisionType: String(row.decision_type),
      decisionRound: String(row.decision_round),
      status: String(row.status) as 'pending' | 'accepted' | 'declined' | 'cancelled',
      ...(typeof row.outcome_json === 'string' && row.outcome_json
        ? { outcome: JSON.parse(row.outcome_json) as Record<string, unknown> }
        : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  settleInputContinuation(
    continuationKey: string,
    status: 'accepted' | 'declined' | 'cancelled',
    outcome: Record<string, unknown>,
  ): void {
    const nowIso = new Date(this.now()).toISOString();
    this.runTx(() => {
      this.settleContinuationStmt.run(status, JSON.stringify(outcome), nowIso, continuationKey);
    });
  }

  private runTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  /** Atomically validates or records a canonical payload digest for an idempotent operation (e.g. batch memory_propose). */
  checkIdempotencyKey(input: {
    ownerDid: string;
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    return this.runTx(() => {
      const existing = this.selectBatchKeyStmt.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.grantGeneration,
        input.operation,
        input.idempotencyKey,
      ) as { payload_digest?: string; result_json?: string | null } | undefined;
      if (existing) {
        if (!existing.payload_digest || existing.payload_digest !== input.payloadDigest) {
          return { conflict: true };
        }
        return {
          conflict: false,
          ...(existing.result_json ? { existingResult: JSON.parse(existing.result_json) as Record<string, unknown> } : {}),
        };
      }
      if (input.result !== undefined) {
        this.insertBatchKeyStmt.run(
          input.ownerDid,
          input.actorSpiffeId,
          input.grantGeneration,
          input.operation,
          input.idempotencyKey,
          input.payloadDigest,
          JSON.stringify(input.result),
          new Date(this.now()).toISOString(),
        );
      }
      return { conflict: false };
    });
  }

  private mapProposalRow(row: Record<string, unknown>): StagedMemoryProposal {
    return {
      proposalId: String(row.proposal_id),
      ownerDid: String(row.owner_did),
      entryId: String(row.entry_id),
      actorSpiffeId: String(row.actor_spiffe_id),
      idempotencyKey: String(row.idempotency_key),
      status: String(row.status) as StagedVerdictStatus,
      ...(typeof row.committed_record_id === 'string' && row.committed_record_id
        ? { committedRecordId: row.committed_record_id }
        : {}),
      ...(typeof row.verdict_at === 'string' && row.verdict_at
        ? { verdictAt: row.verdict_at }
        : {}),
      memory: JSON.parse(String(row.memory_json)) as MemoryRecord,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapDraftRow(row: Record<string, unknown>): StagedPreparedDraft {
    return {
      draftId: String(row.draft_id),
      ownerDid: String(row.owner_did),
      entryId: String(row.entry_id),
      actorSpiffeId: String(row.actor_spiffe_id),
      idempotencyKey: String(row.idempotency_key),
      protocol: String(row.protocol),
      path: String(row.path),
      data: JSON.parse(String(row.data_json)) as Record<string, unknown>,
      status: String(row.status) as StagedVerdictStatus,
      ...(typeof row.committed_record_id === 'string' && row.committed_record_id
        ? { committedRecordId: row.committed_record_id }
        : {}),
      ...(typeof row.verdict_at === 'string' && row.verdict_at
        ? { verdictAt: row.verdict_at }
        : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  stageMemoryProposal(input: {
    ownerDid: string;
    entryId: string;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
    record: Omit<MemoryRecord, 'id'> & { id?: string };
  }): { proposal: StagedMemoryProposal; deduplicated: boolean } {
    const digest =
      input.payloadDigest ??
      createHash('sha256')
        .update(
          canonicalJson({
            content: input.record.content,
            category: input.record.category ?? 'fact',
            kind: input.record.kind ?? 'fact',
            slotKey: input.record.slotKey ?? null,
            supersedesId: input.record.supersedesId ?? null,
            evidence: input.record.evidence ?? [],
          }),
        )
        .digest('hex');
    const generation = input.grantGeneration ?? 0;

    const outcome = this.runTx(() => {
      const existingRow = this.selectProposalByKeyStmt.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown> | undefined;
      if (existingRow) {
        const storedDigest = typeof existingRow.payload_digest === 'string' ? existingRow.payload_digest : '';
        const storedGen = Number(existingRow.grant_generation ?? 0);
        if (!storedDigest || storedDigest !== digest || (generation > 0 && storedGen > 0 && storedGen !== generation)) {
          throw new MemoryMcpError(
            'This idempotencyKey was already used for a different memory proposal.',
            409,
            'IDEMPOTENCY_CONFLICT',
          );
        }
        return { proposal: this.mapProposalRow(existingRow), deduplicated: true };
      }

      const proposalId = input.record.id ?? `mem-${randomUUID()}`;
      const nowIso = new Date(this.now()).toISOString();
      const memory: MemoryRecord = normalizeMemoryRecord({
        ...structuredClone(input.record),
        id: proposalId,
        status: 'unreviewed',
        originClass: 'agent',
        createdAt: input.record.createdAt ?? nowIso,
        updatedAt: input.record.updatedAt ?? nowIso,
      });

      const res = this.upsertProposalStmt.run(
        proposalId,
        input.ownerDid,
        input.entryId,
        input.actorSpiffeId,
        input.idempotencyKey,
        generation,
        digest,
        JSON.stringify(memory),
        nowIso,
        nowIso,
      );
      const savedRow = this.selectProposalByKeyStmt.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown>;
      if (res.changes === 0) {
        const storedDigest = typeof savedRow.payload_digest === 'string' ? savedRow.payload_digest : '';
        if (!storedDigest || storedDigest !== digest) {
          throw new MemoryMcpError(
            'This idempotencyKey was already used for a different memory proposal.',
            409,
            'IDEMPOTENCY_CONFLICT',
          );
        }
      }
      return {
        proposal: this.mapProposalRow(savedRow),
        deduplicated: res.changes === 0,
      };
    });
    if (!outcome.deduplicated) this.changes.emit(input.ownerDid);
    return outcome;
  }

  findProposalByIdempotency(
    ownerDid: string,
    actorSpiffeId: string,
    idempotencyKey: string,
    expected?: { payloadDigest?: string; grantGeneration?: number },
  ): StagedMemoryProposal | undefined {
    const row = this.selectProposalByKeyStmt.get(ownerDid, actorSpiffeId, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    if (expected?.payloadDigest !== undefined) {
      const storedDigest = typeof row.payload_digest === 'string' ? row.payload_digest : '';
      const storedGen = Number(row.grant_generation ?? 0);
      if (
        !storedDigest ||
        storedDigest !== expected.payloadDigest ||
        (expected.grantGeneration && storedGen > 0 && storedGen !== expected.grantGeneration)
      ) {
        throw new MemoryMcpError(
          'This idempotencyKey was already used for a different memory proposal.',
          409,
          'IDEMPOTENCY_CONFLICT',
        );
      }
    }
    return this.mapProposalRow(row);
  }

  listProposalsForOwner(
    ownerDid: string,
    options: { status?: StagedVerdictStatus } = {},
  ): StagedMemoryProposal[] {
    const rows = this.listProposalsStmt.all(ownerDid) as Array<Record<string, unknown>>;
    const mapped = rows.map(r => this.mapProposalRow(r));
    return options.status ? mapped.filter(p => p.status === options.status) : mapped;
  }

  applyProposalVerdict(input: {
    ownerDid: string;
    proposalId: string;
    verdict: 'confirmed' | 'dismissed';
    committedRecordId?: string;
  }): StagedMemoryProposal | undefined {
    const row = this.selectProposalByIdStmt.get(input.ownerDid, input.proposalId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const current = this.mapProposalRow(row);
    const nowIso = new Date(this.now()).toISOString();
    const updatedMemory: MemoryRecord = {
      ...current.memory,
      status: input.verdict === 'confirmed' ? 'confirmed' : 'hidden',
      updatedAt: nowIso,
    };
    this.updateProposalVerdictStmt.run(
      input.verdict,
      input.committedRecordId ?? current.committedRecordId ?? null,
      nowIso,
      JSON.stringify(updatedMemory),
      nowIso,
      input.ownerDid,
      input.proposalId,
    );
    this.changes.emit(input.ownerDid);
    const nextRow = this.selectProposalByIdStmt.get(input.ownerDid, input.proposalId) as Record<
      string,
      unknown
    >;
    return this.mapProposalRow(nextRow);
  }

  stagePreparedDraft(input: {
    ownerDid: string;
    entryId: string;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
    protocol: string;
    path: string;
    data: Record<string, unknown>;
  }): { draft: StagedPreparedDraft; deduplicated: boolean } {
    const digest =
      input.payloadDigest ??
      createHash('sha256')
        .update(canonicalJson({ protocol: input.protocol, path: input.path, data: input.data }))
        .digest('hex');
    const generation = input.grantGeneration ?? 0;

    const outcome = this.runTx(() => {
      const existingRow = this.selectDraftByKeyStmt.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown> | undefined;
      if (existingRow) {
        const storedDigest = typeof existingRow.payload_digest === 'string' ? existingRow.payload_digest : '';
        const storedGen = Number(existingRow.grant_generation ?? 0);
        if (!storedDigest || storedDigest !== digest || (generation > 0 && storedGen > 0 && storedGen !== generation)) {
          throw new MemoryMcpError(
            'This idempotencyKey was already used for a different record draft.',
            409,
            'IDEMPOTENCY_CONFLICT',
          );
        }
        return { draft: this.mapDraftRow(existingRow), deduplicated: true };
      }

      const draftId = `draft-${randomUUID()}`;
      const nowIso = new Date(this.now()).toISOString();
      const res = this.upsertDraftStmt.run(
        draftId,
        input.ownerDid,
        input.entryId,
        input.actorSpiffeId,
        input.idempotencyKey,
        generation,
        digest,
        input.protocol,
        input.path,
        JSON.stringify(input.data),
        nowIso,
        nowIso,
      );
      const savedRow = this.selectDraftByKeyStmt.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown>;
      if (res.changes === 0) {
        const storedDigest = typeof savedRow.payload_digest === 'string' ? savedRow.payload_digest : '';
        if (!storedDigest || storedDigest !== digest) {
          throw new MemoryMcpError(
            'This idempotencyKey was already used for a different record draft.',
            409,
            'IDEMPOTENCY_CONFLICT',
          );
        }
      }
      return {
        draft: this.mapDraftRow(savedRow),
        deduplicated: res.changes === 0,
      };
    });
    if (!outcome.deduplicated) this.changes.emit(input.ownerDid);
    return outcome;
  }

  listDraftsForOwner(
    ownerDid: string,
    options: { status?: StagedVerdictStatus } = {},
  ): StagedPreparedDraft[] {
    const rows = this.listDraftsStmt.all(ownerDid) as Array<Record<string, unknown>>;
    const mapped = rows.map(r => this.mapDraftRow(r));
    return options.status ? mapped.filter(d => d.status === options.status) : mapped;
  }

  applyDraftVerdict(input: {
    ownerDid: string;
    draftId: string;
    verdict: 'confirmed' | 'dismissed';
    committedRecordId?: string;
  }): StagedPreparedDraft | undefined {
    const row = this.selectDraftByIdStmt.get(input.ownerDid, input.draftId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const current = this.mapDraftRow(row);
    const nowIso = new Date(this.now()).toISOString();
    this.updateDraftVerdictStmt.run(
      input.verdict,
      input.committedRecordId ?? current.committedRecordId ?? null,
      nowIso,
      nowIso,
      input.ownerDid,
      input.draftId,
    );
    this.changes.emit(input.ownerDid);
    const nextRow = this.selectDraftByIdStmt.get(input.ownerDid, input.draftId) as Record<
      string,
      unknown
    >;
    return this.mapDraftRow(nextRow);
  }
}

interface CachedDelegateHandle {
  cacheKey: string;
  ownerDid: string;
  entryId: string;
  grantGeneration: number;
  expiresAt: number;
  tempDir: string;
  agent: EnboxUserAgent;
  auth: AuthManager;
  enbox: Enbox;
  inUse: number;
  evicted: boolean;
}

const DEFAULT_CACHE_MAX_ENTRIES = 32;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

function unwrapCatalogRecordData(bundle: ProtocolBundle, pathStr: string, raw: unknown): Record<string, unknown> {
  if (bundle.storage === 'broker-catalog-v1' && isRecord(raw) && raw.schemaVersion === 1 && isRecord(raw.data)) {
    const pathDesc = protocolPaths(bundle).find(p => p.path === pathStr);
    if (pathDesc) {
      const expectedDigest = createHash('sha256')
        .update(bundle.id + '\0' + JSON.stringify(orderBySchema(pathDesc.schema, raw.data)))
        .digest('hex');
      if (raw.inputDigest === expectedDigest) {
        return raw.data as Record<string, unknown>;
      }
    }
    return raw.data as Record<string, unknown>;
  }
  return isRecord(raw) ? (raw as Record<string, unknown>) : { value: raw };
}

export interface DelegatedDwnSessionPoolOptions {
  sealer?: WorkloadKeySealer;
  defaultDwnEndpoints?: readonly string[];
  production?: boolean;
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  rpcClient?: EnboxRpc;
  maxCacheEntries?: number;
  cacheTtlMs?: number;
  now?: () => number;
  /** Only the isolated background service opts into writes. MCP pools stay read-only. */
  backgroundWrites?: boolean;
  additionalModules?: readonly ModulePermissionRequest[];
}

/**
 * Hydrates isolated read-only `@enbox/api` `Enbox` sessions from `WorkloadKeySealer`
 * delegated session grants, using wallet-selected DWNs with safe cloud transport, grant revocation checks,
 * and bounded TTL eviction (`<= 32` entries).
 */
export class DelegatedDwnSessionPool {
  private readonly cache = new Map<string, Promise<CachedDelegateHandle>>();
  private readonly resolvedHandles = new Map<string, CachedDelegateHandle>();
  private readonly pendingDestructions = new Set<Promise<void>>();
  private readonly production: boolean;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DelegatedDwnSessionPoolOptions) {
    this.production = options.production ?? process.env.NODE_ENV === 'production';
    this.maxEntries = options.maxCacheEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private async selectedDwnEndpoints(ownerDid: string, candidates: readonly string[] | undefined): Promise<string[]> {
    const options = { fallback: this.options.defaultDwnEndpoints, allowLoopback: !this.production };
    if (candidates?.length) return normalizeDwnEndpoints(candidates, !this.production);
    const resolver = this.options.didResolver ?? new UniversalResolver({ didResolvers: [this.options.didDhtNetwork ? createDidDhtMethod(this.options.didDhtNetwork) : DidDht, DidJwk] });
    return resolveOwnerDwnEndpoints(ownerDid, resolver, options);
  }

  private destroyHandle(handle: CachedDelegateHandle): Promise<void> {
    const p = (async () => {
      try {
        handle.enbox.close();
      } catch {
        // Best-effort close
      }
      try {
        await handle.auth.shutdown({ timeout: 500 });
      } catch {
        // Best-effort auth shutdown
      }
      try {
        await handle.agent.shutdown({ syncStopTimeoutMs: 500 });
      } catch {
        // Best-effort shutdown
      }
      try {
        await rm(handle.tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    })();
    this.pendingDestructions.add(p);
    void p.finally(() => {
      this.pendingDestructions.delete(p);
    });
    return p;
  }

  retainHandle(handle: CachedDelegateHandle): void {
    handle.inUse += 1;
  }

  releaseHandle(handle: CachedDelegateHandle): void {
    handle.inUse = Math.max(0, handle.inUse - 1);
    if (handle.evicted && handle.inUse === 0) {
      void this.destroyHandle(handle);
    }
  }

  async evictForConnector(ownerDid: string, entryId: string): Promise<void> {
    const prefix = `${ownerDid}\0${entryId}\0`;
    const toDestroy: Promise<void>[] = [];
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) {
        const pending = this.cache.get(key);
        this.cache.delete(key);
        const resolved = this.resolvedHandles.get(key);
        this.resolvedHandles.delete(key);
        if (resolved) {
          resolved.evicted = true;
          if (resolved.inUse === 0) toDestroy.push(this.destroyHandle(resolved));
        } else if (pending) {
          toDestroy.push(
            pending.then(h => {
              h.evicted = true;
              if (h.inUse === 0) return this.destroyHandle(h);
            }).catch(() => {}),
          );
        }
      }
    }
    await Promise.allSettled(toDestroy);
  }

  private async pruneCacheIfNeeded(excludeKey?: string): Promise<void> {
    const nowMs = this.now();
    for (const [key, handle] of [...this.resolvedHandles.entries()]) {
      if (key !== excludeKey && handle.expiresAt <= nowMs) {
        this.cache.delete(key);
        this.resolvedHandles.delete(key);
        handle.evicted = true;
        if (handle.inUse === 0) await this.destroyHandle(handle);
      }
    }
    while (this.cache.size > this.maxEntries) {
      let oldestKey: string | undefined;
      for (const candidate of this.cache.keys()) {
        if (candidate !== excludeKey) {
          oldestKey = candidate;
          break;
        }
      }
      if (oldestKey === undefined) break;
      const pending = this.cache.get(oldestKey);
      const resolved = this.resolvedHandles.get(oldestKey);
      this.cache.delete(oldestKey);
      this.resolvedHandles.delete(oldestKey);
      if (resolved) {
        resolved.evicted = true;
        if (resolved.inUse === 0) await this.destroyHandle(resolved);
      } else if (pending) {
        await pending.then(h => {
          h.evicted = true;
          if (h.inUse === 0) return this.destroyHandle(h);
        }).catch(() => {});
      }
    }
  }

  /**
   * `verify: false` skips asking the owner's DWN whether the session was revoked. The DWN refuses a revoked or
   * expired permission on the request itself, so a caller that reads that refusal need not ask first.
   */
  async acquireHandle(
    entry: ConnectorRegistrationEntry,
    unsealed: SealedDelegatePayload,
    { verify = true }: { verify?: boolean } = {},
  ): Promise<CachedDelegateHandle> {
    const delegatePortableDid =
      unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
    const delegateGrants =
      unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants;
    const sessionRevocations =
      unsealed.sessionRevocations ?? unsealed.delegatedSession?.sessionRevocations ?? [];
    const rawEndpoints =
      unsealed.dwnEndpoints ?? unsealed.delegatedSession?.dwnEndpoints;

    if (!delegatePortableDid || !delegateGrants || delegateGrants.length === 0) {
      throw new MemoryMcpError(
        'Connector does not hold an active delegated DWN session.',
        401,
        'NO_DELEGATED_SESSION',
      );
    }

    const cacheKey = `${entry.ownerDid}\0${entry.entryId}\0${unsealed.grantGeneration}`;
    const existingResolved = this.resolvedHandles.get(cacheKey);
    let staleDestroy: Promise<void> | undefined;
    if (existingResolved) {
      if (existingResolved.expiresAt > this.now()) {
        const status = await existingResolved.auth.getConnectionStatus({ checkRevoked: verify });
        if (!['active', 'expiring-soon'].includes(status.state)) {
          await this.evictForConnector(entry.ownerDid, entry.entryId);
          throw new MemoryMcpError(
            'Delegated wallet session was revoked or expired on the owner DWN.',
            401,
            'REVOKED',
          );
        }
        return existingResolved;
      }
      this.cache.delete(cacheKey);
      this.resolvedHandles.delete(cacheKey);
      existingResolved.evicted = true;
      staleDestroy = existingResolved.inUse === 0 ? this.destroyHandle(existingResolved) : undefined;
    }

    const inflight = this.cache.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    // Register `createPromise` synchronously before any `await` so concurrent
    // MCP reads (e.g. `Promise.all([listMemories(), listPurgedDigests()])`)
    // coalesce onto one single `EnboxUserAgent` + LevelDB handle.
    const createPromise = (async (): Promise<CachedDelegateHandle> => {
      if (staleDestroy) {
        await staleDestroy;
      }
      await this.pruneCacheIfNeeded(cacheKey);
      const dwnEndpoints = await this.selectedDwnEndpoints(entry.ownerDid, rawEndpoints);
      const tempDir = await mkdtemp(join(tmpdir(), 'enbox-mcp-delegate-'));
      const vaultPassword = randomBytes(32).toString('base64url');

      let agent: EnboxUserAgent | undefined;
      let auth: AuthManager | undefined;
      try {
        const agentVault = new HdIdentityVault({ keyDerivationWorkFactor: 1 });
        agent = await EnboxUserAgent.create({
          dataPath: join(tempDir, 'agent'),
          agentVault,
          secretsApi: new InMemorySecretStore(),
          localDwnStrategy: this.options.backgroundWrites ? 'prefer' : 'off',
          didDhtNetwork: this.options.didDhtNetwork,
          rpcClient: this.options.rpcClient ?? new PublicDwnRpcClient({ allowLoopback: !this.production }),
        });
        // Ephemeral server-side delegate vault DID is strictly local and disposable;
        // never publish it to the public Pkarr DHT.
        agent.did.publish = async ({ did }) => ({
          didDocument: did.document,
          didDocumentMetadata: { published: true },
          didRegistrationMetadata: {},
        });

        if (this.options.didResolver) {
          const didsToPin = new Set<string>([entry.ownerDid]);
          if (unsealed.providerDid) {
            didsToPin.add(unsealed.providerDid);
          }
          for (const didUri of didsToPin) {
            const resolved = await this.options.didResolver.resolve(didUri);
            if (resolved.didDocument) {
              await agent.did.pinResolution(didUri, resolved);
            }
          }
        }

        const scopeUris = new Set<string>([
          ASSISTANT_PROTOCOL_URI,
          ...(unsealed.scopeProtocols ?? []),
          ...entry.allowedProtocols,
        ]);
        const permissions = this.options.backgroundWrites ? ['read', 'write'] as const : ['read'] as const;
        const internalUris = new Set<string>([ASSISTANT_PROTOCOL_URI]);
        const catalogModules = [...scopeUris].filter(uri => !internalUris.has(uri)).flatMap(uri => {
          const known = internalWorkspaceBundle(uri) ?? ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri) ?? legacyReadBundle(uri);
          return known ? [known] : [];
        }).map(b => ({
          module: typedProtocol(b),
          permissions: this.options.backgroundWrites ? ['read', 'write', 'delete'] as const : permissions,
        }));

        const defaultsByUri = new Map<string, ModulePermissionRequest>();
        for (const req of [
          { module: AssistantProtocol, permissions },
          ...catalogModules,
          ...(this.options.additionalModules ?? []),
        ]) {
          const def = ('module' in req ? req.module : req) as { definition?: { module: string }; module?: string };
          const uri = String(def.definition?.module ?? def.module ?? '');
          const prev = defaultsByUri.get(uri);
          if (!prev) defaultsByUri.set(uri, { ...req, permissions: [...req.permissions] });
          else defaultsByUri.set(uri, { ...prev, permissions: [...new Set([...prev.permissions, ...req.permissions])] });
        }
        const defaults = [...defaultsByUri.values()];
        const modules = unsealed.delegatedSession?.moduleRequests ?? defaults;
        if (modules.some(request => {
          const definition = 'module' in request ? request.module : request.definition;
          const uri = 'definition' in definition ? definition.definition.module : definition.module;
          return typeof uri !== 'string' || !scopeUris.has(uri);
        })) throw new MemoryMcpError('Background definitions exceed the approved module scope.', 403, 'FORBIDDEN_SCOPE');

        auth = await AuthManager.create({
          agent,
          storage: new MemoryStorage(),
          password: vaultPassword,
          localDwnStrategy: this.options.backgroundWrites ? 'prefer' : 'off',
          sync: 'off',
          dwnEndpoints,
        });

        // Earlier exported did:jwk sessions retained only the signing key.
        // Derive its existing agreement key inside the worker to recover those
        // approvals without another wallet ceremony or any additional authority.
        const portable = delegatePortableDid.uri.startsWith('did:jwk:')
          ? (await ensureDelegateX25519PrivateKey(delegatePortableDid)).portableDid : delegatePortableDid;
        const connectHandler: ConnectHandler = {
          requestAccess: async () => ({
            connectedDid: entry.ownerDid,
            providerDid: unsealed.providerDid ?? entry.ownerDid,
            delegateDid: delegatePortableDid.uri,
            delegatePortableDid: portable,
            delegateGrants,
            sessionRevocations,
          }),
        };

        const session = await auth.connect({
          modules,
          connectHandler,
          sync: 'off',
        });

        const status = await auth.getConnectionStatus({ checkRevoked: verify });
        if (!['active', 'expiring-soon'].includes(status.state)) {
          throw new MemoryMcpError(
            'Delegated wallet session is revoked or expired on the owner DWN.',
            401,
            'REVOKED',
          );
        }

        const enbox = Enbox.fromSession(session);
        const handle: CachedDelegateHandle = {
          cacheKey,
          ownerDid: entry.ownerDid,
          entryId: entry.entryId,
          grantGeneration: unsealed.grantGeneration,
          expiresAt: this.now() + this.ttlMs,
          tempDir,
          agent,
          auth,
          enbox,
          inUse: 0,
          evicted: false,
        };
        this.resolvedHandles.set(cacheKey, handle);
        return handle;
      } catch (err) {
        this.cache.delete(cacheKey);
        this.resolvedHandles.delete(cacheKey);
        if (auth) {
          try {
            await auth.shutdown({ timeout: 500 });
          } catch {
            // Best-effort
          }
        }
        if (agent) {
          try {
            await agent.shutdown({ syncStopTimeoutMs: 500 });
          } catch {
            // Best-effort
          }
        }
        try {
          await rm(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort
        }
        throw err;
      }
    })();

    this.cache.set(cacheKey, createPromise);
    return createPromise;
  }

  async close(): Promise<void> {
    const inflightEntries = [...this.cache.entries()];
    const resolvedSnapshot = new Map(this.resolvedHandles);
    this.cache.clear();
    this.resolvedHandles.clear();
    const tasks: Promise<void>[] = [...this.pendingDestructions];
    for (const [key, pending] of inflightEntries) {
      const resolved = resolvedSnapshot.get(key);
      if (resolved) {
        tasks.push(this.destroyHandle(resolved));
      } else {
        tasks.push(pending.then(h => this.destroyHandle(h)).catch(() => {}));
      }
    }
    await Promise.allSettled(tasks);
  }
}

export type MachineDelegatedReadOperation =
  | { operation: 'listMemories' }
  | { operation: 'listPurgedDigests' }
  | { operation: 'listSessions' }
  | { operation: 'listModuleRecords'; protocol: string; path: string; parentContextId?: string };

export interface MachineDelegatedReadResult {
  memories?: MemoryRecord[];
  purgedDigests?: string[];
  sessions?: McpSessionRecord[];
  moduleRecords?: McpModuleRecord[];
}

export interface EnclaveDelegatedReadExecutor {
  executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult>;
}

export async function queryMemoriesFromEnbox(enbox: Enbox): Promise<MemoryRecord[]> {
  const collected: MemoryRecord[] = [];
  const page = await enbox
    .using(AssistantProtocol)
    .records.query('memory', { from: enbox.connectedDid, pagination: { limit: 100 } });
  for await (const record of iterateRecordPage(page)) {
    const val = (await record.value()) as Omit<MemoryRecord, 'id'>;
    collected.push(normalizeMemoryRecord({ ...val, id: record.id }));
    if (collected.length >= 1000) break;
  }
  return collected;
}

export async function queryPurgedDigestsFromEnbox(enbox: Enbox): Promise<string[]> {
  const digests = new Set<string>();
  const page = await enbox
    .using(DataProtocol)
    .records.query('purge', { from: enbox.connectedDid, pagination: { limit: 100 } });
  for await (const record of iterateRecordPage(page)) {
    const tombstone = await record.value();
    if (typeof tombstone?.targetDigest === 'string' && tombstone.targetDigest) {
      digests.add(tombstone.targetDigest);
    }
    if (Array.isArray(tombstone?.cascadedDigests)) {
      for (const cd of tombstone.cascadedDigests) {
        if (typeof cd === 'string' && cd) digests.add(cd);
      }
    }
    if (digests.size >= 5000) break;
  }
  return [...digests];
}

export async function querySessionsFromEnbox(enbox: Enbox): Promise<McpSessionRecord[]> {
  const out: McpSessionRecord[] = [];
  const page = await enbox
    .using(AssistantProtocol)
    .records.query('conversation', {
      from: enbox.connectedDid,
      dateSort: DateSort.CreatedDescending,
      pagination: { limit: 50 },
    });
  for await (const record of iterateRecordPage(page)) {
    const val = (await record.value()) as {
      title?: string;
      summary?: string;
      updatedAt?: string;
    };
    out.push({
      id: record.id,
      title: String(val.title || 'Conversation'),
      summary: String(val.summary || ''),
      updatedAt: String(val.updatedAt || record.timestamp || new Date().toISOString()),
    });
    if (out.length >= 200) break;
  }
  // Hydrate bounded recent messages (newest-first, then reversed per conversation) so
  // session_search searches recent conversation content even when conversations lack summaries.
  if (out.length) {
    try {
      const byConv = new Map<string, McpSessionMessage[]>();
      const msgPage = await enbox
        .using(AssistantProtocol)
        .records.query('message', {
          from: enbox.connectedDid,
          dateSort: DateSort.CreatedDescending,
          pagination: { limit: 100 },
        });
      let seen = 0;
      for await (const rec of iterateRecordPage(msgPage)) {
        const val = (await rec.value()) as { conversationId?: string; role?: string; content?: string; createdAt?: string };
        const convId = typeof val?.conversationId === 'string' ? val.conversationId : '';
        const role = val?.role === 'assistant' ? 'assistant' : val?.role === 'user' ? 'user' : undefined;
        const content = typeof val?.content === 'string' ? val.content.trim().slice(0, 600) : '';
        if (convId && role && content) {
          const list = byConv.get(convId) ?? [];
          if (list.length < 12) list.push({ role, content, ...(typeof val.createdAt === 'string' ? { createdAt: val.createdAt } : {}) });
          byConv.set(convId, list);
        }
        if (++seen >= 300) break;
      }
      for (const session of out) {
        const msgs = byConv.get(session.id);
        if (msgs?.length) {
          msgs.reverse();
          session.messages = msgs;
          if (!session.summary) {
            session.summary = msgs.slice(-3).map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 140)}`).join(' | ').slice(0, 300);
          }
        }
      }
    } catch {
      // Fall back to conversation metadata if message read isn't available on this grant.
    }
  }
  return out;
}

export async function resolveCatalogBundleFromEnbox(
  enbox: Enbox,
  protocol: string,
  allowDataCatalog: boolean,
): Promise<ProtocolBundle | undefined> {
  const fromCatalog = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol) ?? legacyReadBundle(protocol);
  if (fromCatalog) return fromCatalog;
  if (!allowDataCatalog) return undefined;

  try {
    const page = await enbox.using(DataProtocol).records.query('catalog', {
      from: enbox.connectedDid,
      pagination: { limit: 50 },
    });
    let inspected = 0;
    for await (const rec of iterateRecordPage(page)) {
      if (++inspected > 1000) return undefined;
      const meta = (await rec.value()) as BrowserMetadata;
      // Current browser catalog stores one bundle per hashed key. Read the
      // earlier imports-array representation too during migration.
      const candidates = Array.isArray(meta?.value) ? meta.value : [meta?.value];
      const found = candidates.find(b => isRecord(b) && b.definition?.module === protocol && isRecord(b.schemas));
      if (found) return found as ProtocolBundle;
    }
  } catch {
    // Ignore if catalog imports not present
  }
  return undefined;
}

function matchesModulePath(recordPath: string, requestedPath: string): boolean {
  const cleanReq = requestedPath.trim();
  if (!cleanReq || cleanReq === '*') return true;
  if (recordPath === cleanReq) return true;
  const singularReq = cleanReq.replace(/s$/i, '');
  if (recordPath === singularReq || `${recordPath}s` === cleanReq) return true;
  return false;
}

/** With `verify: false` only what is known here is checked (a grant exists and is in date); the DWN is not asked about revocation. */
export async function hasCurrentModuleGrants(enbox: Enbox, module: string, modulePath: string | undefined, methods: readonly DwnInterface[], verify = true): Promise<boolean> {
  const delegateDid = enbox.delegateDid;
  if (!delegateDid) return false;
  const { permissions } = enbox.agent;
  try {
    const entries = await Promise.all(methods.map(messageType => permissions.getPermissionForRequest({
      connectedDid: enbox.connectedDid, delegateDid, delegate: true, module, modulePath, messageType,
    })));
    const grants = new Map(entries.map(({ grant }) => [grant.id, grant]));
    const now = Date.now();
    if ([...grants.values()].some(grant => !(Date.parse(grant.dateGranted) <= now && now < Date.parse(grant.dateExpires)))) return false;
    if (!verify) return true;
    const revoked = await Promise.all([...grants.keys()].map(grantRecordId =>
      permissions.isGrantRevoked({ author: delegateDid, target: enbox.connectedDid, grantRecordId, remote: true })));
    return !revoked.includes(true);
  } catch (error) {
    if (error instanceof Error && error.name === 'PermissionGrantNotFoundError') return false;
    throw error;
  }
}

export async function queryModuleRecordsFromEnbox(
  enbox: Enbox,
  protocol: string,
  path: string,
  allowDataCatalog: boolean,
  maxRecords = 500,
  parentContextId?: string,
): Promise<McpModuleRecord[]> {
  const bundle = await resolveCatalogBundleFromEnbox(enbox, protocol, allowDataCatalog);
  if (!bundle) return [];
  const allPaths = protocolPaths(bundle);
  const pathDesc =
    allPaths.find(p => p.path === path) ??
    allPaths.find(p => matchesModulePath(p.path, path));
  if (!pathDesc) return [];
  const canonicalPath = pathDesc.path;

  if (pathDesc.parentPath && !parentContextId) throw new MemoryMcpError('Choose the parent record for this collection.', 400, 'INVALID_PARENT_CONTEXT');
  if (enbox.delegateDid && !await hasCurrentModuleGrants(enbox, protocol, canonicalPath, [DwnInterface.RecordsQuery, DwnInterface.RecordsRead])) {
    throw new MemoryMcpError('Renew module access in your wallet.', 403, 'REVOKED');
  }
  const pageSize = Math.min(100, Math.max(1, maxRecords));
  const items: McpModuleRecord[] = [];
  let cursor: any = undefined;
  let pages = 0;
  do {
    const page = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: {
        module: protocol,
        modulePath: canonicalPath,
        ...(parentContextId ? { contextId: parentContextId } : {}),
        ...(pathDesc.schemaUri ? { schema: pathDesc.schemaUri } : {}),
      },
      pagination: { limit: pageSize, ...(cursor ? { cursor } : {}) },
    });
    if (page.status.code >= 300) {
      if (page.status.code === 401 || page.status.code === 403) {
        throw Object.assign(new Error(page.status.detail || 'Unauthorized'), {
          status: { code: page.status.code },
        });
      }
      throw new MemoryMcpError('The DWN could not confirm this read.', 503, 'DWN_UNAVAILABLE');
    }
    for (const rec of page.records) {
      const raw =
        rec.dataFormat === 'text/plain'
          ? { text: await rec.data.text() }
          : await rec.data.json();
      items.push({
        id: rec.id,
        protocol,
        path: canonicalPath,
        ...(rec.contextId ? { contextId: rec.contextId } : {}),
        ...(rec.parentId && rec.contextId ? { parentContextId: rec.contextId.split('/').slice(0,-1).join('/') } : {}),
        data: unwrapCatalogRecordData(bundle, canonicalPath, raw),
        updatedAt: rec.timestamp || rec.dateCreated,
      });
      if (items.length >= maxRecords) break;
    }
    cursor = page.cursor;
    pages++;
  } while (cursor && items.length < maxRecords && pages < 20);
  return items;
}

export interface DelegatedConnectorMcpStoreOptions {
  ownerDid: string;
  getConnectorEntry: () => ConnectorRegistrationEntry | undefined;
  sealer: WorkloadKeySealer;
  staging: PersistentMcpStagingStore;
  sessionPool: DelegatedDwnSessionPool;
  enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  /**
   * Reads the owner's DWN through Briand's own background session on the worker.
   * Used for tools connected without a wallet delegate of their own (quick connect);
   * the MCP server still applies the connector's memory and session scopes.
   */
  readOwnerRecords?: (module: string, path: string) => Promise<BackgroundDataRecord[]>;
}

/**
 * The MCP data source for one connected tool. Every read goes to the owner's DWN:
 * through the tool's own sealed wallet delegate when it has one (OAuth), otherwise
 * through Briand's background session. The Gateway keeps no copy of the data;
 * proposed memories and prepared records wait in `PersistentMcpStagingStore`
 * until the owner reviews them.
 */
export class DelegatedConnectorMcpStore implements MemoryMcpDataStore {
  constructor(private readonly options: DelegatedConnectorMcpStoreOptions) {}

  private async resolveLiveDelegate(): Promise<
    | {
        mode: 'enclave';
        entry: ConnectorRegistrationEntry;
        unsealed: SealedDelegatePayload;
      }
    | {
        mode: 'local-pool';
        entry: ConnectorRegistrationEntry;
        unsealed: SealedDelegatePayload;
      }
    | undefined
  > {
    const entry = this.options.getConnectorEntry();
    if (!entry || entry.revokedAt) return undefined;
    const unsealed = await this.options.sealer.unsealDelegate(
      this.options.ownerDid,
      entry.entryId,
      entry.grantGeneration,
    );
    if (!unsealed) return undefined;
    if (unsealed.enclaveDelegatedEnvelope && this.options.enclaveReadExecutor) {
      return { mode: 'enclave', entry, unsealed };
    }
    const delegateDid =
      unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
    const grants = unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants;
    if (!delegateDid || !grants || grants.length === 0) {
      return undefined;
    }
    return { mode: 'local-pool', entry, unsealed };
  }

  /** Reads through Briand's background session, explaining the one fix the owner can make. */
  private async ownerRecords(module: string, path: string): Promise<BackgroundDataRecord[]> {
    if (!this.options.readOwnerRecords) return [];
    try {
      return await this.options.readOwnerRecords(module, path);
    } catch (error) {
      if (['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes((error as { code?: string }).code ?? '')) {
        throw new MemoryMcpError('Open Briand and allow background access so connected tools can read your data.', 403, 'NO_DELEGATED_SESSION');
      }
      throw error;
    }
  }

  private async withRemoteEnbox<T>(
    live: { entry: ConnectorRegistrationEntry; unsealed: SealedDelegatePayload },
    fn: (enbox: Enbox) => Promise<T>,
  ): Promise<T> {
    const handle = await this.options.sessionPool.acquireHandle(live.entry, live.unsealed);
    this.options.sessionPool.retainHandle(handle);
    try {
      return await fn(handle.enbox);
    } catch (err) {
      const code = (err as { status?: { code?: number } })?.status?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 401 || code === 403 || /unauthorized|forbidden|revoked|grant/i.test(msg)) {
        await this.options.sessionPool.evictForConnector(live.entry.ownerDid, live.entry.entryId);
        throw new MemoryMcpError(
          'Remote DWN rejected delegated read grant (revoked or unauthorized).',
          401,
          'REVOKED',
        );
      }
      throw err;
    } finally {
      this.options.sessionPool.releaseHandle(handle);
    }
  }

  async listMemories(): Promise<MemoryRecord[]> {
    const live = await this.resolveLiveDelegate();
    const stored = !live
      ? (await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'memory')).map(record => normalizeMemoryRecord({ ...record.data, id: record.id } as unknown as MemoryRecord))
      : live.mode === 'enclave'
        ? (await this.options.enclaveReadExecutor!.executeDelegatedRead({
            ownerDid: this.options.ownerDid,
            entry: live.entry,
            unsealed: live.unsealed,
            request: { operation: 'listMemories' },
          })).memories ?? []
        : await this.withRemoteEnbox(live, enbox => queryMemoriesFromEnbox(enbox));
    // Memories this owner's tools proposed are visible to them while awaiting review.
    const byId = new Map(stored.map(memory => [memory.id, memory]));
    for (const proposal of this.options.staging.listProposalsForOwner(this.options.ownerDid)) {
      if (!byId.has(proposal.memory.id)) byId.set(proposal.memory.id, structuredClone(proposal.memory));
    }
    return [...byId.values()];
  }

  async listPurgedDigests(): Promise<ReadonlySet<string>> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      const tombstones = await this.ownerRecords(DATA_PROTOCOL_URI, 'purge');
      return new Set(tombstones.flatMap(record => [record.data.targetDigest, ...(Array.isArray(record.data.cascadedDigests) ? record.data.cascadedDigests : [])])
        .filter((digest): digest is string => typeof digest === 'string' && digest.length > 0));
    }
    const scopes = new Set([...(live.unsealed.scopeProtocols ?? []), ...live.entry.allowedProtocols]);
    if (!scopes.has(DATA_PROTOCOL_URI)) return new Set();
    const digests = live.mode === 'enclave'
      ? (await this.options.enclaveReadExecutor!.executeDelegatedRead({
          ownerDid: this.options.ownerDid,
          entry: live.entry,
          unsealed: live.unsealed,
          request: { operation: 'listPurgedDigests' },
        })).purgedDigests ?? []
      : await this.withRemoteEnbox(live, enbox => queryPurgedDigestsFromEnbox(enbox));
    return new Set(digests);
  }

  async listSessions(): Promise<McpSessionRecord[]> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      const [conversations, messages] = await Promise.all([
        this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'conversation'),
        this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'message').catch(() => [] as BackgroundDataRecord[]),
      ]);
      const byConv = new Map<string, McpSessionMessage[]>();
      for (const msg of messages.slice(-400)) {
        const convId = typeof msg.data.conversationId === 'string' ? msg.data.conversationId : '';
        const role = msg.data.role === 'assistant' ? 'assistant' : msg.data.role === 'user' ? 'user' : undefined;
        const content = typeof msg.data.content === 'string' ? msg.data.content.trim().slice(0, 600) : '';
        if (!convId || !role || !content) continue;
        const list = byConv.get(convId) ?? [];
        list.push({ role, content, ...(typeof msg.data.createdAt === 'string' ? { createdAt: msg.data.createdAt } : {}) });
        if (list.length > 12) list.shift();
        byConv.set(convId, list);
      }
      return conversations.map(record => {
        const msgs = byConv.get(record.id);
        const existingSummary = String(record.data.summary || '').trim();
        const summary = existingSummary || (msgs?.length
          ? msgs.slice(-3).map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 140)}`).join(' | ').slice(0, 300)
          : '');
        return {
          id: record.id,
          title: String(record.data.title || 'Conversation'),
          summary,
          ...(msgs?.length ? { messages: msgs } : {}),
          updatedAt: String(record.data.updatedAt || record.updatedAt),
        };
      });
    }
    return live.mode === 'enclave'
      ? (await this.options.enclaveReadExecutor!.executeDelegatedRead({
          ownerDid: this.options.ownerDid,
          entry: live.entry,
          unsealed: live.unsealed,
          request: { operation: 'listSessions' },
        })).sessions ?? []
      : await this.withRemoteEnbox(live, enbox => querySessionsFromEnbox(enbox));
  }

  /** The background `conversation.sync` job writes the session to the owner's DWN; the Gateway keeps no copy. */
  async upsertSession(session: McpSessionRecord): Promise<McpSessionRecord> {
    return structuredClone(session);
  }

  async liveModuleScopes(): Promise<string[]> {
    const live = await this.resolveLiveDelegate();
    if (!live) return [];
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    return live.entry.allowedProtocols.filter(uri => scopes.includes(uri));
  }

  async listLiveModuleRecords(protocol: string, path: string, parentContextId?: string): Promise<McpModuleRecord[] | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return undefined;
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    if (!live.entry.allowedProtocols.includes(protocol) || !scopes.includes(protocol)) return undefined;
    if (live.mode === 'enclave') {
      const result = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid, entry: live.entry, unsealed: live.unsealed,
        request: { operation: 'listModuleRecords', protocol, path, ...(parentContextId ? {parentContextId} : {}) },
      });
      return result.moduleRecords ?? [];
    }
    return this.withRemoteEnbox(live, enbox => queryModuleRecordsFromEnbox(enbox, protocol, path, scopes.includes(DATA_PROTOCOL_URI), 500, parentContextId));
  }

  async listModuleRecords(protocol: string, path: string): Promise<McpModuleRecord[]> {
    return await this.listLiveModuleRecords(protocol, path) ?? [];
  }

  async getModuleRecord(
    protocol: string,
    path: string,
    recordId: string,
  ): Promise<McpModuleRecord | undefined> {
    const all = await this.listModuleRecords(protocol, path);
    return all.find(r => r.id === recordId);
  }

  async createMemory(
    record: Omit<MemoryRecord, 'id'> & { id?: string },
    context?: { idempotencyKey?: string; actorSpiffeId?: string; grantGeneration?: number; payloadDigest?: string },
  ): Promise<MemoryRecord> {
    const entry = this.options.getConnectorEntry();
    const entryId = entry?.entryId ?? 'unknown-connector';
    const actorSpiffeId =
      context?.actorSpiffeId ?? record.provenance?.spiffeId ?? entry?.spiffeId ?? 'spiffe://enbox.id/unknown';
    const idempotencyKey = context?.idempotencyKey ?? record.id ?? randomUUID();

    const { proposal } = this.options.staging.stageMemoryProposal({
      ownerDid: this.options.ownerDid,
      entryId,
      actorSpiffeId,
      idempotencyKey,
      grantGeneration: context?.grantGeneration ?? entry?.grantGeneration,
      payloadDigest: context?.payloadDigest,
      record,
    });
    return structuredClone(proposal.memory);
  }

  findStagedMemoryByIdempotency(
    actorSpiffeId: string,
    idempotencyKey: string,
    expected?: { payloadDigest?: string; grantGeneration?: number },
  ): MemoryRecord | undefined {
    return this.options.staging.findProposalByIdempotency(
      this.options.ownerDid,
      actorSpiffeId,
      idempotencyKey,
      expected,
    )?.memory;
  }

  checkIdempotencyBatch(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    return this.options.staging.checkIdempotencyKey({
      ownerDid: this.options.ownerDid,
      ...input,
    });
  }

  async stagePreparedRecord(input: {
    protocol: string;
    path: string;
    data: Record<string, unknown>;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
  }): Promise<{ draftId: string }> {
    const entry = this.options.getConnectorEntry();
    const { draft } = this.options.staging.stagePreparedDraft({
      ownerDid: this.options.ownerDid,
      entryId: entry?.entryId ?? 'unknown-connector',
      actorSpiffeId: input.actorSpiffeId,
      idempotencyKey: input.idempotencyKey,
      grantGeneration: input.grantGeneration ?? entry?.grantGeneration,
      payloadDigest: input.payloadDigest,
      protocol: input.protocol,
      path: input.path,
      data: input.data,
    });
    return { draftId: draft.draftId };
  }
}
