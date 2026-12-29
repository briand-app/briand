import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  UsageBegin,
  UsageEntry,
  UsageMetric,
  UsageRange,
  UsageStatus,
  UsageSummary,
  UsageTotals,
  UsageUpdate,
} from '@briand/shared/usage';
import { openSecureSqliteDatabase, runSqliteTx } from './sqlite.js';

type DbRow = Record<string, any>;

export type LedgerUsageUpdate = UsageUpdate & {
  reportedCostDecimal?: string | null;
  usage?: {
    prompt_tokens?: unknown;
    input_tokens?: unknown;
    completion_tokens?: unknown;
    output_tokens?: unknown;
    cost?: unknown;
  } | null;
};

const DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i;
const VALID_STATUSES = new Set<UsageStatus>(['completed', 'failed', 'cancelled', 'unknown']);
const TOTALS_SQL = `COUNT(*) AS attempts, SUM(input_tokens) AS in_s, COUNT(input_tokens) AS in_k,
  SUM(output_tokens) AS out_s, COUNT(output_tokens) AS out_k, SUM(cost_micros) AS c_s, COUNT(cost_micros) AS c_k,
  SUM(status='pending') AS sp, SUM(status='completed') AS sc, SUM(status='failed') AS sf,
  SUM(status='cancelled') AS sx, SUM(status='unknown') AS su`;

const bounded = (value: unknown, label: string, max = 200) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    throw new Error(`Invalid usage ${label}.`);
  return value;
};
const timestamp = (value: string) => {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error('Invalid usage timestamp.');
  return new Date(time).toISOString();
};
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function usdToMicros(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.length <= 100 && DECIMAL_RE.test(value)
        ? Number(value)
        : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1_000_000) : null;
}

