import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import { canonicalJson } from '@briand/shared/record-schema';
import { OwnerChangeListeners } from '../../change-feed.js';
import {
  MemoryMcpError,
  computeSearchHandle,
  normalizeSearchHandleTarget,
  type SearchRecordHandleTarget,
} from '../server/types.js';
import {
  LegacyTelemetryStore,
  type LegacyMcpTelemetryReport,
  type LegacyMcpTrafficClass,
  type LegacyMcpUrlRouteKind,
  type LegacyMcpUrlUsageRow,
} from './legacy-telemetry.js';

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

interface StagingStatements {
  upsertProposal: StatementSync;
  selectProposalByKey: StatementSync;
  selectProposalById: StatementSync;
  listProposals: StatementSync;
  updateProposalVerdict: StatementSync;
  upsertDraft: StatementSync;
  selectDraftByKey: StatementSync;
  selectDraftById: StatementSync;
  listDrafts: StatementSync;
  updateDraftVerdict: StatementSync;
  insertBatchKey: StatementSync;
  selectBatchKey: StatementSync;
  upsertContinuation: StatementSync;
  selectContinuation: StatementSync;
  settleContinuation: StatementSync;
  upsertSearchHandle: StatementSync;
  selectSearchHandle: StatementSync;
}

function initStagingSchema(db: DatabaseSync): void {
  db.exec(`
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

    CREATE TABLE IF NOT EXISTS mcp_search_handles (
      handle TEXT NOT NULL,
      owner_did TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      target_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(owner_did, entry_id, handle)
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_search_handles_updated ON mcp_search_handles(updated_at);
  `);

  for (const table of ['mcp_memory_proposals', 'mcp_prepared_drafts'] as const) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'payload_digest')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN payload_digest TEXT`);
    }
    if (!cols.some(c => c.name === 'grant_generation')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN grant_generation INTEGER NOT NULL DEFAULT 0`);
    }
  }
}

function prepareStagingStatements(db: DatabaseSync): StagingStatements {
  return {
    upsertProposal: db.prepare(`
      INSERT INTO mcp_memory_proposals (
        proposal_id, owner_did, entry_id, actor_spiffe_id, idempotency_key,
        grant_generation, payload_digest,
        status, committed_record_id, verdict_at, memory_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, idempotency_key) DO NOTHING
    `),
    selectProposalByKey: db.prepare(`
      SELECT * FROM mcp_memory_proposals
      WHERE owner_did = ? AND actor_spiffe_id = ? AND idempotency_key = ?
    `),
    selectProposalById: db.prepare(`
      SELECT * FROM mcp_memory_proposals WHERE owner_did = ? AND proposal_id = ?
    `),
    listProposals: db.prepare(`
      SELECT * FROM mcp_memory_proposals WHERE owner_did = ? ORDER BY created_at DESC
    `),
    updateProposalVerdict: db.prepare(`
      UPDATE mcp_memory_proposals
      SET status = ?, committed_record_id = ?, verdict_at = ?, memory_json = ?, updated_at = ?
      WHERE owner_did = ? AND proposal_id = ?
    `),
    upsertDraft: db.prepare(`
      INSERT INTO mcp_prepared_drafts (
        draft_id, owner_did, entry_id, actor_spiffe_id, idempotency_key,
        grant_generation, payload_digest,
        protocol, path, data_json, status, committed_record_id, verdict_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, idempotency_key) DO NOTHING
    `),
    selectDraftByKey: db.prepare(`
      SELECT * FROM mcp_prepared_drafts
      WHERE owner_did = ? AND actor_spiffe_id = ? AND idempotency_key = ?
    `),
    selectDraftById: db.prepare(`
      SELECT * FROM mcp_prepared_drafts WHERE owner_did = ? AND draft_id = ?
    `),
    listDrafts: db.prepare(`
      SELECT * FROM mcp_prepared_drafts WHERE owner_did = ? ORDER BY created_at DESC
    `),
    updateDraftVerdict: db.prepare(`
      UPDATE mcp_prepared_drafts
      SET status = ?, committed_record_id = ?, verdict_at = ?, updated_at = ?
      WHERE owner_did = ? AND draft_id = ?
    `),
    insertBatchKey: db.prepare(`
      INSERT INTO mcp_idempotency_keys (
        owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key, payload_digest, result_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key) DO NOTHING
    `),
    selectBatchKey: db.prepare(`
      SELECT payload_digest, result_json FROM mcp_idempotency_keys
      WHERE owner_did = ? AND actor_spiffe_id = ? AND grant_generation = ? AND operation = ? AND idempotency_key = ?
    `),
    upsertContinuation: db.prepare(`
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
    `),
    selectContinuation: db.prepare(`
      SELECT * FROM mcp_input_continuations WHERE continuation_key = ?
    `),
    settleContinuation: db.prepare(`
      UPDATE mcp_input_continuations
      SET status = ?, outcome_json = ?, updated_at = ?
      WHERE continuation_key = ?
    `),
    upsertSearchHandle: db.prepare(`
      INSERT INTO mcp_search_handles (handle, owner_did, entry_id, target_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, entry_id, handle) DO UPDATE SET
        target_json = excluded.target_json,
        updated_at = excluded.updated_at
    `),
    selectSearchHandle: db.prepare(`
      SELECT target_json FROM mcp_search_handles
      WHERE owner_did = ? AND entry_id = ? AND handle = ?
    `),
  };
}

