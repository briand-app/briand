import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { Enbox } from '@enbox/api';
import {
  DwnInterface,
  EnboxUserAgent,
  HdIdentityVault,
  InMemorySecretStore,
  ensureDelegateX25519PrivateKey,
} from '@enbox/agent';
import { AuthManager, MemoryStorage, type ConnectHandler, type ModulePermissionRequest } from '@enbox/auth';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { DidDht, DidJwk, UniversalResolver, createDidDhtMethod, type DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import { DateSort } from '@enbox/dwn-sdk-js';
import { ProfileModule } from '@enbox/modules';
import { connectorLineageGeneration, type ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI, DataProtocol, type BrowserMetadata } from '@briand/shared/data-protocol';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { ASSISTANT_PROTOCOL_URI, AssistantProtocol } from '@briand/shared/protocol';
import {
  isPlaceholderDisplayName,
  normalizeSafeHttpUrl,
  type McpConnectedProfile,
  type McpProfileLink,
} from '@briand/shared/profile-identity';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import {
  isRecord,
  canonicalJson,
  orderBySchema,
  protocolPaths,
  type ProtocolBundle,
} from '@briand/shared/record-schema';
import { matchesSearchQuery } from '@briand/shared/search-match';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  parseTemporalBound,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from '../protocols.js';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from '../dwn-endpoints.js';
import { PublicDwnRpcClient } from '../dwn-rpc-client.js';
import type { SealedDelegatePayload, WorkloadKeySealer } from '../wallet-oauth/workload-sealer.js';
import {
  MemoryMcpError,
  computeSearchHandle,
  normalizeSearchHandleTarget,
  toMcpRecordDto,
  type McpModuleRecord,
  type McpModuleRecordPageResult,
  type McpModuleRecordPageState,
  type McpSearchCoverage,
  type McpSessionMessage,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type SearchRecordHandleTarget,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
} from './mcp-server.js';
import { isCrdtDeltaPath } from './record-cursor.js';
import { isPermissionError, projectConversationForSearch, readSessionSnapshotsFromEnbox } from './session-reader.js';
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

export type LegacyMcpUrlRouteKind = 'mcp' | 'openapi' | 'tool' | 'bundle' | 'presigned_authorize';
export type LegacyMcpTrafficClass = 'real' | 'synthetic';
export type LegacyMcpRouteCategory = 'legacy_connector_url' | 'presigned_authorize';

export const LEGACY_TELEMETRY_HEARTBEAT_MS = 5 * 60_000;
export const LEGACY_TELEMETRY_MAX_GAP_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

export interface LegacyMcpUrlUsageRow {
  dayUtc: string;
  entryId: string;
  routeKind: LegacyMcpUrlRouteKind;
  trafficClass: LegacyMcpTrafficClass;
  count: number;
  updatedAt: string;
}

export interface LegacyMcpTelemetryDayRow {
  dayUtc: string;
  routeCategory: LegacyMcpRouteCategory;
  requests: number | null;
}

export interface LegacyMcpTelemetryReport {
  days: number;
  requiredConsecutiveDays: number;
  qualifyingConsecutiveDays: number;
  retirementRecommended: boolean;
  rows: LegacyMcpTelemetryDayRow[];
}

function mapLegacyRouteCategory(routeKind: string): LegacyMcpRouteCategory {
  return routeKind === 'presigned_authorize' ? 'presigned_authorize' : 'legacy_connector_url';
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
  private readonly incrementLegacyUrlUsageStmt: StatementSync;
  private readonly listLegacyUrlUsageStmt: StatementSync;
  private readonly selectTelemetryDayStmt: StatementSync;
  private readonly insertTelemetryDayStmt: StatementSync;
  private readonly updateTelemetryDayStmt: StatementSync;
  private readonly updateTelemetryDayMaxGapStmt: StatementSync;
  private readonly selectTelemetryDaysInRangeStmt: StatementSync;
  private readonly selectLegacyUsageRealSumsStmt: StatementSync;
  private readonly upsertSearchHandleStmt: StatementSync;
  private readonly selectSearchHandleStmt: StatementSync;
  private readonly handleSecret: Buffer;
  private readonly onStateDirty?: () => void;

  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
    options: { onStateDirty?: () => void; handleSecret?: string | Uint8Array } = {},
  ) {
    this.onStateDirty = options.onStateDirty;
    this.handleSecret = options.handleSecret ? Buffer.from(options.handleSecret) : randomBytes(32);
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

      -- Aggregate daily counters for legacy credential-bearing MCP URLs.
      -- Never stores any bearer token or URL path.
      CREATE TABLE IF NOT EXISTS mcp_legacy_url_usage (
        day_utc TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        route_kind TEXT NOT NULL,
        traffic_class TEXT NOT NULL DEFAULT 'real' CHECK (traffic_class IN ('real', 'synthetic')),
        hit_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(day_utc, entry_id, route_kind, traffic_class)
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_legacy_url_usage_day ON mcp_legacy_url_usage(day_utc DESC);

      CREATE TABLE IF NOT EXISTS mcp_legacy_telemetry_days (
        day_utc TEXT PRIMARY KEY,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        max_gap_ms INTEGER NOT NULL DEFAULT 0,
        observation_count INTEGER NOT NULL DEFAULT 1,
        incomplete_reason TEXT
      );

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
    const legacyUsageCols = this.db.prepare('PRAGMA table_info(mcp_legacy_url_usage)').all() as Array<{ name: string }>;
    if (!legacyUsageCols.some(c => c.name === 'traffic_class')) {
      this.runTx(() => {
        this.db.exec(`
          CREATE TABLE mcp_legacy_url_usage_v2 (
            day_utc TEXT NOT NULL,
            entry_id TEXT NOT NULL,
            route_kind TEXT NOT NULL,
            traffic_class TEXT NOT NULL DEFAULT 'real' CHECK (traffic_class IN ('real', 'synthetic')),
            hit_count INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            PRIMARY KEY(day_utc, entry_id, route_kind, traffic_class)
          );
          INSERT INTO mcp_legacy_url_usage_v2 (day_utc, entry_id, route_kind, traffic_class, hit_count, updated_at)
          SELECT day_utc, entry_id, route_kind, 'real', hit_count, updated_at
          FROM mcp_legacy_url_usage;
          DROP TABLE mcp_legacy_url_usage;
          ALTER TABLE mcp_legacy_url_usage_v2 RENAME TO mcp_legacy_url_usage;
          CREATE INDEX IF NOT EXISTS idx_mcp_legacy_url_usage_day ON mcp_legacy_url_usage(day_utc DESC);
        `);
      });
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
    this.incrementLegacyUrlUsageStmt = this.db.prepare(`
      INSERT INTO mcp_legacy_url_usage (day_utc, entry_id, route_kind, traffic_class, hit_count, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(day_utc, entry_id, route_kind, traffic_class) DO UPDATE SET
        hit_count = mcp_legacy_url_usage.hit_count + 1,
        updated_at = excluded.updated_at
    `);
    this.listLegacyUrlUsageStmt = this.db.prepare(`
      SELECT day_utc, entry_id, route_kind, traffic_class, hit_count, updated_at
      FROM mcp_legacy_url_usage
      WHERE (? IS NULL OR day_utc >= ?)
        AND (? IS NULL OR entry_id = ?)
      ORDER BY day_utc DESC, hit_count DESC, entry_id ASC
    `);
    this.selectTelemetryDayStmt = this.db.prepare(`
      SELECT day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      FROM mcp_legacy_telemetry_days
      WHERE day_utc = ?
    `);
    this.insertTelemetryDayStmt = this.db.prepare(`
      INSERT INTO mcp_legacy_telemetry_days (
        day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      ) VALUES (?, ?, ?, ?, 1, ?)
    `);
    this.updateTelemetryDayStmt = this.db.prepare(`
      UPDATE mcp_legacy_telemetry_days
      SET first_seen_at = ?, last_seen_at = ?, max_gap_ms = ?, observation_count = ?, incomplete_reason = ?
      WHERE day_utc = ?
    `);
    this.updateTelemetryDayMaxGapStmt = this.db.prepare(`
      UPDATE mcp_legacy_telemetry_days
      SET max_gap_ms = ?
      WHERE day_utc = ?
    `);
    this.selectTelemetryDaysInRangeStmt = this.db.prepare(`
      SELECT day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      FROM mcp_legacy_telemetry_days
      WHERE day_utc >= ? AND day_utc <= ?
    `);
    this.selectLegacyUsageRealSumsStmt = this.db.prepare(`
      SELECT day_utc, route_kind, SUM(hit_count) AS total_hits
      FROM mcp_legacy_url_usage
      WHERE traffic_class = 'real' AND day_utc >= ? AND day_utc <= ?
      GROUP BY day_utc, route_kind
    `);
    this.upsertSearchHandleStmt = this.db.prepare(`
      INSERT INTO mcp_search_handles (handle, owner_did, entry_id, target_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_did, entry_id, handle) DO UPDATE SET
        target_json = excluded.target_json,
        updated_at = excluded.updated_at
    `);
    this.selectSearchHandleStmt = this.db.prepare(`
      SELECT target_json FROM mcp_search_handles
      WHERE owner_did = ? AND entry_id = ? AND handle = ?
    `);
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    const normalized = normalizeSearchHandleTarget(input.target);
    if (!normalized) throw new Error('Invalid search handle target.');
    const handle = computeSearchHandle(this.handleSecret, input.ownerDid, input.connectorEntryId, normalized);
    const nowIso = new Date(this.now()).toISOString();
    this.runTx(() => {
      this.upsertSearchHandleStmt.run(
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
    const row = this.selectSearchHandleStmt.get(input.ownerDid, input.connectorEntryId, input.handle.trim()) as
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
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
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
          ...(existing.result_json
            ? { existingResult: JSON.parse(existing.result_json) as Record<string, unknown> }
            : {}),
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
      ...(typeof row.verdict_at === 'string' && row.verdict_at ? { verdictAt: row.verdict_at } : {}),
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
      ...(typeof row.verdict_at === 'string' && row.verdict_at ? { verdictAt: row.verdict_at } : {}),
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
      const existingRow = this.selectProposalByKeyStmt.get(input.ownerDid, input.actorSpiffeId, input.idempotencyKey) as
        | Record<string, unknown>
        | undefined;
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

  listProposalsForOwner(ownerDid: string, options: { status?: StagedVerdictStatus } = {}): StagedMemoryProposal[] {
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
    const nextRow = this.selectProposalByIdStmt.get(input.ownerDid, input.proposalId) as Record<string, unknown>;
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
      const existingRow = this.selectDraftByKeyStmt.get(input.ownerDid, input.actorSpiffeId, input.idempotencyKey) as
        | Record<string, unknown>
        | undefined;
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

  listDraftsForOwner(ownerDid: string, options: { status?: StagedVerdictStatus } = {}): StagedPreparedDraft[] {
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
    const row = this.selectDraftByIdStmt.get(input.ownerDid, input.draftId) as Record<string, unknown> | undefined;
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
    const nextRow = this.selectDraftByIdStmt.get(input.ownerDid, input.draftId) as Record<string, unknown>;
    return this.mapDraftRow(nextRow);
  }

  private recordObservationInTx(ts: number, options: { markReset?: boolean; incompleteReason?: string } = {}): void {
    const dayUtc = new Date(ts).toISOString().slice(0, 10);
    const dayStartMs = Date.parse(`${dayUtc}T00:00:00.000Z`);
    const reason = options.incompleteReason ?? (options.markReset ? 'state_reset' : null);
    const existing = this.selectTelemetryDayStmt.get(dayUtc) as Record<string, unknown> | undefined;
    if (!existing) {
      let initMaxGap = 0;
      const prevDayUtc = new Date(dayStartMs - DAY_MS).toISOString().slice(0, 10);
      const prevRow = this.selectTelemetryDayStmt.get(prevDayUtc) as Record<string, unknown> | undefined;
      if (prevRow) {
        const prevLast = Number(prevRow.last_seen_at);
        if (Number.isFinite(prevLast) && ts > prevLast) {
          const crossGap = ts - prevLast;
          if (crossGap > LEGACY_TELEMETRY_MAX_GAP_MS) {
            this.updateTelemetryDayMaxGapStmt.run(Math.max(Number(prevRow.max_gap_ms) || 0, crossGap), prevDayUtc);
            initMaxGap = crossGap;
          }
        }
      }
      this.insertTelemetryDayStmt.run(dayUtc, ts, ts, initMaxGap, reason);
      return;
    }
    const prevFirst = Number(existing.first_seen_at);
    const prevLast = Number(existing.last_seen_at);
    const prevMaxGap = Number(existing.max_gap_ms) || 0;
    const prevCount = Number(existing.observation_count) || 0;
    const prevReason = typeof existing.incomplete_reason === 'string' ? existing.incomplete_reason : null;
    const gap = ts > prevLast ? ts - prevLast : 0;
    this.updateTelemetryDayStmt.run(
      Math.min(prevFirst, ts),
      Math.max(prevLast, ts),
      Math.max(prevMaxGap, gap),
      prevCount + 1,
      prevReason ?? reason,
      dayUtc,
    );
  }

  /**
   * Records a telemetry liveness observation for the given UTC timestamp (startup, heartbeat, or traffic).
   * Marks the state dirty after commit so encrypted R2 snapshots preserve coverage windows.
   */
  recordTelemetryObservation(nowMs?: number, options: { markReset?: boolean; incompleteReason?: string } = {}): void {
    const ts = Math.trunc(nowMs ?? this.now());
    this.runTx(() => {
      this.recordObservationInTx(ts, options);
    });
    this.onStateDirty?.();
  }

  /** Flags the UTC day as incomplete after an unresolved state reset. */
  markLegacyTelemetryStateReset(nowMs?: number): void {
    this.recordTelemetryObservation(nowMs, { markReset: true });
  }

  /**
   * Increments the per-day, per-connector counter for legacy credential-bearing MCP URLs
   * without storing or logging any token or URL path, and records telemetry liveness atomically.
   */
  recordLegacyUrlUsage(
    entryId: string,
    routeKind: LegacyMcpUrlRouteKind,
    trafficClass: LegacyMcpTrafficClass = 'real',
  ): void {
    const ts = Math.trunc(this.now());
    const nowIso = new Date(ts).toISOString();
    const dayUtc = nowIso.slice(0, 10);
    const safeEntryId = entryId.trim().slice(0, 160) || 'unauthenticated';
    const safeTrafficClass: LegacyMcpTrafficClass = trafficClass === 'synthetic' ? 'synthetic' : 'real';
    this.runTx(() => {
      this.incrementLegacyUrlUsageStmt.run(dayUtc, safeEntryId, routeKind, safeTrafficClass, nowIso);
      this.recordObservationInTx(ts);
    });
    this.onStateDirty?.();
  }

  /** Returns daily aggregate usage counts for legacy credential-bearing MCP URLs. */
  listLegacyUrlUsage(options: { sinceDayUtc?: string; entryId?: string } = {}): LegacyMcpUrlUsageRow[] {
    const since = options.sinceDayUtc?.trim() || null;
    const entry = options.entryId?.trim() || null;
    const rows = this.listLegacyUrlUsageStmt.all(since, since, entry, entry) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      dayUtc: String(row.day_utc),
      entryId: String(row.entry_id),
      routeKind: String(row.route_kind) as LegacyMcpUrlRouteKind,
      trafficClass: (row.traffic_class === 'synthetic' ? 'synthetic' : 'real') as LegacyMcpTrafficClass,
      count: Number(row.hit_count) || 0,
      updatedAt: String(row.updated_at),
    }));
  }

  /**
   * Computes the operator-safe legacy MCP usage report across completed UTC days.
   * Excludes the current UTC day and never infers coverage from missing usage rows.
   */
  getLegacyTelemetryReport(
    options: { days?: number; nowMs?: number; maxGapMs?: number; requiredConsecutiveDays?: number } = {},
  ): LegacyMcpTelemetryReport {
    const nowMs = Math.trunc(options.nowMs ?? this.now());
    const days = Math.max(1, Math.min(90, Math.trunc(options.days ?? 30)));
    const maxGapMs = Math.max(1, Math.trunc(options.maxGapMs ?? LEGACY_TELEMETRY_MAX_GAP_MS));
    const requiredConsecutiveDays = Math.max(1, Math.trunc(options.requiredConsecutiveDays ?? 30));
    const streakWindow = Math.max(days, requiredConsecutiveDays);
    const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
    const todayStartMs = Date.parse(`${todayUtc}T00:00:00.000Z`);
    const yesterdayUtc = new Date(todayStartMs - DAY_MS).toISOString().slice(0, 10);
    const oldestUtc = new Date(todayStartMs - streakWindow * DAY_MS).toISOString().slice(0, 10);

    const coverageRows = this.selectTelemetryDaysInRangeStmt.all(oldestUtc, yesterdayUtc) as Array<
      Record<string, unknown>
    >;
    const coverageByDay = new Map<string, Record<string, unknown>>();
    for (const row of coverageRows) {
      coverageByDay.set(String(row.day_utc), row);
    }

    const usageRows = this.selectLegacyUsageRealSumsStmt.all(oldestUtc, yesterdayUtc) as Array<Record<string, unknown>>;
    const realCounts = new Map<string, { legacy_connector_url: number; presigned_authorize: number }>();
    for (const row of usageRows) {
      const dayUtc = String(row.day_utc);
      const category = mapLegacyRouteCategory(String(row.route_kind));
      const count = Number(row.total_hits) || 0;
      let bucket = realCounts.get(dayUtc);
      if (!bucket) {
        bucket = { legacy_connector_url: 0, presigned_authorize: 0 };
        realCounts.set(dayUtc, bucket);
      }
      bucket[category] += count;
    }

    const isDayComplete = (dayUtc: string, dayStartMs: number): boolean => {
      const cov = coverageByDay.get(dayUtc);
      if (!cov) return false;
      if (cov.incomplete_reason !== null && cov.incomplete_reason !== undefined) return false;
      const firstSeen = Number(cov.first_seen_at);
      const lastSeen = Number(cov.last_seen_at);
      const maxGap = Number(cov.max_gap_ms);
      const dayEndMs = dayStartMs + DAY_MS;
      if (!Number.isFinite(firstSeen) || !Number.isFinite(lastSeen) || !Number.isFinite(maxGap)) return false;
      if (firstSeen < dayStartMs || lastSeen >= dayEndMs) return false;
      if (firstSeen - dayStartMs > maxGapMs) return false;
      if (dayEndMs - lastSeen > maxGapMs) return false;
      if (maxGap > maxGapMs) return false;
      return true;
    };

    const rows: LegacyMcpTelemetryDayRow[] = [];
    for (let i = 1; i <= days; i += 1) {
      const dayStartMs = todayStartMs - i * DAY_MS;
      const dayUtc = new Date(dayStartMs).toISOString().slice(0, 10);
      const complete = isDayComplete(dayUtc, dayStartMs);
      const counts = realCounts.get(dayUtc) ?? { legacy_connector_url: 0, presigned_authorize: 0 };
      rows.push({
        dayUtc,
        routeCategory: 'legacy_connector_url',
        requests: complete ? counts.legacy_connector_url : null,
      });
      rows.push({
        dayUtc,
        routeCategory: 'presigned_authorize',
        requests: complete ? counts.presigned_authorize : null,
      });
    }

    let qualifyingConsecutiveDays = 0;
    for (let i = 1; i <= streakWindow; i += 1) {
      const dayStartMs = todayStartMs - i * DAY_MS;
      const dayUtc = new Date(dayStartMs).toISOString().slice(0, 10);
      if (!isDayComplete(dayUtc, dayStartMs)) break;
      const counts = realCounts.get(dayUtc);
      if (counts && (counts.legacy_connector_url > 0 || counts.presigned_authorize > 0)) break;
      qualifyingConsecutiveDays += 1;
    }

    return {
      days,
      requiredConsecutiveDays,
      qualifyingConsecutiveDays,
      retirementRecommended: qualifyingConsecutiveDays >= requiredConsecutiveDays,
      rows,
    };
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
    const resolver =
      this.options.didResolver ??
      new UniversalResolver({
        didResolvers: [this.options.didDhtNetwork ? createDidDhtMethod(this.options.didDhtNetwork) : DidDht, DidJwk],
      });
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
            pending
              .then(h => {
                h.evicted = true;
                if (h.inUse === 0) return this.destroyHandle(h);
              })
              .catch(() => {}),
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
        await pending
          .then(h => {
            h.evicted = true;
            if (h.inUse === 0) return this.destroyHandle(h);
          })
          .catch(() => {});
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
    const delegatePortableDid = unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
    const delegateGrants = unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants;
    const sessionRevocations = unsealed.sessionRevocations ?? unsealed.delegatedSession?.sessionRevocations ?? [];
    const rawEndpoints = unsealed.dwnEndpoints ?? unsealed.delegatedSession?.dwnEndpoints;

    if (!delegatePortableDid || !delegateGrants || delegateGrants.length === 0) {
      throw new MemoryMcpError('Connector does not hold an active delegated DWN session.', 401, 'NO_DELEGATED_SESSION');
    }

    const cacheKey = `${entry.ownerDid}\0${entry.entryId}\0${unsealed.grantGeneration}`;
    const existingResolved = this.resolvedHandles.get(cacheKey);
    let staleDestroy: Promise<void> | undefined;
    if (existingResolved) {
      if (existingResolved.expiresAt > this.now()) {
        const status = await existingResolved.auth.getConnectionStatus({ checkRevoked: verify });
        if (!['active', 'expiring-soon'].includes(status.state)) {
          await this.evictForConnector(entry.ownerDid, entry.entryId);
          throw new MemoryMcpError('Delegated wallet session was revoked or expired on the owner DWN.', 401, 'REVOKED');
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
        const permissions = this.options.backgroundWrites ? (['read', 'write'] as const) : (['read'] as const);
        const internalUris = new Set<string>([ASSISTANT_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
        const catalogModules = [...scopeUris]
          .filter(uri => !internalUris.has(uri))
          .flatMap(uri => {
            const known =
              internalWorkspaceBundle(uri) ??
              ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri) ??
              legacyReadBundle(uri);
            return known ? [known] : [];
          })
          .map(b => ({
            module: typedProtocol(b),
            permissions: this.options.backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions,
          }));

        const defaultsByUri = new Map<string, ModulePermissionRequest>();
        for (const req of [
          { module: AssistantProtocol, permissions },
          // Profile is strictly read-only for delegated MCP connections, even if backgroundWrites is enabled.
          ...(scopeUris.has(PROFILE_PROTOCOL_URI) ? [{ module: ProfileModule, permissions: ['read'] as const }] : []),
          ...catalogModules,
          ...(this.options.additionalModules ?? []),
        ]) {
          const def = ('module' in req ? req.module : req) as { definition?: { module: string }; module?: string };
          const uri = String(def.definition?.module ?? def.module ?? '');
          const prev = defaultsByUri.get(uri);
          if (!prev) defaultsByUri.set(uri, { ...req, permissions: [...req.permissions] });
          else
            defaultsByUri.set(uri, { ...prev, permissions: [...new Set([...prev.permissions, ...req.permissions])] });
        }
        const defaults = [...defaultsByUri.values()];
        const modules = unsealed.delegatedSession?.moduleRequests ?? defaults;
        if (
          modules.some(request => {
            const definition = 'module' in request ? request.module : request.definition;
            const uri = 'definition' in definition ? definition.definition.module : definition.module;
            return typeof uri !== 'string' || !scopeUris.has(uri);
          })
        )
          throw new MemoryMcpError('Background definitions exceed the approved module scope.', 403, 'FORBIDDEN_SCOPE');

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
          ? (await ensureDelegateX25519PrivateKey(delegatePortableDid)).portableDid
          : delegatePortableDid;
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
          throw new MemoryMcpError('Delegated wallet session is revoked or expired on the owner DWN.', 401, 'REVOKED');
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
  | { operation: 'querySessionsPage'; conversationId?: string; state?: McpSessionsPageState; maxConversations?: number }
  | { operation: 'listModuleRecords'; protocol: string; path: string; parentContextId?: string }
  | {
      operation: 'queryModuleRecordsPage';
      protocol: string;
      path: string;
      parentContextId?: string;
      query?: string;
      since?: string;
      until?: string;
      sort?: RecordSortOrder;
      limit: number;
      state?: McpModuleRecordPageState;
      maxScanRows?: number;
    }
  | { operation: 'getModuleRecord'; protocol: string; path: string; recordId: string; parentContextId?: string }
  | { operation: 'readProfile' };

export interface MachineDelegatedReadResult {
  memories?: MemoryRecord[];
  memoriesComplete?: boolean;
  purgedDigests?: string[];
  purgedDigestsComplete?: boolean;
  sessions?: McpSessionRecord[];
  sessionsPage?: McpSessionsPageResult;
  moduleRecords?: McpModuleRecord[];
  moduleRecordsPage?: McpModuleRecordPageResult;
  moduleRecord?: McpModuleRecord;
  profile?: McpConnectedProfile;
}

export interface EnclaveDelegatedReadExecutor {
  executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult>;
}

function cleanProfileString(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trimEnd();
}

function projectConnectedProfile(
  ownerDid: string,
  profileData: unknown,
  linkRows: ReadonlyArray<{ data: unknown; contextId?: string }>,
  options: { rootContextId?: string; updatedAt?: string } = {},
): McpConnectedProfile {
  if (!isRecord(profileData)) {
    return { ownerDid, exists: false, isPlaceholderDisplayName: true };
  }
  const displayName = cleanProfileString(profileData.displayName, 120);
  const bio = cleanProfileString(profileData.bio, 1000);
  const tagline = cleanProfileString(profileData.tagline, 240);
  const location = cleanProfileString(profileData.location, 160);
  const pronouns = cleanProfileString(profileData.pronouns, 80);
  const website = normalizeSafeHttpUrl(profileData.website, 500);
  const links: McpProfileLink[] = [];
  for (const row of linkRows) {
    if (options.rootContextId && row.contextId && !row.contextId.startsWith(options.rootContextId)) continue;
    if (!isRecord(row.data)) continue;
    const url = normalizeSafeHttpUrl(row.data.url, 500);
    const title = cleanProfileString(row.data.title, 120);
    if (!url || !title) continue;
    const icon = cleanProfileString(row.data.icon, 64);
    const sortOrder =
      typeof row.data.sortOrder === 'number' && Number.isFinite(row.data.sortOrder) ? row.data.sortOrder : undefined;
    links.push({
      title,
      url,
      ...(icon ? { icon } : {}),
      ...(sortOrder !== undefined ? { sortOrder } : {}),
    });
  }
  links.sort((a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER));
  return {
    ownerDid,
    exists: true,
    ...(displayName ? { displayName } : {}),
    ...(bio ? { bio } : {}),
    ...(tagline ? { tagline } : {}),
    ...(location ? { location } : {}),
    ...(website ? { website } : {}),
    ...(pronouns ? { pronouns } : {}),
    ...(links.length > 0 ? { links } : {}),
    isPlaceholderDisplayName: isPlaceholderDisplayName(displayName),
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  };
}

export async function queryProfileFromEnbox(enbox: Enbox): Promise<McpConnectedProfile> {
  const page = await enbox.dwn.records.query({
    from: enbox.connectedDid,
    filter: {
      module: PROFILE_PROTOCOL_URI,
      modulePath: 'profile',
      schema: 'https://identity.foundation/schemas/profile/profile',
    },
    pagination: { limit: 1 },
  });
  if (page.status.code === 401 || page.status.code === 403) {
    throw Object.assign(new Error(page.status.detail || 'Unauthorized'), {
      status: { code: page.status.code },
    });
  }
  if (page.status.code >= 300) {
    throw new MemoryMcpError('The DWN could not confirm this profile read.', 503, 'DWN_UNAVAILABLE');
  }
  const rec = page.records?.[0];
  if (!rec) {
    return { ownerDid: enbox.connectedDid, exists: false, isPlaceholderDisplayName: true };
  }
  let raw: unknown;
  try {
    raw = await rec.data.json();
  } catch {
    return { ownerDid: enbox.connectedDid, exists: false, isPlaceholderDisplayName: true };
  }
  const linkRows: Array<{ data: unknown; contextId?: string }> = [];
  try {
    const linkPage = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: {
        module: PROFILE_PROTOCOL_URI,
        modulePath: 'profile/link',
        schema: 'https://identity.foundation/schemas/profile/link',
        ...(rec.contextId ? { contextId: rec.contextId } : {}),
      },
      pagination: { limit: 20 },
    });
    if (linkPage.status.code === 200 && Array.isArray(linkPage.records)) {
      for (const lr of linkPage.records) {
        try {
          linkRows.push({
            data: await lr.data.json(),
            ...(lr.contextId ? { contextId: lr.contextId } : {}),
          });
        } catch {
          // Skip malformed link record.
        }
      }
    }
  } catch {
    // External links are optional; return core profile fields even if link lookup fails.
  }
  return projectConnectedProfile(enbox.connectedDid, raw, linkRows, {
    rootContextId: rec.contextId,
    updatedAt: rec.timestamp || rec.dateCreated || undefined,
  });
}

export async function queryMemoriesWithCoverageFromEnbox(
  enbox: Enbox,
): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
  const collected: MemoryRecord[] = [];
  const page = await enbox
    .using(AssistantProtocol)
    .records.query('memory', { from: enbox.connectedDid, pagination: { limit: 100 } });
  let complete = true;
  for await (const record of iterateRecordPage(page)) {
    if (collected.length >= 1000) {
      complete = false;
      break;
    }
    const val = (await record.value()) as Omit<MemoryRecord, 'id'>;
    collected.push(normalizeMemoryRecord({ ...val, id: record.id }));
  }
  return { memories: collected, complete };
}

export async function queryMemoriesFromEnbox(enbox: Enbox): Promise<MemoryRecord[]> {
  return (await queryMemoriesWithCoverageFromEnbox(enbox)).memories;
}

export async function queryPurgedDigestsWithCoverageFromEnbox(
  enbox: Enbox,
): Promise<{ digests: string[]; complete: boolean }> {
  const digests = new Set<string>();
  const page = await enbox
    .using(DataProtocol)
    .records.query('purge', { from: enbox.connectedDid, pagination: { limit: 100 } });
  let complete = true;
  for await (const record of iterateRecordPage(page)) {
    if (digests.size >= 5000) {
      complete = false;
      break;
    }
    const tombstone = await record.value();
    if (typeof tombstone?.targetDigest === 'string' && tombstone.targetDigest) {
      digests.add(tombstone.targetDigest);
    }
    if (Array.isArray(tombstone?.cascadedDigests)) {
      for (const cd of tombstone.cascadedDigests) {
        if (typeof cd === 'string' && cd) digests.add(cd);
      }
    }
  }
  return { digests: [...digests], complete };
}

export async function queryPurgedDigestsFromEnbox(enbox: Enbox): Promise<string[]> {
  return (await queryPurgedDigestsWithCoverageFromEnbox(enbox)).digests;
}

interface NativeSessionMessage {
  id: string;
  logicalId?: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  replyTo?: string;
}

const DEFAULT_CONVERSATIONS_PER_PAGE = 100;
const MAX_MESSAGES_PER_SESSION_QUERY = 10_000;

export async function querySessionsPageFromEnbox(
  enbox: Enbox,
  options: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  } = {},
): Promise<McpSessionsPageResult> {
  const maxConversations = Math.max(1, Math.min(options.maxConversations ?? DEFAULT_CONVERSATIONS_PER_PAGE, 200));
  const rawConvs: Array<{
    id: string;
    title: string;
    summary: string;
    updatedAt: string;
    source?: McpSessionRecord['source'];
    externalId?: string;
  }> = [];
  let hasMoreConversations = false;
  let nextProviderCursor: unknown;
  const seenCursors = new Set<string>(options.state?.seenProviderCursors ?? []);

  if (options.state?.overflow?.length) {
    const taken = options.state.overflow.slice(0, maxConversations);
    const rest = options.state.overflow.slice(taken.length);
    const hasMore = rest.length > 0 || options.state.providerCursor !== undefined;
    return {
      sessions: taken,
      hasMore,
      coverage: hasMore ? 'partial' : 'complete',
      ...(hasMore
        ? {
            nextState: {
              ...(options.state.providerCursor !== undefined ? { providerCursor: options.state.providerCursor } : {}),
              overflow: rest,
              seenProviderCursors: [...seenCursors],
            },
          }
        : {}),
    };
  }

  if (options.conversationId) {
    const readRes = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: {
        recordId: options.conversationId,
        module: ASSISTANT_PROTOCOL_URI,
        modulePath: 'conversation',
      },
    });
    if (readRes.status.code === 401 || readRes.status.code === 403) {
      throw Object.assign(new Error(readRes.status.detail || 'Unauthorized'), {
        status: { code: readRes.status.code },
      });
    }
    if (readRes.status.code !== 404 && readRes.status.code !== 200) {
      throw new MemoryMcpError('The DWN could not confirm this conversation read.', 503, 'DWN_UNAVAILABLE');
    }
    if (readRes.status.code === 200 && readRes.record && readRes.record.rawMessage?.descriptor?.method === 'Write') {
      const val = (await readRes.record.data.json()) as Record<string, unknown>;
      rawConvs.push({
        id: readRes.record.id,
        title: String(val?.title || 'Conversation'),
        summary: String(val?.summary || ''),
        updatedAt: String(val?.updatedAt || readRes.record.timestamp || new Date().toISOString()),
        ...(typeof val?.source === 'string' && ['claude', 'chatgpt', 'mcp', 'enbox'].includes(val.source)
          ? { source: val.source as McpSessionRecord['source'] }
          : {}),
        ...(typeof val?.externalId === 'string' && val.externalId ? { externalId: val.externalId } : {}),
      });
    }
  } else {
    let cursor: unknown = options.state?.providerCursor;
    let pages = 0;
    do {
      if (options.signal?.aborted) break;
      const page = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: {
          module: ASSISTANT_PROTOCOL_URI,
          modulePath: 'conversation',
        },
        dateSort: DateSort.CreatedDescending,
        pagination: {
          limit: Math.min(50, maxConversations - rawConvs.length),
          ...(cursor ? { cursor: cursor as any } : {}),
        },
      });
      if (page.status.code >= 300) {
        if (page.status.code === 401 || page.status.code === 403) {
          throw Object.assign(new Error(page.status.detail || 'Unauthorized'), { status: { code: page.status.code } });
        }
        throw new MemoryMcpError('The DWN could not confirm this conversation read.', 503, 'DWN_UNAVAILABLE');
      }
      for (const record of page.records ?? []) {
        const val = (await record.data.json()) as Record<string, unknown>;
        rawConvs.push({
          id: record.id,
          title: String(val?.title || 'Conversation'),
          summary: String(val?.summary || ''),
          updatedAt: String(val?.updatedAt || record.timestamp || new Date().toISOString()),
          ...(typeof val?.source === 'string' && ['claude', 'chatgpt', 'mcp', 'enbox'].includes(val.source)
            ? { source: val.source as McpSessionRecord['source'] }
            : {}),
          ...(typeof val?.externalId === 'string' && val.externalId ? { externalId: val.externalId } : {}),
        });
      }
      cursor = page.cursor;
      pages++;
      if (cursor) {
        const key = canonicalJson(cursor);
        if (seenCursors.has(key)) {
          cursor = undefined;
          break;
        }
        seenCursors.add(key);
      }
    } while (cursor && rawConvs.length < maxConversations && pages < 5);

    if (cursor) {
      hasMoreConversations = true;
      nextProviderCursor = cursor;
    }
  }

  if (!rawConvs.length) {
    return {
      sessions: [],
      hasMore: hasMoreConversations,
      coverage: hasMoreConversations ? 'partial' : 'complete',
      ...(hasMoreConversations
        ? { nextState: { providerCursor: nextProviderCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
        : {}),
    };
  }

  const targetIds = new Set(rawConvs.map(c => c.id));
  const byConv = new Map<string, NativeSessionMessage[]>();
  let metadataOnly = false;
  let messagesTruncated = false;

  // Hydrate full message bodies (never truncating at 600 chars, 300 messages, or 12 messages/thread).
  // Distinguish permission denials (metadata_only) from transient provider errors (503 DWN_UNAVAILABLE).
  try {
    let msgCursor: unknown;
    const seenMsgCursors = new Set<string>();
    let totalMsgs = 0;
    do {
      if (options.signal?.aborted) {
        messagesTruncated = true;
        break;
      }
      const msgPage = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: {
          module: ASSISTANT_PROTOCOL_URI,
          modulePath: 'message',
        },
        dateSort: DateSort.CreatedAscending,
        pagination: { limit: 100, ...(msgCursor ? { cursor: msgCursor as any } : {}) },
      });
      if (msgPage.status.code >= 300) {
        if (msgPage.status.code === 401 || msgPage.status.code === 403) {
          metadataOnly = true;
          break;
        }
        throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
      }
      for (const rec of msgPage.records ?? []) {
        const val = (await rec.data.json()) as Record<string, unknown>;
        const convId = typeof val?.conversationId === 'string' ? val.conversationId : '';
        const role = val?.role === 'assistant' ? 'assistant' : val?.role === 'user' ? 'user' : undefined;
        const content = typeof val?.content === 'string' ? val.content.trim() : '';
        if (convId && targetIds.has(convId) && role && content) {
          const list = byConv.get(convId) ?? [];
          list.push({
            id: rec.id,
            ...(typeof val.logicalId === 'string' && val.logicalId ? { logicalId: val.logicalId } : {}),
            conversationId: convId,
            role,
            content,
            createdAt:
              typeof val.createdAt === 'string'
                ? val.createdAt
                : rec.dateCreated || rec.timestamp || new Date().toISOString(),
            ...(typeof val.replyTo === 'string' && val.replyTo ? { replyTo: val.replyTo } : {}),
          });
          byConv.set(convId, list);
        }
        if (++totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) {
          messagesTruncated = Boolean(msgPage.cursor);
          break;
        }
      }
      if (totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) break;
      msgCursor = msgPage.cursor;
      if (msgCursor) {
        const key = canonicalJson(msgCursor);
        if (seenMsgCursors.has(key)) {
          messagesTruncated = true;
          break;
        }
        seenMsgCursors.add(key);
      }
    } while (msgCursor);
  } catch (error) {
    if (error instanceof MemoryMcpError) throw error;
    if (isPermissionError(error)) {
      metadataOnly = true;
    } else {
      throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
    }
  }

  // Read durable Session CRDT snapshots when available (same anchor validation + SessionDocument replay as browser).
  let snapshots: Record<string, import('@briand/shared/session-crdt').SessionSnapshot> = {};
  if (!metadataOnly) {
    try {
      const crdtResult = await readSessionSnapshotsFromEnbox(enbox, [...targetIds]);
      snapshots = crdtResult.snapshots;
    } catch (error) {
      if (!isPermissionError(error)) {
        throw new MemoryMcpError('The DWN could not confirm session history.', 503, 'DWN_UNAVAILABLE');
      }
    }
  }

  const sessions: McpSessionRecord[] = [];
  for (const conv of rawConvs) {
    const snapshot = snapshots[conv.id];
    if (metadataOnly) {
      if (snapshot?.deleted) continue;
      sessions.push({
        id: conv.id,
        title: snapshot?.hasExplicitTitle && snapshot.title ? snapshot.title : conv.title,
        summary: conv.summary,
        updatedAt: conv.updatedAt,
        ...(conv.source ? { source: conv.source } : {}),
        ...(conv.externalId ? { externalId: conv.externalId } : {}),
      });
      continue;
    }
    const nativeMsgs = byConv.get(conv.id) ?? [];
    const projected = projectConversationForSearch(conv, nativeMsgs, snapshot);
    if (projected.deleted) continue;
    const msgs: McpSessionMessage[] = projected.messages.map(m => ({
      id: m.id,
      ...(m.logicalId ? { logicalId: m.logicalId } : {}),
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    }));
    sessions.push({
      id: conv.id,
      title: projected.title,
      summary: conv.summary,
      ...(msgs.length ? { messages: msgs } : {}),
      ...(projected.crdtBacked ? { crdtBacked: true } : {}),
      ...(conv.source ? { source: conv.source } : {}),
      ...(conv.externalId ? { externalId: conv.externalId } : {}),
      updatedAt: conv.updatedAt,
    });
  }

  const coverage: McpSearchCoverage = metadataOnly
    ? 'metadata_only'
    : hasMoreConversations || messagesTruncated
      ? 'partial'
      : 'complete';

  return {
    sessions,
    hasMore: hasMoreConversations,
    coverage,
    ...(hasMoreConversations
      ? { nextState: { providerCursor: nextProviderCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
      : {}),
  };
}

export async function querySessionsFromEnbox(enbox: Enbox): Promise<McpSessionRecord[]> {
  const all: McpSessionRecord[] = [];
  let state: McpSessionsPageState | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await querySessionsPageFromEnbox(enbox, { state, maxConversations: 100 });
    all.push(...page.sessions);
    if (!page.hasMore || !page.nextState) break;
    state = page.nextState;
  }
  return all;
}

export async function resolveCatalogBundleFromEnbox(
  enbox: Enbox,
  protocol: string,
  allowDataCatalog: boolean,
): Promise<ProtocolBundle | undefined> {
  const fromCatalog =
    ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol) ?? legacyReadBundle(protocol);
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
export async function hasCurrentModuleGrants(
  enbox: Enbox,
  module: string,
  modulePath: string | undefined,
  methods: readonly DwnInterface[],
  verify = true,
): Promise<boolean> {
  const delegateDid = enbox.delegateDid;
  if (!delegateDid) return false;
  const { permissions } = enbox.agent;
  try {
    const entries = await Promise.all(
      methods.map(messageType =>
        permissions.getPermissionForRequest({
          connectedDid: enbox.connectedDid,
          delegateDid,
          delegate: true,
          module,
          modulePath,
          messageType,
        }),
      ),
    );
    const grants = new Map(entries.map(({ grant }) => [grant.id, grant]));
    const now = Date.now();
    if (
      [...grants.values()].some(grant => !(Date.parse(grant.dateGranted) <= now && now < Date.parse(grant.dateExpires)))
    )
      return false;
    if (!verify) return true;
    const revoked = await Promise.all(
      [...grants.keys()].map(grantRecordId =>
        permissions.isGrantRevoked({ author: delegateDid, target: enbox.connectedDid, grantRecordId, remote: true }),
      ),
    );
    return !revoked.includes(true);
  } catch (error) {
    if (error instanceof Error && error.name === 'PermissionGrantNotFoundError') return false;
    throw error;
  }
}

export async function queryModuleRecordByIdFromEnbox(
  enbox: Enbox,
  protocol: string,
  path: string,
  recordId: string,
  allowDataCatalog: boolean,
  parentContextId?: string,
): Promise<McpModuleRecord | undefined> {
  const bundle = await resolveCatalogBundleFromEnbox(enbox, protocol, allowDataCatalog);
  if (!bundle) return undefined;
  const allPaths = protocolPaths(bundle).filter(p => !isCrdtDeltaPath(protocol, p.path));
  const requestedWildcard = !path || path === '*';
  const pathDesc = requestedWildcard
    ? undefined
    : (allPaths.find(p => p.path === path) ?? allPaths.find(p => matchesModulePath(p.path, path)));
  if (!requestedWildcard && !pathDesc) return undefined;
  const canonicalPath = pathDesc?.path;
  if (pathDesc?.parentPath && !parentContextId) {
    throw new MemoryMcpError('Choose the parent record for this collection.', 400, 'INVALID_PARENT_CONTEXT');
  }
  if (
    enbox.delegateDid &&
    !(await hasCurrentModuleGrants(enbox, protocol, canonicalPath, [
      DwnInterface.RecordsQuery,
      DwnInterface.RecordsRead,
    ]))
  ) {
    throw new MemoryMcpError('Renew module access in your wallet.', 403, 'REVOKED');
  }
  const readRes = await enbox.dwn.records.read({
    from: enbox.connectedDid,
    filter: {
      recordId,
      module: protocol,
      ...(canonicalPath ? { modulePath: canonicalPath } : {}),
    },
  });
  if (readRes.status.code === 404) return undefined;
  if (readRes.status.code >= 300) {
    if (readRes.status.code === 401 || readRes.status.code === 403) {
      throw Object.assign(new Error(readRes.status.detail || 'Unauthorized'), {
        status: { code: readRes.status.code },
      });
    }
    throw new MemoryMcpError('The DWN could not confirm this read.', 503, 'DWN_UNAVAILABLE');
  }
  const rec = readRes.record;
  if (!rec || rec.rawMessage?.descriptor?.method !== 'Write') return undefined;
  const resolvedPath = String(rec.modulePath ?? canonicalPath ?? '');
  if (!resolvedPath || isCrdtDeltaPath(protocol, resolvedPath)) return undefined;
  if (!allPaths.some(p => p.path === resolvedPath)) return undefined;
  const derivedParent = rec.parentId && rec.contextId ? rec.contextId.split('/').slice(0, -1).join('/') : undefined;
  if (parentContextId && derivedParent !== parentContextId && !rec.contextId?.startsWith(`${parentContextId}/`)) {
    return undefined;
  }
  const raw = rec.dataFormat === 'text/plain' ? { text: await rec.data.text() } : await rec.data.json();
  return {
    id: rec.id,
    protocol,
    path: resolvedPath,
    ...(rec.dataCid ? { dataCid: rec.dataCid } : {}),
    ...(rec.contextId ? { contextId: rec.contextId } : {}),
    ...(derivedParent ? { parentContextId: derivedParent } : {}),
    data: unwrapCatalogRecordData(bundle, resolvedPath, raw),
    updatedAt: rec.timestamp || rec.dateCreated,
  };
}

export async function queryModuleRecordsPageFromEnbox(
  enbox: Enbox,
  options: {
    protocol: string;
    path: string;
    allowDataCatalog: boolean;
    parentContextId?: string;
    query?: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    limit: number;
    state?: McpModuleRecordPageState;
    maxScanRows?: number;
    signal?: AbortSignal;
  },
): Promise<McpModuleRecordPageResult> {
  const { protocol, path, allowDataCatalog, parentContextId, signal } = options;
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit || 25)));
  const maxScanRows = Math.max(limit, Math.min(options.maxScanRows ?? 500, 1_000));
  const query = options.query && options.query !== '*' ? options.query.trim().toLowerCase() : '';
  const sinceBound = parseTemporalBound(options.since, 'start');
  const untilBound = parseTemporalBound(options.until, 'end');
  const sinceMs = sinceBound.ok ? sinceBound.ms : undefined;
  const untilMs = untilBound.ok ? untilBound.ms : undefined;
  const sort = options.sort === 'recent' || options.sort === 'oldest' ? options.sort : undefined;

  const bundle = await resolveCatalogBundleFromEnbox(enbox, protocol, allowDataCatalog);
  if (!bundle) {
    return { records: [], hasMore: false, coverage: 'complete', scannedCount: 0 };
  }
  const allPaths = protocolPaths(bundle).filter(p => p.supported && !p.role && !isCrdtDeltaPath(protocol, p.path));
  const selectedPaths =
    path === '*'
      ? allPaths.filter(p => !p.parentPath)
      : (() => {
          const match = allPaths.find(p => p.path === path) ?? allPaths.find(p => matchesModulePath(p.path, path));
          return match ? [match] : [];
        })();
  if (!selectedPaths.length) {
    return { records: [], hasMore: false, coverage: 'complete', scannedCount: 0 };
  }
  if (selectedPaths.some(p => p.parentPath) && !parentContextId) {
    throw new MemoryMcpError('Choose the parent record for this collection.', 400, 'INVALID_PARENT_CONTEXT');
  }

  let pathIndex = options.state?.pathIndex ?? 0;
  let providerCursor: unknown = options.state?.providerCursor;
  const overflowQueue: McpModuleRecord[] = [...(options.state?.overflow ?? [])];
  const seenCursors = new Set<string>(options.state?.seenProviderCursors ?? []);

  const matched: McpModuleRecord[] = [];
  let scannedCount = 0;

  // Drain any unconsumed matched overflow from the prior page first.
  while (overflowQueue.length > 0 && matched.length < limit) {
    matched.push(overflowQueue.shift()!);
  }

  // Always re-verify active grants before returning or querying.
  if (enbox.delegateDid) {
    const checkPath = selectedPaths[Math.min(pathIndex, selectedPaths.length - 1)]?.path;
    if (
      !(await hasCurrentModuleGrants(enbox, protocol, checkPath, [DwnInterface.RecordsQuery, DwnInterface.RecordsRead]))
    ) {
      throw new MemoryMcpError('Renew module access in your wallet.', 403, 'REVOKED');
    }
  }

  let hitScanBudget = false;
  const sortCollectAll = Boolean(sort && !options.state);
  const collectedForSort: McpModuleRecord[] = [];
  while ((sortCollectAll || matched.length < limit) && pathIndex < selectedPaths.length && scannedCount < maxScanRows) {
    if (signal?.aborted) {
      hitScanBudget = true;
      break;
    }
    const pathDesc = selectedPaths[pathIndex];
    const canonicalPath = pathDesc.path;
    if (enbox.delegateDid && pathIndex > (options.state?.pathIndex ?? 0)) {
      if (
        !(await hasCurrentModuleGrants(enbox, protocol, canonicalPath, [
          DwnInterface.RecordsQuery,
          DwnInterface.RecordsRead,
        ]))
      ) {
        throw new MemoryMcpError('Renew module access in your wallet.', 403, 'REVOKED');
      }
    }
    const remainingBudget = Math.max(1, maxScanRows - scannedCount);
    const pageSize = Math.min(100, remainingBudget);
    const page = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: {
        module: protocol,
        modulePath: canonicalPath,
        ...(parentContextId ? { contextId: parentContextId } : {}),
        ...(pathDesc.schemaUri ? { schema: pathDesc.schemaUri } : {}),
      },
      pagination: { limit: pageSize, ...(providerCursor ? { cursor: providerCursor as any } : {}) },
    });
    if (page.status.code >= 300) {
      if (page.status.code === 401 || page.status.code === 403) {
        throw Object.assign(new Error(page.status.detail || 'Unauthorized'), {
          status: { code: page.status.code },
        });
      }
      throw new MemoryMcpError('The DWN could not confirm this read.', 503, 'DWN_UNAVAILABLE');
    }

    for (const rec of page.records ?? []) {
      scannedCount++;
      const raw = rec.dataFormat === 'text/plain' ? { text: await rec.data.text() } : await rec.data.json();
      let dataCid = typeof rec.dataCid === 'string' && rec.dataCid ? rec.dataCid : undefined;
      if (!dataCid) {
        // When a delegated query row lacks a reliable dataCid, perform an exact read before projection.
        try {
          const exact = await enbox.dwn.records.read({
            from: enbox.connectedDid,
            filter: { recordId: rec.id, module: protocol, modulePath: canonicalPath },
          });
          if (exact.status.code === 200 && exact.record?.dataCid) {
            dataCid = exact.record.dataCid;
          }
        } catch {
          /* Withhold version handle when authoritative revision cannot be verified. */
        }
      }
      const item: McpModuleRecord = {
        id: rec.id,
        protocol,
        path: canonicalPath,
        ...(dataCid ? { dataCid } : {}),
        ...(rec.contextId ? { contextId: rec.contextId } : {}),
        ...(rec.parentId && rec.contextId ? { parentContextId: rec.contextId.split('/').slice(0, -1).join('/') } : {}),
        data: unwrapCatalogRecordData(bundle, canonicalPath, raw),
        updatedAt: rec.timestamp || rec.dateCreated,
      };
      // Apply the same scrubbed projection before matching/counting.
      const scrubbed = toMcpRecordDto(item);
      const isMatch = !query || matchesSearchQuery(query, [JSON.stringify(scrubbed.data)]);
      const inWindow = matchesTemporalWindow(extractRecordTimestampMs(scrubbed.data, item.updatedAt), sinceMs, untilMs);
      if (isMatch && inWindow) {
        if (sortCollectAll) collectedForSort.push(item);
        else if (matched.length < limit) matched.push(item);
        else overflowQueue.push(item);
      }
    }

    const nextCursor = page.cursor;
    if (nextCursor) {
      const key = `${pathIndex}:${canonicalJson(nextCursor)}`;
      if (seenCursors.has(key)) {
        // Non-advancing provider cursor: stop rather than looping indefinitely.
        throw new MemoryMcpError(
          'Record listing cursor did not advance. Restart from the first page.',
          400,
          'INVALID_CURSOR',
        );
      }
      seenCursors.add(key);
      providerCursor = nextCursor;
    } else {
      pathIndex++;
      providerCursor = undefined;
    }

    if (scannedCount >= maxScanRows && (providerCursor !== undefined || pathIndex < selectedPaths.length)) {
      hitScanBudget = true;
      break;
    }
  }

  if (sortCollectAll && sort) {
    collectedForSort.sort((a, b) => compareRecordsByTemporalSort(a, b, sort));
    for (const item of collectedForSort) {
      if (matched.length < limit) matched.push(item);
      else overflowQueue.push(item);
    }
  }

  const hasMore = overflowQueue.length > 0 || providerCursor !== undefined || pathIndex < selectedPaths.length;
  return {
    records: matched,
    hasMore,
    coverage: hasMore || hitScanBudget ? 'partial' : 'complete',
    scannedCount,
    ...(hasMore
      ? {
          nextState: {
            pathIndex,
            ...(providerCursor !== undefined ? { providerCursor } : {}),
            overflow: overflowQueue,
            seenProviderCursors: [...seenCursors].slice(-64),
          },
        }
      : {}),
  };
}