export function formatMicros(micros: number | null): string | null {
  if (micros === null || !Number.isFinite(micros)) return null;
  const rounded = Math.round(micros);
  if (rounded === 0) return '0';
  const sign = rounded < 0 ? '-' : '';
  const abs = Math.abs(rounded);
  const frac = String(abs % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `${sign}${Math.floor(abs / 1_000_000)}${frac ? `.${frac}` : ''}`;
}

const metric = (sum: unknown, known: unknown, attempts: number, fmt: (n: number) => string = String): UsageMetric => {
  const k = Number(known ?? 0);
  return { total: k > 0 && sum != null ? fmt(Number(sum)) : null, knownAttempts: k, unknownAttempts: attempts - k };
};

const rowToTotals = (row: DbRow | undefined): UsageTotals => {
  const attempts = Number(row?.attempts ?? 0);
  const costMicros = Number(row?.c_k ?? 0) > 0 && row?.c_s != null ? Number(row.c_s) : 0;
  return {
    attempts,
    inputTokens: metric(row?.in_s, row?.in_k, attempts),
    outputTokens: metric(row?.out_s, row?.out_k, attempts),
    costMicros,
    providerReportedCost: metric(row?.c_s, row?.c_k, attempts, n => formatMicros(n)!),
    statuses: {
      pending: Number(row?.sp ?? 0),
      completed: Number(row?.sc ?? 0),
      failed: Number(row?.sf ?? 0),
      cancelled: Number(row?.sx ?? 0),
      unknown: Number(row?.su ?? 0),
    },
  };
};

function resolveCostMicros(update: LedgerUsageUpdate, rawCost: unknown, current: number | null): number | null {
  if (update.costMicros !== undefined) {
    if (update.costMicros === null) return null;
    const valid = count(update.costMicros);
    if (valid === null) throw new Error('Invalid reported provider cost.');
    return valid;
  }
  if (update.reportedCostDecimal !== undefined) {
    if (update.reportedCostDecimal === null) return null;
    const parsed = usdToMicros(update.reportedCostDecimal);
    if (parsed === null) throw new Error('Invalid reported provider cost.');
    return parsed;
  }
  return rawCost !== undefined ? (usdToMicros(rawCost) ?? current) : current;
}

/** One application instance owns this file. Contains accounting metadata only;
 * conversations, prompts, queries and outputs remain in browser-owned DWNs. */
export class UsageLedger {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(options: { path: string; now?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'NORMAL', secureDelete: false });
    const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (version.user_version > 2) {
      this.db.close();
      throw new Error('The usage ledger schema is newer than this application.');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_attempts(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL,
        operation_id TEXT NOT NULL, purpose TEXT NOT NULL, requested_model TEXT NOT NULL, actual_model TEXT,
        provider TEXT NOT NULL DEFAULT 'openrouter', streaming INTEGER NOT NULL, started_at TEXT NOT NULL,
        received_at TEXT, finished_at TEXT,
        status TEXT NOT NULL CHECK(status IN('pending','completed','failed','cancelled','unknown')),
        generation_id TEXT, duplicate_of TEXT, cost_micros INTEGER, input_tokens INTEGER, output_tokens INTEGER,
        http_status INTEGER, reconcile_attempts INTEGER NOT NULL DEFAULT 0, reconcile_next_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    const cols = new Set(
      (this.db.prepare('PRAGMA table_info(usage_attempts)').all() as Array<{ name: string }>).map(c => c.name),
    );
    if (!cols.has('cost_micros')) {
      this.db.exec('ALTER TABLE usage_attempts ADD COLUMN cost_micros INTEGER');
      if (cols.has('reported_cost_decimal')) {
        const legacyRows = this.db
          .prepare('SELECT seq, reported_cost_decimal FROM usage_attempts WHERE reported_cost_decimal IS NOT NULL')
          .all() as Array<{ seq: number; reported_cost_decimal: string }>;
        const updateCost = this.db.prepare('UPDATE usage_attempts SET cost_micros = ? WHERE seq = ?');
        runSqliteTx(this.db, () => {
          for (const row of legacyRows) {
            const micros = usdToMicros(row.reported_cost_decimal);
            if (micros !== null) updateCost.run(micros, row.seq);
          }
        });
      }
    }
    if (!cols.has('reconcile_next_at')) {
      this.db.exec('ALTER TABLE usage_attempts ADD COLUMN reconcile_next_at INTEGER NOT NULL DEFAULT 0');
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS usage_generation ON usage_attempts(provider, generation_id) WHERE generation_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS usage_account_date ON usage_attempts(account_id, started_at, seq);
      CREATE INDEX IF NOT EXISTS usage_cost_pending ON usage_attempts(reconcile_attempts, reconcile_next_at, seq) WHERE generation_id IS NOT NULL AND cost_micros IS NULL AND duplicate_of IS NULL;
      PRAGMA user_version=2;
    `);
    this.db.prepare(`UPDATE usage_attempts SET status='unknown' WHERE status='pending'`).run();
  }

  private tx<T>(work: () => T): T {
    return runSqliteTx(this.db, work);
  }

  private entry(row: DbRow): UsageEntry {
    const costMicros = row.cost_micros == null ? null : Number(row.cost_micros);
    return {
      id: row.id,
      accountId: row.account_id,
      operationId: row.operation_id,
      purpose: row.purpose,
      requestedModel: row.requested_model,
      actualModel: row.actual_model,
      provider: row.provider,
      streaming: row.streaming === 1,
      startedAt: row.started_at,
      receivedAt: row.received_at,
      finishedAt: row.finished_at,
      status: row.status,
      generationId: row.generation_id,
      costMicros,
      reportedCostDecimal: formatMicros(costMicros),
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      httpStatus: row.http_status,
    };
  }

  begin(input: UsageBegin): string {
    if (typeof input.streaming !== 'boolean') throw new Error('Invalid usage streaming flag.');
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO usage_attempts(id,account_id,operation_id,purpose,requested_model,streaming,started_at,status) VALUES(?,?,?,?,?,?,?,'pending')`,
      )
      .run(
        id,
        bounded(input.accountId, 'account', 2048),
        bounded(input.operationId, 'operation'),
        bounded(input.purpose, 'purpose', 80),
        bounded(input.requestedModel, 'model'),
        input.streaming ? 1 : 0,
        timestamp(input.startedAt ?? this.now()),
      );
    return id;
  }

  private apply(id: string, update: LedgerUsageUpdate): string | undefined {
    const row = this.db.prepare('SELECT * FROM usage_attempts WHERE id=?').get(id) as DbRow | undefined;
    if (!row) throw new Error('Usage attempt not found.');
    if (update.provider !== undefined && update.provider !== 'openrouter') {
      throw new Error('The usage provider namespace must be openrouter.');
    }
    const generation =
      update.generationId === undefined ? row.generation_id : bounded(update.generationId, 'generation', 256);
    const existingOwner = generation
      ? (this.db
          .prepare(
            `SELECT * FROM usage_attempts WHERE provider='openrouter' AND generation_id=? AND id<>? AND duplicate_of IS NULL ORDER BY seq ASC LIMIT 1`,
          )
          .get(generation, row.id) as DbRow | undefined)
      : undefined;
    if (existingOwner && existingOwner.account_id !== row.account_id) {
      throw new Error('Provider generation attribution conflicts with another account.');
    }
    const rawUsage = update.usage && typeof update.usage === 'object' ? update.usage : undefined;
    const incomingModel = update.actualModel === undefined ? null : bounded(update.actualModel, 'actual model');
    const incomingInput =
      update.inputTokens !== undefined
        ? count(update.inputTokens)
        : (count(rawUsage?.prompt_tokens) ?? count(rawUsage?.input_tokens));
    const incomingOutput =
      update.outputTokens !== undefined
        ? count(update.outputTokens)
        : (count(rawUsage?.completion_tokens) ?? count(rawUsage?.output_tokens));
    const incomingCost = resolveCostMicros(update, rawUsage?.cost, null);
    const http = update.httpStatus === undefined ? row.http_status : update.httpStatus;
    if (http !== null && (!Number.isInteger(http) || http < 100 || http > 599))
      throw new Error('Invalid usage HTTP status.');
    const receivedAt = timestamp(update.receivedAt ?? this.now());

    if (existingOwner) {
      const incomingHttp = update.httpStatus === undefined ? null : update.httpStatus;
      this.db
        .prepare(
          `UPDATE usage_attempts SET actual_model=?,cost_micros=?,received_at=?,input_tokens=?,output_tokens=?,http_status=? WHERE id=?`,
        )
        .run(
          incomingModel ?? existingOwner.actual_model ?? row.actual_model,
          incomingCost ?? existingOwner.cost_micros ?? row.cost_micros,
          receivedAt,
          incomingInput ?? existingOwner.input_tokens ?? row.input_tokens,
          incomingOutput ?? existingOwner.output_tokens ?? row.output_tokens,
          incomingHttp ?? existingOwner.http_status ?? row.http_status,
          existingOwner.id,
        );
      this.db
        .prepare(
          `UPDATE usage_attempts SET generation_id=?,duplicate_of=?,actual_model=?,cost_micros=NULL,received_at=?,input_tokens=NULL,output_tokens=NULL,http_status=? WHERE id=?`,
        )
        .run(generation, existingOwner.id, incomingModel ?? row.actual_model, receivedAt, http, row.id);
      return existingOwner.id as string;
    }

    const inputTokens = update.inputTokens !== undefined ? incomingInput : (incomingInput ?? row.input_tokens);
    const outputTokens = update.outputTokens !== undefined ? incomingOutput : (incomingOutput ?? row.output_tokens);
    const costMicros = resolveCostMicros(update, rawUsage?.cost, row.cost_micros);
    this.db
      .prepare(
        `UPDATE usage_attempts SET generation_id=?,duplicate_of=NULL,actual_model=?,cost_micros=?,received_at=?,input_tokens=?,output_tokens=?,http_status=? WHERE id=?`,
      )
      .run(
        generation,
        incomingModel ?? row.actual_model,
        costMicros,
        receivedAt,
        inputTokens,
        outputTokens,
        http,
        row.id,
      );
  }

  update(id: string, update: LedgerUsageUpdate): void {
    this.tx(() => this.apply(id, update));
  }

  finish(id: string, update: LedgerUsageUpdate & { status: Exclude<UsageStatus, 'pending'> }): void {
    if (!VALID_STATUSES.has(update.status)) throw new Error('Invalid usage completion status.');
    this.tx(() => {
      const duplicateOf = this.apply(id, update);
      const finishedAt = timestamp(this.now());
      this.db
        .prepare(
          `UPDATE usage_attempts SET status=CASE WHEN status='completed' THEN status ELSE ? END,finished_at=? WHERE id=?`,
        )
        .run(update.status, finishedAt, id);
      if (duplicateOf && update.status === 'completed') {
        this.db
          .prepare(`UPDATE usage_attempts SET status='completed',finished_at=COALESCE(finished_at,?) WHERE id=?`)
          .run(finishedAt, duplicateOf);
      }
    });
  }

  listUnpricedGenerations(
    limit = 25,
    nowMs = Date.now(),
    maxAttempts = 10,
  ): { id: string; generationId: string; reconcileAttempts: number }[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const safeMax = Math.max(1, Math.floor(maxAttempts));
    return (
      this.db
        .prepare(
          `SELECT id, generation_id, reconcile_attempts
           FROM usage_attempts
           WHERE generation_id IS NOT NULL AND cost_micros IS NULL AND duplicate_of IS NULL
             AND status <> 'pending' AND reconcile_attempts < ? AND reconcile_next_at <= ?
           ORDER BY reconcile_next_at ASC, seq ASC
           LIMIT ?`,
        )
        .all(safeMax, safeNow, safeLimit) as DbRow[]
    ).map(row => ({
      id: row.id as string,
      generationId: row.generation_id as string,
      reconcileAttempts: Number(row.reconcile_attempts ?? 0),
    }));
  }

  recordReconcileFailure(id: string, nextAtMs: number, attempts?: number): void {
    const safeNextAt = Number.isFinite(nextAtMs) ? Math.max(0, Math.floor(nextAtMs)) : 0;
    const safeAttempts = attempts === undefined ? null : Math.max(0, Math.floor(attempts));
    this.db
      .prepare(
        `UPDATE usage_attempts SET reconcile_attempts = COALESCE(?, reconcile_attempts + 1), reconcile_next_at = ? WHERE id = ? AND cost_micros IS NULL`,
      )
      .run(safeAttempts, safeNextAt, id);
  }

  private where(filter: UsageRange & { accountId?: string; purpose?: string }) {
    const clauses: string[] = [];
    const args: any[] = [];
    if (filter.accountId) clauses.push('account_id=?'), args.push(bounded(filter.accountId, 'account', 2048));
    if (filter.purpose) clauses.push('purpose=?'), args.push(bounded(filter.purpose, 'purpose', 80));
    if (filter.from) clauses.push('started_at>=?'), args.push(timestamp(filter.from));
    if (filter.to) clauses.push('started_at<?'), args.push(timestamp(filter.to));
    return { sql: clauses.length ? clauses.join(' AND ') : '1=1', args };
  }

  list(accountId: string, options: UsageRange & { limit?: number; cursor?: string; purpose?: string } = {}) {
    const { sql, args } = this.where({ ...options, accountId });
    let clause = sql;
    if (options.cursor !== undefined) {
      if (!/^\d+$/.test(options.cursor) || !Number.isSafeInteger(Number(options.cursor)))
        throw new Error('Invalid usage cursor.');
      clause += ' AND seq<?';
      args.push(Number(options.cursor));
    }
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM usage_attempts WHERE ${clause} ORDER BY seq DESC LIMIT ?`)
      .all(...args, limit + 1) as DbRow[];
    return {
      entries: rows.slice(0, limit).map(row => this.entry(row)),
      nextCursor: rows.length > limit ? String(rows[limit - 1].seq) : null,
    };
  }

  private summarize(filter: UsageRange & { accountId?: string; purpose?: string }): UsageSummary {
    const { sql, args } = this.where(filter);
    const canonicalSql = `${sql} AND duplicate_of IS NULL`;
    const overall = this.db
      .prepare(`SELECT ${TOTALS_SQL} FROM usage_attempts WHERE ${canonicalSql}`)
      .get(...args) as DbRow;
    const byModel = this.db
      .prepare(
        `SELECT actual_model, ${TOTALS_SQL} FROM usage_attempts WHERE ${canonicalSql} GROUP BY actual_model ORDER BY MIN(seq)`,
      )
      .all(...args) as DbRow[];
    const byDay = this.db
      .prepare(
        `SELECT substr(started_at, 1, 10) AS date, ${TOTALS_SQL} FROM usage_attempts WHERE ${canonicalSql} GROUP BY date ORDER BY MIN(seq)`,
      )
      .all(...args) as DbRow[];
    return {
      ...rowToTotals(overall),
      from: filter.from ? timestamp(filter.from) : null,
      to: filter.to ? timestamp(filter.to) : null,
      byModel: byModel.map(r => ({ actualModel: (r.actual_model as string | null) ?? null, ...rowToTotals(r) })),
      byDay: byDay.map(r => ({ date: String(r.date), ...rowToTotals(r) })),
    };
  }

  summary(accountId: string, range: UsageRange & { purpose?: string } = {}): UsageSummary {
    return this.summarize({ ...range, accountId });
  }

  globalSummary(range: UsageRange & { accountId?: string } = {}): UsageSummary {
    return this.summarize(range);
  }

  monthlyCosts(range: UsageRange) {
    const { sql, args } = this.where(range);
    return this.db
      .prepare(`SELECT substr(started_at,1,7) AS month, SUM(cost_micros) AS inference,
      COUNT(*)-COUNT(cost_micros) AS unknown FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL GROUP BY month`)
      .all(...args) as Array<{ month: string; inference: number | null; unknown: number }>;
  }

  costBreakdown(range: UsageRange & { accountId?: string } = {}) {
    const { sql, args } = this.where(range);
    const grouped = this.db
      .prepare(
        `SELECT purpose, ${TOTALS_SQL} FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL GROUP BY purpose ORDER BY c_s DESC`,
      )
      .all(...args) as DbRow[];
    const unpriced = this.db
      .prepare(`SELECT COUNT(*) AS total, COUNT(generation_id) AS tracked,
      COUNT(CASE WHEN generation_id IS NOT NULL AND reconcile_attempts>=10 THEN 1 END) AS exhausted
      FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL AND cost_micros IS NULL AND status<>'pending'`)
      .get(...args) as { total: number; tracked: number; exhausted: number };
    return { byPurpose: grouped.map(r => ({ purpose: String(r.purpose), ...rowToTotals(r) })), unpriced };
  }

  accountSpentMicros(accountId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_micros), 0) AS total FROM usage_attempts WHERE account_id=? AND cost_micros>0 AND duplicate_of IS NULL`,
      )
      .get(bounded(accountId, 'account', 2048)) as { total: number };
    return Number(row.total);
  }

  accountPurposeSummary(accountId: string, range: UsageRange = {}) {
    const { sql, args } = this.where({ ...range, accountId });
    const rows = this.db
      .prepare(
        `SELECT purpose, COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS out, COALESCE(SUM(CASE WHEN cost_micros>0 THEN cost_micros ELSE 0 END), 0) AS spent FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL GROUP BY purpose ORDER BY spent DESC, calls DESC`,
      )
      .all(...args) as DbRow[];
    const byPurpose = rows.map(r => ({
      purpose: String(r.purpose),
      calls: Number(r.calls),
      inputTokens: Number(r.inp),
      outputTokens: Number(r.out),
      spentMicros: Number(r.spent),
    }));
    return {
      totalSpentMicros: this.accountSpentMicros(accountId),
      periodSpentMicros: byPurpose.reduce((s, r) => s + r.spentMicros, 0),
      periodInputTokens: byPurpose.reduce((s, r) => s + r.inputTokens, 0),
      periodOutputTokens: byPurpose.reduce((s, r) => s + r.outputTokens, 0),
      periodCalls: byPurpose.reduce((s, r) => s + r.calls, 0),
      from: range.from ? timestamp(range.from) : null,
      to: range.to ? timestamp(range.to) : null,
      byPurpose,
    };
  }

  listAccountTotals() {
    const rows = this.db
      .prepare(
        `SELECT account_id, COUNT(*) AS attempts, COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS out, SUM(cost_micros) AS c_s, COUNT(cost_micros) AS c_k FROM usage_attempts WHERE duplicate_of IS NULL GROUP BY account_id ORDER BY account_id`,
      )
      .all() as DbRow[];
    const spentMap = new Map<string, number>();
    const accounts = rows.map(r => {
      const costSum = Number(r.c_k) > 0 && r.c_s != null ? Number(r.c_s) : null;
      const spentMicros = costSum !== null && costSum > 0 ? costSum : 0;
      spentMap.set(r.account_id, spentMicros);
      return {
        accountId: String(r.account_id),
        attempts: Number(r.attempts),
        inputTokens: Number(r.inp),
        outputTokens: Number(r.out),
        totalCostUsd: formatMicros(costSum),
        spentMicros,
      };
    });
    return { accounts, spentMap };
  }

  listRecent(options: UsageRange & { accountId?: string; limit?: number } = {}): UsageEntry[] {
    const { sql, args } = this.where(options);
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    return (
      this.db
        .prepare(`SELECT * FROM usage_attempts WHERE ${sql} ORDER BY seq DESC LIMIT ?`)
        .all(...args, limit) as DbRow[]
    ).map(row => this.entry(row));
  }

  close() {
    this.db.close();
  }
}