function assertStagedIdempotencyMatch(
  row: Record<string, unknown>,
  expectedDigest: string,
  expectedGeneration: number | undefined,
  conflictMessage: string,
): void {
  const storedDigest = typeof row.payload_digest === 'string' ? row.payload_digest : '';
  const storedGen = Number(row.grant_generation ?? 0);
  const genMismatch =
    expectedGeneration !== undefined && expectedGeneration > 0 && storedGen > 0 && storedGen !== expectedGeneration;
  if (!storedDigest || storedDigest !== expectedDigest || genMismatch) {
    throw new MemoryMcpError(conflictMessage, 409, 'IDEMPOTENCY_CONFLICT');
  }
}

function mapProposalRow(row: Record<string, unknown>): StagedMemoryProposal {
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
    ...(typeof row.verdict_at === 'string' && row.verdict_at ? { verdictAt: row.verdict_at } : {}),
    memory: JSON.parse(String(row.memory_json)) as MemoryRecord,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapDraftRow(row: Record<string, unknown>): StagedPreparedDraft {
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
    ...(typeof row.verdict_at === 'string' && row.verdict_at ? { verdictAt: row.verdict_at } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Durable SQLite store for MCP `memory_propose` / `session_checkpoint` proposals
 * and `record_prepare` drafts. Survives Gateway restarts and tracks owner Confirm/Dismiss verdicts.
 */
export class PersistentMcpStagingStore {
  /** Told which owner's queue changed after a proposal or draft is staged or decided. */
  readonly changes = new OwnerChangeListeners();
  private readonly stmts: StagingStatements;
  private readonly telemetry: LegacyTelemetryStore;
  private readonly handleSecret: Buffer;
  private readonly onStateDirty?: () => void;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
    options: { onStateDirty?: () => void; handleSecret?: string | Uint8Array } = {},
  ) {
    this.onStateDirty = options.onStateDirty;
    this.handleSecret = options.handleSecret ? Buffer.from(options.handleSecret) : randomBytes(32);
    initStagingSchema(this.db);
    this.stmts = prepareStagingStatements(this.db);
    this.telemetry = new LegacyTelemetryStore(this.db, fn => this.runTx(fn), this.now, this.onStateDirty);
  }

  private runTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    const normalized = normalizeSearchHandleTarget(input.target);
    if (!normalized) throw new Error('Invalid search handle target.');
    const handle = computeSearchHandle(this.handleSecret, input.ownerDid, input.connectorEntryId, normalized);
    const nowIso = new Date(this.now()).toISOString();
    this.runTx(() => {
      this.stmts.upsertSearchHandle.run(
        handle,
        input.ownerDid,
        input.connectorEntryId,
        JSON.stringify(normalized),
        nowIso,
        nowIso,
      );
    });
    // A search that only creates/updates a handle must schedule encrypted R2 state sync.
    this.onStateDirty?.();
    return handle;
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    const row = this.stmts.selectSearchHandle.get(input.ownerDid, input.connectorEntryId, input.handle.trim()) as
      | { target_json?: string }
      | undefined;
    if (!row?.target_json) return undefined;
    try {
      return normalizeSearchHandleTarget(JSON.parse(row.target_json));
    } catch {
      return undefined;
    }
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
      this.stmts.upsertContinuation.run(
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

  getInputContinuation(continuationKey: string):
    | {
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
      }
    | undefined {
    const row = this.stmts.selectContinuation.get(continuationKey) as Record<string, unknown> | undefined;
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
      this.stmts.settleContinuation.run(status, JSON.stringify(outcome), nowIso, continuationKey);
    });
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
      const existing = this.stmts.selectBatchKey.get(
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
          ...(existing.result_json
            ? { existingResult: JSON.parse(existing.result_json) as Record<string, unknown> }
            : {}),
        };
      }
      if (input.result !== undefined) {
        this.stmts.insertBatchKey.run(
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

  stageMemoryProposal(input: {
    ownerDid: string;
    entryId: string;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
    record: Omit<MemoryRecord, 'id'> & { id?: string };
  }): { proposal: StagedMemoryProposal; deduplicated: boolean } {
    const conflictMsg = 'This idempotencyKey was already used for a different memory proposal.';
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
      const existingRow = this.stmts.selectProposalByKey.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown> | undefined;
      if (existingRow) {
        assertStagedIdempotencyMatch(existingRow, digest, generation, conflictMsg);
        return { proposal: mapProposalRow(existingRow), deduplicated: true };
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

      const res = this.stmts.upsertProposal.run(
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
      const savedRow = this.stmts.selectProposalByKey.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown>;
      if (res.changes === 0) {
        assertStagedIdempotencyMatch(savedRow, digest, undefined, conflictMsg);
      }
      return {
        proposal: mapProposalRow(savedRow),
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
    const row = this.stmts.selectProposalByKey.get(ownerDid, actorSpiffeId, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    if (expected?.payloadDigest !== undefined) {
      assertStagedIdempotencyMatch(
        row,
        expected.payloadDigest,
        expected.grantGeneration,
        'This idempotencyKey was already used for a different memory proposal.',
      );
    }
    return mapProposalRow(row);
  }

  listProposalsForOwner(ownerDid: string, options: { status?: StagedVerdictStatus } = {}): StagedMemoryProposal[] {
    const rows = this.stmts.listProposals.all(ownerDid) as Array<Record<string, unknown>>;
    const mapped = rows.map(mapProposalRow);
    return options.status ? mapped.filter(p => p.status === options.status) : mapped;
  }

  applyProposalVerdict(input: {
    ownerDid: string;
    proposalId: string;
    verdict: 'confirmed' | 'dismissed';
    committedRecordId?: string;
  }): StagedMemoryProposal | undefined {
    const row = this.stmts.selectProposalById.get(input.ownerDid, input.proposalId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const current = mapProposalRow(row);
    const nowIso = new Date(this.now()).toISOString();
    const updatedMemory: MemoryRecord = {
      ...current.memory,
      status: input.verdict === 'confirmed' ? 'confirmed' : 'hidden',
      updatedAt: nowIso,
    };
    this.stmts.updateProposalVerdict.run(
      input.verdict,
      input.committedRecordId ?? current.committedRecordId ?? null,
      nowIso,
      JSON.stringify(updatedMemory),
      nowIso,
      input.ownerDid,
      input.proposalId,
    );
    this.changes.emit(input.ownerDid);
    const nextRow = this.stmts.selectProposalById.get(input.ownerDid, input.proposalId) as Record<string, unknown>;
    return mapProposalRow(nextRow);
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
    const conflictMsg = 'This idempotencyKey was already used for a different record draft.';
    const digest =
      input.payloadDigest ??
      createHash('sha256')
        .update(canonicalJson({ protocol: input.protocol, path: input.path, data: input.data }))
        .digest('hex');
    const generation = input.grantGeneration ?? 0;

    const outcome = this.runTx(() => {
      const existingRow = this.stmts.selectDraftByKey.get(input.ownerDid, input.actorSpiffeId, input.idempotencyKey) as
        | Record<string, unknown>
        | undefined;
      if (existingRow) {
        assertStagedIdempotencyMatch(existingRow, digest, generation, conflictMsg);
        return { draft: mapDraftRow(existingRow), deduplicated: true };
      }

      const draftId = `draft-${randomUUID()}`;
      const nowIso = new Date(this.now()).toISOString();
      const res = this.stmts.upsertDraft.run(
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
      const savedRow = this.stmts.selectDraftByKey.get(
        input.ownerDid,
        input.actorSpiffeId,
        input.idempotencyKey,
      ) as Record<string, unknown>;
      if (res.changes === 0) {
        assertStagedIdempotencyMatch(savedRow, digest, undefined, conflictMsg);
      }
      return {
        draft: mapDraftRow(savedRow),
        deduplicated: res.changes === 0,
      };
    });
    if (!outcome.deduplicated) this.changes.emit(input.ownerDid);
    return outcome;
  }

  listDraftsForOwner(ownerDid: string, options: { status?: StagedVerdictStatus } = {}): StagedPreparedDraft[] {
    const rows = this.stmts.listDrafts.all(ownerDid) as Array<Record<string, unknown>>;
    const mapped = rows.map(mapDraftRow);
    return options.status ? mapped.filter(d => d.status === options.status) : mapped;
  }

  applyDraftVerdict(input: {
    ownerDid: string;
    draftId: string;
    verdict: 'confirmed' | 'dismissed';
    committedRecordId?: string;
  }): StagedPreparedDraft | undefined {
    const row = this.stmts.selectDraftById.get(input.ownerDid, input.draftId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const current = mapDraftRow(row);
    const nowIso = new Date(this.now()).toISOString();
    this.stmts.updateDraftVerdict.run(
      input.verdict,
      input.committedRecordId ?? current.committedRecordId ?? null,
      nowIso,
      nowIso,
      input.ownerDid,
      input.draftId,
    );
    this.changes.emit(input.ownerDid);
    const nextRow = this.stmts.selectDraftById.get(input.ownerDid, input.draftId) as Record<string, unknown>;
    return mapDraftRow(nextRow);
  }

  recordTelemetryObservation(nowMs?: number, options: { markReset?: boolean; incompleteReason?: string } = {}): void {
    this.telemetry.recordTelemetryObservation(nowMs, options);
  }

  markLegacyTelemetryStateReset(nowMs?: number): void {
    this.telemetry.markLegacyTelemetryStateReset(nowMs);
  }

  recordLegacyUrlUsage(
    entryId: string,
    routeKind: LegacyMcpUrlRouteKind,
    trafficClass: LegacyMcpTrafficClass = 'real',
  ): void {
    this.telemetry.recordLegacyUrlUsage(entryId, routeKind, trafficClass);
  }

  listLegacyUrlUsage(options: { sinceDayUtc?: string; entryId?: string } = {}): LegacyMcpUrlUsageRow[] {
    return this.telemetry.listLegacyUrlUsage(options);
  }

  getLegacyTelemetryReport(
    options: { days?: number; nowMs?: number; maxGapMs?: number; requiredConsecutiveDays?: number } = {},
  ): LegacyMcpTelemetryReport {
    return this.telemetry.getLegacyTelemetryReport(options);
  }
}