export async function queryModuleRecordsFromEnbox(
  enbox: Enbox,
  protocol: string,
  path: string,
  allowDataCatalog: boolean,
  maxRecords = 500,
  parentContextId?: string,
): Promise<McpModuleRecord[]> {
  const items: McpModuleRecord[] = [];
  let state: McpModuleRecordPageState | undefined;
  let pages = 0;
  do {
    const page = await queryModuleRecordsPageFromEnbox(enbox, {
      protocol,
      path,
      allowDataCatalog,
      parentContextId,
      limit: Math.min(50, Math.max(1, maxRecords - items.length)),
      state,
      maxScanRows: 500,
    });
    items.push(...page.records);
    state = page.nextState;
    pages++;
  } while (state && items.length < maxRecords && pages < 20);
  return items.slice(0, maxRecords);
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
  executeOwnerData?: (op: BackgroundDataOperation) => Promise<BackgroundDataResult>;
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
    const delegateDid = unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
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
      if (
        ['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(
          (error as { code?: string }).code ?? '',
        )
      ) {
        throw new MemoryMcpError(
          'Open Briand and allow background access so connected tools can read your data.',
          403,
          'NO_DELEGATED_SESSION',
        );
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
        throw new MemoryMcpError('Remote DWN rejected delegated read grant (revoked or unauthorized).', 401, 'REVOKED');
      }
      throw err;
    } finally {
      this.options.sessionPool.releaseHandle(handle);
    }
  }

  async listMemoriesWithCoverage(): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
    const live = await this.resolveLiveDelegate();
    let stored: MemoryRecord[];
    let complete = true;
    if (!live) {
      const records = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'memory');
      stored = records.map(record =>
        normalizeMemoryRecord({ ...record.data, id: record.id } as unknown as MemoryRecord),
      );
    } else if (live.mode === 'enclave') {
      const res = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: { operation: 'listMemories' },
      });
      stored = res.memories ?? [];
      complete = res.memoriesComplete !== false;
    } else {
      const res = await this.withRemoteEnbox(live, enbox => queryMemoriesWithCoverageFromEnbox(enbox));
      stored = res.memories;
      complete = res.complete;
    }
    // Memories this owner's tools proposed are visible to them while awaiting review.
    const byId = new Map(stored.map(memory => [memory.id, memory]));
    for (const proposal of this.options.staging.listProposalsForOwner(this.options.ownerDid)) {
      if (!byId.has(proposal.memory.id)) byId.set(proposal.memory.id, structuredClone(proposal.memory));
    }
    return { memories: [...byId.values()], complete };
  }

  async listMemories(): Promise<MemoryRecord[]> {
    return (await this.listMemoriesWithCoverage()).memories;
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      const entry = this.options.getConnectorEntry();
      if (!entry || entry.revokedAt || !entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) {
        return undefined;
      }
      if (!this.options.readOwnerRecords) return undefined;
      try {
        const profiles = await this.ownerRecords(PROFILE_PROTOCOL_URI, 'profile');
        const root = profiles[0];
        if (!root) {
          return { ownerDid: this.options.ownerDid, exists: false, isPlaceholderDisplayName: true };
        }
        let linkRows: Array<{ data: unknown; contextId?: string }> = [];
        try {
          const rawLinks = await this.ownerRecords(PROFILE_PROTOCOL_URI, 'profile/link');
          linkRows = rawLinks.slice(0, 20).map(r => ({
            data: r.data,
            ...(r.contextId ? { contextId: r.contextId } : {}),
          }));
        } catch {
          // Links are optional.
        }
        return projectConnectedProfile(this.options.ownerDid, root.data, linkRows, {
          rootContextId: root.contextId,
          updatedAt: root.updatedAt || root.createdAt || undefined,
        });
      } catch (error) {
        if (error instanceof MemoryMcpError && (error.code === 'NO_DELEGATED_SESSION' || error.code === 'REVOKED')) {
          throw error;
        }
        return undefined;
      }
    }
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    if (!live.entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI) || !scopes.includes(PROFILE_PROTOCOL_URI)) {
      return undefined;
    }
    if (live.mode === 'enclave') {
      const res = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: { operation: 'readProfile' },
      });
      return res.profile;
    }
    return this.withRemoteEnbox(live, enbox => queryProfileFromEnbox(enbox));
  }

  async listPurgedDigestsWithCoverage(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      const tombstones = await this.ownerRecords(DATA_PROTOCOL_URI, 'purge');
      const set = new Set(
        tombstones
          .flatMap(record => [
            record.data.targetDigest,
            ...(Array.isArray(record.data.cascadedDigests) ? record.data.cascadedDigests : []),
          ])
          .filter((digest): digest is string => typeof digest === 'string' && digest.length > 0),
      );
      return { digests: set, complete: true, dataAuthorized: true };
    }
    const scopes = new Set([...(live.unsealed.scopeProtocols ?? []), ...live.entry.allowedProtocols]);
    if (!scopes.has(DATA_PROTOCOL_URI)) {
      return { digests: new Set(), complete: false, dataAuthorized: false };
    }
    if (live.mode === 'enclave') {
      const res = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: { operation: 'listPurgedDigests' },
      });
      return {
        digests: new Set(res.purgedDigests ?? []),
        complete: res.purgedDigestsComplete !== false,
        dataAuthorized: true,
      };
    }
    const res = await this.withRemoteEnbox(live, enbox => queryPurgedDigestsWithCoverageFromEnbox(enbox));
    return { digests: new Set(res.digests), complete: res.complete, dataAuthorized: true };
  }

  async listPurgedDigests(): Promise<ReadonlySet<string>> {
    return (await this.listPurgedDigestsWithCoverage()).digests;
  }

  async querySessionsPage(
    input: {
      conversationId?: string;
      state?: McpSessionsPageState;
      maxConversations?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<McpSessionsPageResult> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      return this.queryOwnerSessionsPage(input);
    }
    if (live.mode === 'enclave') {
      const result = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: {
          operation: 'querySessionsPage',
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          ...(input.state ? { state: input.state } : {}),
          ...(input.maxConversations ? { maxConversations: input.maxConversations } : {}),
        },
      });
      return result.sessionsPage ?? { sessions: result.sessions ?? [], hasMore: false, coverage: 'complete' };
    }
    return this.withRemoteEnbox(live, enbox => querySessionsPageFromEnbox(enbox, input));
  }

  private async queryOwnerSessionsPage(input: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  }): Promise<McpSessionsPageResult> {
    const maxConversations = Math.max(1, Math.min(input.maxConversations ?? DEFAULT_CONVERSATIONS_PER_PAGE, 200));
    const seenCursors = new Set<string>(input.state?.seenProviderCursors ?? []);

    if (input.state?.overflow?.length) {
      const taken = input.state.overflow.slice(0, maxConversations);
      const rest = input.state.overflow.slice(taken.length);
      const hasMore = rest.length > 0 || input.state.providerCursor !== undefined;
      return {
        sessions: taken,
        hasMore,
        coverage: hasMore ? 'partial' : 'complete',
        ...(hasMore
          ? {
              nextState: {
                ...(input.state.providerCursor !== undefined ? { providerCursor: input.state.providerCursor } : {}),
                overflow: rest,
                seenProviderCursors: [...seenCursors],
              },
            }
          : {}),
      };
    }

    const executeData = this.options.executeOwnerData;
    const mapError = (error: unknown): never => {
      if (
        ['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(
          (error as { code?: string }).code ?? '',
        )
      ) {
        throw new MemoryMcpError(
          'Open Briand and allow background access so connected tools can read your data.',
          403,
          'NO_DELEGATED_SESSION',
        );
      }
      throw error;
    };

    let convRecords: BackgroundDataRecord[] = [];
    let hasMoreConvs = false;
    let nextConvCursor: unknown;

    if (executeData) {
      try {
        if (input.conversationId) {
          const read = await executeData({
            operation: 'read-record',
            module: ASSISTANT_PROTOCOL_URI,
            path: 'conversation',
            recordId: input.conversationId,
          });
          if (read.record) convRecords = [read.record];
        } else {
          let cursor: unknown = input.state?.providerCursor;
          let pages = 0;
          do {
            if (input.signal?.aborted) break;
            const page = await executeData({
              operation: 'query',
              module: ASSISTANT_PROTOCOL_URI,
              path: 'conversation',
              limit: Math.min(50, maxConversations - convRecords.length),
              ...(cursor ? { cursor } : {}),
            });
            convRecords.push(...(page.records ?? []));
            cursor = page.cursor;
            pages++;
            if (cursor) {
              const key = canonicalJson(cursor);
              if (seenCursors.has(key)) {
                cursor = undefined;
                break;
              }
              seenCursors.add(key);
            }
          } while (cursor && convRecords.length < maxConversations && pages < 5);
          if (cursor) {
            hasMoreConvs = true;
            nextConvCursor = cursor;
          }
        }
      } catch (error) {
        mapError(error);
      }
    } else {
      const allConvs = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'conversation');
      convRecords = input.conversationId ? allConvs.filter(c => c.id === input.conversationId) : allConvs;
    }

    if (!convRecords.length) {
      return {
        sessions: [],
        hasMore: hasMoreConvs,
        coverage: hasMoreConvs ? 'partial' : 'complete',
        ...(hasMoreConvs
          ? { nextState: { providerCursor: nextConvCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
          : {}),
      };
    }

    const targetIds = new Set(convRecords.map(c => c.id));
    const byConv = new Map<string, NativeSessionMessage[]>();
    let metadataOnly = false;
    let messagesTruncated = false;

    try {
      if (executeData) {
        let msgCursor: unknown;
        const seenMsgCursors = new Set<string>();
        let totalMsgs = 0;
        do {
          if (input.signal?.aborted) {
            messagesTruncated = true;
            break;
          }
          const page = await executeData({
            operation: 'query',
            module: ASSISTANT_PROTOCOL_URI,
            path: 'message',
            limit: 100,
            ...(msgCursor ? { cursor: msgCursor } : {}),
          });
          for (const msg of page.records ?? []) {
            const convId = typeof msg.data.conversationId === 'string' ? msg.data.conversationId : '';
            const role = msg.data.role === 'assistant' ? 'assistant' : msg.data.role === 'user' ? 'user' : undefined;
            const content = typeof msg.data.content === 'string' ? msg.data.content.trim() : '';
            if (convId && targetIds.has(convId) && role && content) {
              const list = byConv.get(convId) ?? [];
              list.push({
                id: msg.id,
                ...(typeof msg.data.logicalId === 'string' && msg.data.logicalId
                  ? { logicalId: msg.data.logicalId }
                  : {}),
                conversationId: convId,
                role,
                content,
                createdAt: typeof msg.data.createdAt === 'string' ? msg.data.createdAt : msg.createdAt || msg.updatedAt,
                ...(typeof msg.data.replyTo === 'string' && msg.data.replyTo ? { replyTo: msg.data.replyTo } : {}),
              });
              byConv.set(convId, list);
            }
            if (++totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) {
              messagesTruncated = Boolean(page.cursor);
              break;
            }
          }
          if (totalMsgs >= MAX_MESSAGES_PER_SESSION_QUERY) break;
          msgCursor = page.cursor;
          if (msgCursor) {
            const key = canonicalJson(msgCursor);
            if (seenMsgCursors.has(key)) {
              messagesTruncated = true;
              break;
            }
            seenMsgCursors.add(key);
          }
        } while (msgCursor);
      } else {
        const messages = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'message');
        for (const msg of messages) {
          const convId = typeof msg.data.conversationId === 'string' ? msg.data.conversationId : '';
          const role = msg.data.role === 'assistant' ? 'assistant' : msg.data.role === 'user' ? 'user' : undefined;
          const content = typeof msg.data.content === 'string' ? msg.data.content.trim() : '';
          if (!convId || !targetIds.has(convId) || !role || !content) continue;
          const list = byConv.get(convId) ?? [];
          list.push({
            id: msg.id,
            ...(typeof msg.data.logicalId === 'string' && msg.data.logicalId ? { logicalId: msg.data.logicalId } : {}),
            conversationId: convId,
            role,
            content,
            createdAt: typeof msg.data.createdAt === 'string' ? msg.data.createdAt : msg.createdAt || msg.updatedAt,
            ...(typeof msg.data.replyTo === 'string' && msg.data.replyTo ? { replyTo: msg.data.replyTo } : {}),
          });
          byConv.set(convId, list);
        }
      }
    } catch (error) {
      if (isPermissionError(error)) {
        metadataOnly = true;
      } else {
        throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
      }
    }

    let snapshots: Record<string, import('@briand/shared/session-crdt').SessionSnapshot> = {};
    if (!metadataOnly && executeData) {
      try {
        const res = await executeData({ operation: 'session-snapshots', conversationIds: [...targetIds] });
        snapshots = res.sessionSnapshots ?? {};
      } catch (error) {
        if (!isPermissionError(error)) {
          throw new MemoryMcpError('The DWN could not confirm session history.', 503, 'DWN_UNAVAILABLE');
        }
      }
    }

    const sessions: McpSessionRecord[] = [];
    for (const record of convRecords) {
      const conv = {
        id: record.id,
        title: String(record.data.title || 'Conversation'),
        summary: String(record.data.summary || ''),
        updatedAt: String(record.data.updatedAt || record.updatedAt),
        ...(typeof record.data.source === 'string' && ['claude', 'chatgpt', 'mcp', 'enbox'].includes(record.data.source)
          ? { source: record.data.source as McpSessionRecord['source'] }
          : {}),
        ...(typeof record.data.externalId === 'string' && record.data.externalId
          ? { externalId: record.data.externalId }
          : {}),
      };
      const snapshot = snapshots[conv.id];
      if (metadataOnly) {
        if (snapshot?.deleted) continue;
        sessions.push({
          id: conv.id,
          title: snapshot?.hasExplicitTitle && snapshot.title ? snapshot.title : conv.title,
          summary: conv.summary,
          updatedAt: conv.updatedAt,
          ...(conv.source ? { source: conv.source } : {}),
          ...(conv.externalId ? { externalId: conv.externalId } : {}),
        });
        continue;
      }
      const projected = projectConversationForSearch(conv, byConv.get(conv.id) ?? [], snapshot);
      if (projected.deleted) continue;
      const msgs: McpSessionMessage[] = projected.messages.map(m => ({
        id: m.id,
        ...(m.logicalId ? { logicalId: m.logicalId } : {}),
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      }));
      sessions.push({
        id: conv.id,
        title: projected.title,
        summary: conv.summary,
        ...(msgs.length ? { messages: msgs } : {}),
        ...(projected.crdtBacked ? { crdtBacked: true } : {}),
        ...(conv.source ? { source: conv.source } : {}),
        ...(conv.externalId ? { externalId: conv.externalId } : {}),
        updatedAt: conv.updatedAt,
      });
    }

    const coverage: McpSearchCoverage = metadataOnly
      ? 'metadata_only'
      : hasMoreConvs || messagesTruncated
        ? 'partial'
        : 'complete';

    return {
      sessions,
      hasMore: hasMoreConvs,
      coverage,
      ...(hasMoreConvs
        ? { nextState: { providerCursor: nextConvCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
        : {}),
    };
  }

  async listSessions(): Promise<McpSessionRecord[]> {
    const all: McpSessionRecord[] = [];
    let state: McpSessionsPageState | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.querySessionsPage({ state, maxConversations: 100 });
      all.push(...page.sessions);
      if (!page.hasMore || !page.nextState) break;
      state = page.nextState;
    }
    return all;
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

  async queryLiveModuleRecordsPage(input: {
    protocol: string;
    path: string;
    parentContextId?: string;
    query?: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    limit: number;
    state?: McpModuleRecordPageState;
    maxScanRows?: number;
    signal?: AbortSignal;
  }): Promise<McpModuleRecordPageResult | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return undefined;
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    if (!live.entry.allowedProtocols.includes(input.protocol) || !scopes.includes(input.protocol)) return undefined;
    if (live.mode === 'enclave') {
      const result = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: {
          operation: 'queryModuleRecordsPage',
          protocol: input.protocol,
          path: input.path,
          ...(input.parentContextId ? { parentContextId: input.parentContextId } : {}),
          ...(input.query ? { query: input.query } : {}),
          ...(input.since ? { since: input.since } : {}),
          ...(input.until ? { until: input.until } : {}),
          ...(input.sort ? { sort: input.sort } : {}),
          limit: input.limit,
          ...(input.state ? { state: input.state } : {}),
          ...(input.maxScanRows ? { maxScanRows: input.maxScanRows } : {}),
        },
      });
      return (
        result.moduleRecordsPage ?? {
          records: result.moduleRecords ?? [],
          hasMore: false,
          coverage: 'complete',
          scannedCount: result.moduleRecords?.length ?? 0,
        }
      );
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordsPageFromEnbox(enbox, {
        protocol: input.protocol,
        path: input.path,
        allowDataCatalog: scopes.includes(DATA_PROTOCOL_URI),
        parentContextId: input.parentContextId,
        query: input.query,
        since: input.since,
        until: input.until,
        sort: input.sort,
        limit: input.limit,
        state: input.state,
        maxScanRows: input.maxScanRows,
        signal: input.signal,
      }),
    );
  }

  async getLiveModuleRecord(
    protocol: string,
    path: string,
    recordId: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return undefined;
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    if (!live.entry.allowedProtocols.includes(protocol) || !scopes.includes(protocol)) return undefined;
    if (live.mode === 'enclave') {
      const result = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: {
          operation: 'getModuleRecord',
          protocol,
          path,
          recordId,
          ...(parentContextId ? { parentContextId } : {}),
        },
      });
      return result.moduleRecord;
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordByIdFromEnbox(
        enbox,
        protocol,
        path,
        recordId,
        scopes.includes(DATA_PROTOCOL_URI),
        parentContextId,
      ),
    );
  }

  async listLiveModuleRecords(
    protocol: string,
    path: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord[] | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return undefined;
    const scopes = live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
    if (!live.entry.allowedProtocols.includes(protocol) || !scopes.includes(protocol)) return undefined;
    if (live.mode === 'enclave') {
      const result = await this.options.enclaveReadExecutor!.executeDelegatedRead({
        ownerDid: this.options.ownerDid,
        entry: live.entry,
        unsealed: live.unsealed,
        request: { operation: 'listModuleRecords', protocol, path, ...(parentContextId ? { parentContextId } : {}) },
      });
      return result.moduleRecords ?? [];
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordsFromEnbox(enbox, protocol, path, scopes.includes(DATA_PROTOCOL_URI), 500, parentContextId),
    );
  }

  async listModuleRecords(protocol: string, path: string): Promise<McpModuleRecord[]> {
    return (await this.listLiveModuleRecords(protocol, path)) ?? [];
  }

  async getModuleRecord(protocol: string, path: string, recordId: string): Promise<McpModuleRecord | undefined> {
    const direct = await this.getLiveModuleRecord(protocol, path, recordId);
    if (direct !== undefined) return direct;
    const live = await this.resolveLiveDelegate();
    if (live) return undefined;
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
      grantGeneration: context?.grantGeneration ?? (entry ? connectorLineageGeneration(entry) : undefined),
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

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    return this.options.staging.putSearchHandle(input);
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    return this.options.staging.getSearchHandle(input);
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
      grantGeneration: input.grantGeneration ?? (entry ? connectorLineageGeneration(entry) : undefined),
      payloadDigest: input.payloadDigest,
      protocol: input.protocol,
      path: input.path,
      data: input.data,
    });
    return { draftId: draft.draftId };
  }
}
