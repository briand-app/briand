import type { DatabaseSync, StatementSync } from 'node:sqlite';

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

interface LegacyTelemetryStatements {
  incrementLegacyUrlUsage: StatementSync;
  listLegacyUrlUsage: StatementSync;
  selectTelemetryDay: StatementSync;
  insertTelemetryDay: StatementSync;
  updateTelemetryDay: StatementSync;
  updateTelemetryDayMaxGap: StatementSync;
  selectTelemetryDaysInRange: StatementSync;
  selectLegacyUsageRealSums: StatementSync;
}

function mapLegacyRouteCategory(routeKind: string): LegacyMcpRouteCategory {
  return routeKind === 'presigned_authorize' ? 'presigned_authorize' : 'legacy_connector_url';
}

function isTelemetryDayComplete(
  cov: Record<string, unknown> | undefined,
  dayStartMs: number,
  maxGapMs: number,
): boolean {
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
}

function initLegacyTelemetrySchema(db: DatabaseSync, runTx: <T>(fn: () => T) => T): void {
  db.exec(`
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
  `);

  const legacyUsageCols = db.prepare('PRAGMA table_info(mcp_legacy_url_usage)').all() as Array<{ name: string }>;
  if (!legacyUsageCols.some(c => c.name === 'traffic_class')) {
    runTx(() => {
      db.exec(`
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
}

function prepareLegacyTelemetryStatements(db: DatabaseSync): LegacyTelemetryStatements {
  return {
    incrementLegacyUrlUsage: db.prepare(`
      INSERT INTO mcp_legacy_url_usage (day_utc, entry_id, route_kind, traffic_class, hit_count, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(day_utc, entry_id, route_kind, traffic_class) DO UPDATE SET
        hit_count = mcp_legacy_url_usage.hit_count + 1,
        updated_at = excluded.updated_at
    `),
    listLegacyUrlUsage: db.prepare(`
      SELECT day_utc, entry_id, route_kind, traffic_class, hit_count, updated_at
      FROM mcp_legacy_url_usage
      WHERE (? IS NULL OR day_utc >= ?)
        AND (? IS NULL OR entry_id = ?)
      ORDER BY day_utc DESC, hit_count DESC, entry_id ASC
    `),
    selectTelemetryDay: db.prepare(`
      SELECT day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      FROM mcp_legacy_telemetry_days
      WHERE day_utc = ?
    `),
    insertTelemetryDay: db.prepare(`
      INSERT INTO mcp_legacy_telemetry_days (
        day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      ) VALUES (?, ?, ?, ?, 1, ?)
    `),
    updateTelemetryDay: db.prepare(`
      UPDATE mcp_legacy_telemetry_days
      SET first_seen_at = ?, last_seen_at = ?, max_gap_ms = ?, observation_count = ?, incomplete_reason = ?
      WHERE day_utc = ?
    `),
    updateTelemetryDayMaxGap: db.prepare(`
      UPDATE mcp_legacy_telemetry_days
      SET max_gap_ms = ?
      WHERE day_utc = ?
    `),
    selectTelemetryDaysInRange: db.prepare(`
      SELECT day_utc, first_seen_at, last_seen_at, max_gap_ms, observation_count, incomplete_reason
      FROM mcp_legacy_telemetry_days
      WHERE day_utc >= ? AND day_utc <= ?
    `),
    selectLegacyUsageRealSums: db.prepare(`
      SELECT day_utc, route_kind, SUM(hit_count) AS total_hits
      FROM mcp_legacy_url_usage
      WHERE traffic_class = 'real' AND day_utc >= ? AND day_utc <= ?
      GROUP BY day_utc, route_kind
    `),
  };
}

/**
 * Internal SQLite store for aggregate daily legacy MCP URL usage counters and
 * telemetry liveness coverage windows. Composed into `PersistentMcpStagingStore`.
 */
export class LegacyTelemetryStore {
  private readonly stmts: LegacyTelemetryStatements;

  constructor(
    db: DatabaseSync,
    private readonly runTx: <T>(fn: () => T) => T,
    private readonly now: () => number,
    private readonly onStateDirty?: () => void,
  ) {
    initLegacyTelemetrySchema(db, runTx);
    this.stmts = prepareLegacyTelemetryStatements(db);
  }

  private recordObservationInTx(ts: number, options: { markReset?: boolean; incompleteReason?: string } = {}): void {
    const dayUtc = new Date(ts).toISOString().slice(0, 10);
    const dayStartMs = Date.parse(`${dayUtc}T00:00:00.000Z`);
    const reason = options.incompleteReason ?? (options.markReset ? 'state_reset' : null);
    const existing = this.stmts.selectTelemetryDay.get(dayUtc) as Record<string, unknown> | undefined;
    if (!existing) {
      let initMaxGap = 0;
      const prevDayUtc = new Date(dayStartMs - DAY_MS).toISOString().slice(0, 10);
      const prevRow = this.stmts.selectTelemetryDay.get(prevDayUtc) as Record<string, unknown> | undefined;
      if (prevRow) {
        const prevLast = Number(prevRow.last_seen_at);
        if (Number.isFinite(prevLast) && ts > prevLast) {
          const crossGap = ts - prevLast;
          if (crossGap > LEGACY_TELEMETRY_MAX_GAP_MS) {
            this.stmts.updateTelemetryDayMaxGap.run(Math.max(Number(prevRow.max_gap_ms) || 0, crossGap), prevDayUtc);
            initMaxGap = crossGap;
          }
        }
      }
      this.stmts.insertTelemetryDay.run(dayUtc, ts, ts, initMaxGap, reason);
      return;
    }
    const prevFirst = Number(existing.first_seen_at);
    const prevLast = Number(existing.last_seen_at);
    const prevMaxGap = Number(existing.max_gap_ms) || 0;
    const prevCount = Number(existing.observation_count) || 0;
    const prevReason = typeof existing.incomplete_reason === 'string' ? existing.incomplete_reason : null;
    const gap = ts > prevLast ? ts - prevLast : 0;
    this.stmts.updateTelemetryDay.run(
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
      this.stmts.incrementLegacyUrlUsage.run(dayUtc, safeEntryId, routeKind, safeTrafficClass, nowIso);
      this.recordObservationInTx(ts);
    });
    this.onStateDirty?.();
  }

  /** Returns daily aggregate usage counts for legacy credential-bearing MCP URLs. */
  listLegacyUrlUsage(options: { sinceDayUtc?: string; entryId?: string } = {}): LegacyMcpUrlUsageRow[] {
    const since = options.sinceDayUtc?.trim() || null;
    const entry = options.entryId?.trim() || null;
    const rows = this.stmts.listLegacyUrlUsage.all(since, since, entry, entry) as Array<Record<string, unknown>>;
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

    const coverageRows = this.stmts.selectTelemetryDaysInRange.all(oldestUtc, yesterdayUtc) as Array<
      Record<string, unknown>
    >;
    const coverageByDay = new Map<string, Record<string, unknown>>();
    for (const row of coverageRows) {
      coverageByDay.set(String(row.day_utc), row);
    }

    const usageRows = this.stmts.selectLegacyUsageRealSums.all(oldestUtc, yesterdayUtc) as Array<
      Record<string, unknown>
    >;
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

    const rows: LegacyMcpTelemetryDayRow[] = [];
    for (let i = 1; i <= days; i += 1) {
      const dayStartMs = todayStartMs - i * DAY_MS;
      const dayUtc = new Date(dayStartMs).toISOString().slice(0, 10);
      const complete = isTelemetryDayComplete(coverageByDay.get(dayUtc), dayStartMs, maxGapMs);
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
      if (!isTelemetryDayComplete(coverageByDay.get(dayUtc), dayStartMs, maxGapMs)) break;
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
