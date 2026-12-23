import { randomBytes } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { computeSearchHandle, normalizeSearchHandleTarget, type SearchRecordHandleTarget } from '../server/types.js';

const SEARCH_HANDLE_TTL_MS = 30 * 86_400_000;
const IDEMPOTENCY_KEY_TTL_MS = 7 * 86_400_000;

interface StagingStatements {
  insertBatchKey: StatementSync;
  updateBatchResult: StatementSync;
  selectBatchKey: StatementSync;
  pruneStaleBatchKeys: StatementSync;
  upsertSearchHandle: StatementSync;
  selectSearchHandle: StatementSync;
  pruneStaleSearchHandles: StatementSync;
}

function initStagingSchema(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS mcp_memory_proposals;
    DROP TABLE IF EXISTS mcp_input_continuations;
    DROP TABLE IF EXISTS mcp_prepared_drafts;
    DROP TABLE IF EXISTS mcp_legacy_url_usage;
    DROP TABLE IF EXISTS mcp_legacy_telemetry_state;
    DROP TABLE IF EXISTS mcp_owner_context;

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
    CREATE INDEX IF NOT EXISTS idx_mcp_idempotency_keys_created ON mcp_idempotency_keys(created_at);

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
}

function prepareStagingStatements(db: DatabaseSync): StagingStatements {
  return {
    insertBatchKey: db.prepare(`
      INSERT INTO mcp_idempotency_keys (
        owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key, payload_digest, result_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, actor_spiffe_id, grant_generation, operation, idempotency_key) DO NOTHING
    `),
    updateBatchResult: db.prepare(`
      UPDATE mcp_idempotency_keys
      SET result_json = ?
      WHERE owner_did = ? AND actor_spiffe_id = ? AND grant_generation = ? AND operation = ? AND idempotency_key = ?
        AND payload_digest = ? AND result_json IS NULL
    `),
    selectBatchKey: db.prepare(`
      SELECT payload_digest, result_json FROM mcp_idempotency_keys
      WHERE owner_did = ? AND actor_spiffe_id = ? AND grant_generation = ? AND operation = ? AND idempotency_key = ?
    `),
    pruneStaleBatchKeys: db.prepare(`DELETE FROM mcp_idempotency_keys WHERE created_at <= ?`),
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
    pruneStaleSearchHandles: db.prepare(`DELETE FROM mcp_search_handles WHERE updated_at <= ?`),
  };
}

/**
 * Durable SQLite store for MCP idempotency keys and long search handles.
 * Survives Gateway restarts and triggers encrypted R2 state sync on handle updates.
 */
export class PersistentMcpStagingStore {
  private readonly stmts: StagingStatements;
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
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const staleCutoffIso = new Date(nowMs - SEARCH_HANDLE_TTL_MS).toISOString();
    this.runTx(() => {
      this.stmts.pruneStaleSearchHandles.run(staleCutoffIso);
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

  /** Atomically validates, reserves, or records a canonical payload digest for an idempotent operation (e.g. batch memory_propose). */
  checkIdempotencyKey(input: {
    ownerDid: string;
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    reserve?: boolean;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    return this.runTx(() => {
      const nowMs = this.now();
      this.stmts.pruneStaleBatchKeys.run(new Date(nowMs - IDEMPOTENCY_KEY_TTL_MS).toISOString());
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
        if (existing.result_json) {
          return {
            conflict: false,
            existingResult: JSON.parse(existing.result_json) as Record<string, unknown>,
          };
        }
        if (input.result !== undefined) {
          this.stmts.updateBatchResult.run(
            JSON.stringify(input.result),
            input.ownerDid,
            input.actorSpiffeId,
            input.grantGeneration,
            input.operation,
            input.idempotencyKey,
            input.payloadDigest,
          );
        }
        return { conflict: false };
      }
      if (input.result !== undefined || input.reserve) {
        this.stmts.insertBatchKey.run(
          input.ownerDid,
          input.actorSpiffeId,
          input.grantGeneration,
          input.operation,
          input.idempotencyKey,
          input.payloadDigest,
          input.result !== undefined ? JSON.stringify(input.result) : null,
          new Date(nowMs).toISOString(),
        );
      }
      return { conflict: false };
    });
  }
}
