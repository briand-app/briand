import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

import type {
  UsageStatus,
  UsageBegin,
  UsageUpdate,
  UsageEntry,
  UsageRange,
  UsageMetric,
  UsageTotals,
  UsageSummary,
} from '@briand/shared/usage';
export type {
  UsageStatus,
  UsageBegin,
  UsageUpdate,
  UsageEntry,
  UsageRange,
  UsageMetric,
  UsageTotals,
  UsageSummary,
} from '@briand/shared/usage';

type DbRow = Record<string, any>;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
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
const count = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const forbidden =
  /^(?:prompt|prompts|response|responses|query|queries|messages?|content|text|reasoning|choices|tools?|headers?|authorization|cookies?|api[_-]?key|secret|password|token)$/i;
const metadataStrings = new Set([
  'model',
  'provider',
  'provider_name',
  'finish_reason',
  'service_tier',
  'system_fingerprint',
  'upstream_id',
  'object',
  'created_at',
  'api_type',
  'native_finish_reason',
  'web_search_engine',
  'data_region',
  'request_id',
  'safety_stage',
]);
const decimalPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d{1,3})?$/i;
/** Keep the provider's decimal spelling when available. No price is inferred. */
function costDecimal(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 100 || !decimalPattern.test(value)) return null;
  const exponent = Number(value.split(/e/i)[1] || 0);
  if (Math.abs(exponent) > 100) return null;
  return value;
}
/** Only numeric statistics and explicitly named provider identifiers survive.
 * This function never stores model text, search queries, headers or raw errors. */
export function projectUsageMetadata(value: unknown, providerStats = false): Record<string, unknown> | null {
  if (!object(value)) return null;
  let fields = 0,
    nodes = 0;
  const visit = (input: unknown, depth: number, key: string): unknown => {
    if (++nodes > 512 || depth > 5) return undefined;
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'number') return Number.isFinite(input) ? input : undefined;
    if (typeof input === 'string') {
      if (/(?:^|_)(?:cost|discount|credits)(?:$|_)/i.test(key)) return costDecimal(input) ?? undefined;
      if (providerStats && metadataStrings.has(key) && input.length <= 200 && !/[\u0000-\u001f\u007f]/.test(input))
        return input;
      return undefined;
    }
    if (Array.isArray(input)) {
      const result: unknown[] = [];
      for (const item of input.slice(0, 32)) {
        if (nodes >= 512) break;
        result.push(visit(item, depth + 1, key) ?? null);
      }
      return result;
    }
    if (!object(input)) return undefined;
    const result: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(input)) {
      if (fields >= 160) break;
      if (
        name.length > 80 ||
        !/^\w[\w.-]*$/.test(name) ||
        forbidden.test(name) ||
        name === '__proto__' ||
        name === 'constructor' ||
        name === 'prototype' ||
        name === 'observed_response_usage'
      )
        continue;
      const projected = visit(item, depth + 1, name);
      if (projected !== undefined) {
        result[name] = projected;
        fields++;
      }
    }
    return result;
  };
  return visit(value, 0, '') as Record<string, unknown>;
}
function merge(left: Record<string, unknown> | null, right: Record<string, unknown> | null) {
  if (!right) return left;
  if (!left) return right;
  const result = { ...left };
  for (const [key, value] of Object.entries(right)) {
    if (value === null && result[key] != null) continue;
    result[key] = object(result[key]) && object(value) ? merge(result[key], value) : value;
  }
  return result;
}
function tokenFields(usage: Record<string, unknown> | null) {
  const input = count(usage?.prompt_tokens) ?? count(usage?.input_tokens);
  const output = count(usage?.completion_tokens) ?? count(usage?.output_tokens);
  const promptDetails = object(usage?.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const inputDetails = object(usage?.input_tokens_details) ? usage.input_tokens_details : {};
  const completionDetails = object(usage?.completion_tokens_details) ? usage.completion_tokens_details : {};
  const outputDetails = object(usage?.output_tokens_details) ? usage.output_tokens_details : {};
  const cached = count(promptDetails.cached_tokens) ?? count(inputDetails.cached_tokens);
  const reasoning = count(completionDetails.reasoning_tokens) ?? count(outputDetails.reasoning_tokens);
  return {
    input,
    output,
    cached,
    nonCached: input !== null && cached !== null && cached <= input ? input - cached : null,
    reasoning,
  };
}
/** Generation lookups may describe one inner call while a response reports
 * aggregate usage. Keep observed counters; use lookup counters only for gaps. */
function missingUsageFields(observed: Record<string, unknown> | null, fresh: Record<string, unknown> | null) {
  if (!fresh) return null;
  const result = structuredClone(fresh);
  const known = tokenFields(observed);
  if (known.input !== null) {
    delete result.prompt_tokens;
    delete result.input_tokens;
  }
  if (known.output !== null) {
    delete result.completion_tokens;
    delete result.output_tokens;
  }
  const remove = (parents: string[], field: string) => {
    for (const parent of parents) if (object(result[parent])) delete result[parent][field];
  };
  if (known.cached !== null) remove(['prompt_tokens_details', 'input_tokens_details'], 'cached_tokens');
  if (known.reasoning !== null) remove(['completion_tokens_details', 'output_tokens_details'], 'reasoning_tokens');
  return result;
}
function decimalParts(value: string): { coefficient: bigint; scale: number } {
  const [mantissa, exponentText = '0'] = value.toLowerCase().split('e');
  const fraction = mantissa.split('.')[1]?.length || 0;
  let coefficient = BigInt(mantissa.replace('.', ''));
  let scale = fraction - Number(exponentText);
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { coefficient, scale };
}
/** Exact decimal addition of the values reported by the provider. */
export function sumReportedCosts(values: readonly string[]): string | null {
  if (!values.length) return null;
  const parsed = values.map(decimalParts);
  const scale = Math.max(...parsed.map(value => value.scale));
  const sum = parsed.reduce((total, value) => total + value.coefficient * 10n ** BigInt(scale - value.scale), 0n);
  const sign = sum < 0n ? '-' : '';
  const digits = (sum < 0n ? -sum : sum).toString().padStart(scale + 1, '0');
  if (!scale) return sign + digits;
  return (sign + digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
}
type SummaryEntry = Pick<
  UsageEntry,
  | 'actualModel'
  | 'startedAt'
  | 'status'
  | 'reportedCostDecimal'
  | 'inputTokens'
  | 'outputTokens'
  | 'cachedInputTokens'
  | 'nonCachedInputTokens'
  | 'reasoningTokens'
>;
function metric(
  entries: SummaryEntry[],
  key: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'nonCachedInputTokens' | 'reasoningTokens',
): UsageMetric {
  const known = entries.filter(entry => entry[key] !== null);
  return {
    total: known.length ? known.reduce((sum, entry) => sum + BigInt(entry[key]!), 0n).toString() : null,
    knownAttempts: known.length,
    unknownAttempts: entries.length - known.length,
  };
}
function totals(entries: SummaryEntry[]): UsageTotals {
  const costs = entries.flatMap(entry => (entry.reportedCostDecimal === null ? [] : [entry.reportedCostDecimal]));
  const statuses: Record<UsageStatus, number> = { pending: 0, completed: 0, failed: 0, cancelled: 0, unknown: 0 };
  for (const entry of entries) statuses[entry.status]++;
  return {
    attempts: entries.length,
    inputTokens: metric(entries, 'inputTokens'),
    outputTokens: metric(entries, 'outputTokens'),
    cachedInputTokens: metric(entries, 'cachedInputTokens'),
    nonCachedInputTokens: metric(entries, 'nonCachedInputTokens'),
    reasoningTokens: metric(entries, 'reasoningTokens'),
    providerReportedCost: {
      total: sumReportedCosts(costs),
      knownAttempts: costs.length,
      unknownAttempts: entries.length - costs.length,
    },
    statuses,
  };
}

/** One application instance owns this file. It contains accounting metadata only;
 * conversations, prompts, queries and outputs remain in browser-owned DWNs. */
export class UsageLedger {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  constructor(options: { path: string; now?: () => string }) {
    this.now = options.now ?? (() => new Date().toISOString());
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(options.path);
    if (options.path !== ':memory:') chmodSync(options.path, 0o600);
    const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    if (version.user_version > 1) {
      this.db.close();
      throw new Error('The usage ledger schema is newer than this application.');
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS usage_attempts(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,account_id TEXT NOT NULL,operation_id TEXT NOT NULL,purpose TEXT NOT NULL,
    requested_model TEXT NOT NULL,actual_model TEXT,provider TEXT NOT NULL DEFAULT 'openrouter',streaming INTEGER NOT NULL,
    started_at TEXT NOT NULL,received_at TEXT,finished_at TEXT,status TEXT NOT NULL CHECK(status IN('pending','completed','failed','cancelled','unknown')),
    generation_id TEXT,observed_generation_id TEXT,duplicate_of TEXT REFERENCES usage_attempts(id),usage_json TEXT,provider_stats_json TEXT,
    reported_cost_decimal TEXT,cost_source TEXT,input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,noncached_input_tokens INTEGER,reasoning_tokens INTEGER,http_status INTEGER,
    reconciliation TEXT NOT NULL DEFAULT 'none',next_reconcile_at TEXT,reconcile_attempts INTEGER NOT NULL DEFAULT 0,last_reconcile_error TEXT
   ) STRICT;
   CREATE UNIQUE INDEX IF NOT EXISTS usage_generation ON usage_attempts(provider,generation_id) WHERE generation_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS usage_account_date ON usage_attempts(account_id,started_at,seq);
   CREATE INDEX IF NOT EXISTS usage_account_cost ON usage_attempts(account_id,duplicate_of,reported_cost_decimal);
   CREATE INDEX IF NOT EXISTS usage_reconciliation ON usage_attempts(reconciliation,next_reconcile_at);
   PRAGMA user_version=1;`);
    // A previous process cannot still own work in this single-instance design.
    // Unknown outcomes stay unknown, rather than being recorded as free calls.
    this.db
      .prepare(
        `UPDATE usage_attempts SET status='unknown',reconciliation=CASE WHEN generation_id IS NOT NULL THEN 'pending' ELSE reconciliation END,next_reconcile_at=CASE WHEN generation_id IS NOT NULL THEN ? ELSE next_reconcile_at END WHERE status='pending'`,
      )
      .run(timestamp(this.now()));
  }
  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private row(id: string): DbRow {
    const row = this.db.prepare('SELECT * FROM usage_attempts WHERE id=?').get(id) as DbRow | undefined;
    if (!row) throw new Error('Usage attempt not found.');
    return row;
  }
  private entry(row: DbRow): UsageEntry {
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
      generationId: row.generation_id ?? row.observed_generation_id,
      duplicateOf: row.duplicate_of,
      usage: row.usage_json ? JSON.parse(row.usage_json) : null,
      providerStats: row.provider_stats_json ? JSON.parse(row.provider_stats_json) : null,
      reportedCostDecimal: row.reported_cost_decimal,
      costSource: row.cost_source,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cachedInputTokens: row.cached_input_tokens,
      nonCachedInputTokens: row.noncached_input_tokens,
      reasoningTokens: row.reasoning_tokens,
      httpStatus: row.http_status,
      reconciliation: row.reconciliation,
      reconcileAttempts: row.reconcile_attempts,
      lastReconcileError: row.last_reconcile_error,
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
  private apply(id: string, update: UsageUpdate, authoritative = false): string {
    let row = this.row(id);
    const original = row;
    if (row.duplicate_of) row = this.row(row.duplicate_of);
    if (update.provider !== undefined && update.provider !== 'openrouter')
      throw new Error(
        'The usage provider namespace must be openrouter; put routed providers in providerStats.provider_name.',
      );
    const provider = 'openrouter';
    const generation =
      update.generationId === undefined ? row.generation_id : bounded(update.generationId, 'generation', 256);
    if (generation) {
      const canonical = this.db
        .prepare('SELECT * FROM usage_attempts WHERE provider=? AND generation_id=? AND id<>?')
        .get(provider, generation, row.id) as DbRow | undefined;
      if (canonical) {
        if (canonical.account_id !== row.account_id)
          throw new Error('Provider generation attribution conflicts with another account.');
        this.db
          .prepare(
            "UPDATE usage_attempts SET duplicate_of=?,generation_id=NULL,observed_generation_id=?,reconciliation='none',next_reconcile_at=NULL WHERE id=?",
          )
          .run(canonical.id, generation, row.id);
        row = canonical;
      }
    }
    const protectedFinal = row.reconciliation === 'reconciled' && !authoritative;
    const freshUsage = protectedFinal ? null : projectUsageMetadata(update.usage);
    const freshStats = protectedFinal ? null : projectUsageMetadata(update.providerStats, true);
    const transferredUsage =
      !protectedFinal && original.id !== row.id && original.usage_json ? JSON.parse(original.usage_json) : null;
    const transferredStats =
      !protectedFinal && original.id !== row.id && original.provider_stats_json
        ? JSON.parse(original.provider_stats_json)
        : null;
    const storedUsage = row.usage_json ? JSON.parse(row.usage_json) : null;
    const storedStats = row.provider_stats_json ? JSON.parse(row.provider_stats_json) : null;
    const observedUsage = merge(storedUsage, transferredUsage);
    const usage = authoritative
      ? merge(missingUsageFields(observedUsage, freshUsage), observedUsage)
      : merge(observedUsage, freshUsage);
    let stats = merge(merge(storedStats, transferredStats), freshStats);
    const hasSnapshot = storedStats !== null && Object.hasOwn(storedStats, 'observed_response_usage');
    // The source is already sanitized and bounded. Re-projecting it after nesting
    // would silently truncate fields at the projection's depth/node boundary.
    if (authoritative || hasSnapshot)
      stats = { ...stats, observed_response_usage: hasSnapshot ? storedStats.observed_response_usage : storedUsage };
    let cost = row.reported_cost_decimal as string | null;
    let costSource = row.cost_source as string | null;
    if (!protectedFinal) {
      if (update.reportedCostDecimal !== undefined) {
        const exact = costDecimal(update.reportedCostDecimal);
        if (exact === null) throw new Error('Invalid reported provider cost.');
        cost = exact;
        costSource = 'reported-decimal';
      } else {
        const candidate = freshStats?.total_cost ?? freshUsage?.cost;
        if (typeof candidate === 'number' && Number.isFinite(candidate)) {
          cost = String(candidate);
          costSource = 'reported-number';
        } else if (typeof candidate === 'string' && costDecimal(candidate) !== null) {
          cost = candidate;
          costSource = 'reported-decimal';
        } else if (cost === null && original.id !== row.id && original.reported_cost_decimal !== null) {
          cost = original.reported_cost_decimal;
          costSource = original.cost_source;
        }
      }
    }
    const tokens = tokenFields(usage);
    const received = timestamp(update.receivedAt ?? this.now());
    const http = update.httpStatus === undefined ? row.http_status : update.httpStatus;
    if (http !== null && (!Number.isInteger(http) || http < 100 || http > 599))
      throw new Error('Invalid usage HTTP status.');
    this.db
      .prepare(
        `UPDATE usage_attempts SET generation_id=?,observed_generation_id=?,provider=?,actual_model=?,usage_json=?,provider_stats_json=?,reported_cost_decimal=?,cost_source=?,received_at=?,input_tokens=?,output_tokens=?,cached_input_tokens=?,noncached_input_tokens=?,reasoning_tokens=?,http_status=? WHERE id=?`,
      )
      .run(
        generation,
        generation,
        provider,
        update.actualModel === undefined ? row.actual_model : bounded(update.actualModel, 'actual model'),
        usage === null ? null : JSON.stringify(usage),
        stats === null ? null : JSON.stringify(stats),
        cost,
        costSource,
        received,
        tokens.input,
        tokens.output,
        tokens.cached,
        tokens.nonCached,
        tokens.reasoning,
        http,
        row.id,
      );
    return row.id;
  }
  update(id: string, update: UsageUpdate): void {
    this.transaction(() => {
      this.apply(id, update);
    });
  }
  finish(id: string, update: UsageUpdate & { status: Exclude<UsageStatus, 'pending'> }): void {
    if (!['completed', 'failed', 'cancelled', 'unknown'].includes(update.status))
      throw new Error('Invalid usage completion status.');
    this.transaction(() => {
      const canonicalId = this.apply(id, update);
      const row = this.row(canonicalId);
      const time = timestamp(this.now());
      const reconcile = row.generation_id !== null;
      this.db
        .prepare(
          `UPDATE usage_attempts SET status=CASE WHEN status='completed' THEN status ELSE ? END,finished_at=?,reconciliation=CASE WHEN reconciliation='reconciled' THEN reconciliation ELSE ? END,next_reconcile_at=? WHERE id=?`,
        )
        .run(update.status, time, reconcile ? 'pending' : 'none', reconcile ? time : null, canonicalId);
      if (id !== canonicalId)
        this.db.prepare('UPDATE usage_attempts SET status=?,finished_at=? WHERE id=?').run(update.status, time, id);
    });
  }
  listPendingReconciliation(limit = 25, now = this.now()) {
    return (
      this.db
        .prepare(
          `SELECT * FROM usage_attempts WHERE duplicate_of IS NULL AND generation_id IS NOT NULL AND reconciliation='pending' AND status<>'pending' AND next_reconcile_at<=? ORDER BY next_reconcile_at,seq LIMIT ?`,
        )
        .all(timestamp(now), Math.max(1, Math.min(100, Math.floor(limit)))) as DbRow[]
    ).map(row => ({
      id: row.id,
      generationId: row.generation_id as string,
      startedAt: row.started_at as string,
      reconcileAttempts: row.reconcile_attempts as number,
      accountId: row.account_id as string,
      operationId: row.operation_id as string,
    }));
  }
  markReconciled(id: string, update: UsageUpdate): void {
    this.transaction(() => {
      const canonical = this.apply(id, update, true);
      this.db
        .prepare(
          `UPDATE usage_attempts SET reconciliation='reconciled',next_reconcile_at=NULL,last_reconcile_error=NULL WHERE id=?`,
        )
        .run(canonical);
    });
  }
  deferReconciliation(id: string, nextAttemptAt: string | null, errorCode: string): void {
    const code = bounded(errorCode, 'reconciliation code', 80);
    if (!/^[a-zA-Z0-9_-]+$/.test(code)) throw new Error('Invalid reconciliation error code.');
    const row = this.row(id);
    const canonical = row.duplicate_of || id;
    this.db
      .prepare(
        'UPDATE usage_attempts SET reconciliation=?,next_reconcile_at=?,reconcile_attempts=reconcile_attempts+1,last_reconcile_error=? WHERE id=?',
      )
      .run(
        nextAttemptAt === null ? 'unavailable' : 'pending',
        nextAttemptAt === null ? null : timestamp(nextAttemptAt),
        code,
        canonical,
      );
  }
  private range(accountId: string, range: UsageRange & { purpose?: string }) {
    const args: any[] = [bounded(accountId, 'account', 2048)];
    let sql = 'account_id=?';
    if (range.purpose) {
      sql += ' AND purpose=?';
      args.push(bounded(range.purpose, 'purpose', 80));
    }
    if (range.from) {
      sql += ' AND started_at>=?';
      args.push(timestamp(range.from));
    }
    if (range.to) {
      sql += ' AND started_at<?';
      args.push(timestamp(range.to));
    }
    return { sql, args };
  }
  list(accountId: string, options: UsageRange & { limit?: number; cursor?: string; purpose?: string } = {}) {
    const { sql, args } = this.range(accountId, options);
    let clause = sql;
    if (options.purpose) clause += ' AND duplicate_of IS NULL';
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
  summary(accountId: string, range: UsageRange & { purpose?: string } = {}): UsageSummary {
    const { sql, args } = this.range(accountId, range);
    const entries = (
      this.db
        .prepare(
          `SELECT actual_model,started_at,status,reported_cost_decimal,input_tokens,output_tokens,cached_input_tokens,noncached_input_tokens,reasoning_tokens FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL ORDER BY seq`,
        )
        .all(...args) as DbRow[]
    ).map(
      row =>
        ({
          actualModel: row.actual_model,
          startedAt: row.started_at,
          status: row.status,
          reportedCostDecimal: row.reported_cost_decimal,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cachedInputTokens: row.cached_input_tokens,
          nonCachedInputTokens: row.noncached_input_tokens,
          reasoningTokens: row.reasoning_tokens,
        }) as SummaryEntry,
    );
    const models = new Map<string | null, SummaryEntry[]>(),
      days = new Map<string, SummaryEntry[]>();
    for (const entry of entries) {
      let model = models.get(entry.actualModel);
      if (!model) models.set(entry.actualModel, (model = []));
      model.push(entry);
      const day = entry.startedAt.slice(0, 10);
      let daily = days.get(day);
      if (!daily) days.set(day, (daily = []));
      daily.push(entry);
    }
    return {
      ...totals(entries),
      from: range.from ? timestamp(range.from) : null,
      to: range.to ? timestamp(range.to) : null,
      byModel: [...models].map(([actualModel, rows]) => ({ actualModel, ...totals(rows) })),
      byDay: [...days].map(([date, rows]) => ({ date, ...totals(rows) })),
    };
  }
  accountSpentMicros(accountId: string): number {
    const rows = this.db
      .prepare(
        `SELECT reported_cost_decimal FROM usage_attempts WHERE account_id=? AND duplicate_of IS NULL AND reported_cost_decimal IS NOT NULL`,
      )
      .all(bounded(accountId, 'account', 2048)) as Array<{ reported_cost_decimal: string }>;
    const sum = sumReportedCosts(rows.map(r => r.reported_cost_decimal));
    if (!sum) return 0;
    const n = Number(sum);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : 0;
  }
  accountPurposeSummary(accountId: string, range: { from?: string; to?: string } = {}) {
    const totalSpentMicros = this.accountSpentMicros(accountId);
    const { sql, args } = this.range(accountId, range);
    const rows = this.db
      .prepare(
        `SELECT purpose,reported_cost_decimal,input_tokens,output_tokens FROM usage_attempts WHERE ${sql} AND duplicate_of IS NULL ORDER BY seq`,
      )
      .all(...args) as Array<{
      purpose: string;
      reported_cost_decimal: string | null;
      input_tokens: number | null;
      output_tokens: number | null;
    }>;
    const byPurpose = new Map<string, { calls: number; inputTokens: number; outputTokens: number; costs: string[] }>();
    let periodInputTokens = 0,
      periodOutputTokens = 0;
    const periodCosts: string[] = [];
    for (const row of rows) {
      let bucket = byPurpose.get(row.purpose);
      if (!bucket) byPurpose.set(row.purpose, (bucket = { calls: 0, inputTokens: 0, outputTokens: 0, costs: [] }));
      bucket.calls++;
      const inp = typeof row.input_tokens === 'number' && Number.isFinite(row.input_tokens) ? row.input_tokens : 0;
      const out = typeof row.output_tokens === 'number' && Number.isFinite(row.output_tokens) ? row.output_tokens : 0;
      bucket.inputTokens += inp;
      bucket.outputTokens += out;
      periodInputTokens += inp;
      periodOutputTokens += out;
      if (row.reported_cost_decimal) {
        bucket.costs.push(row.reported_cost_decimal);
        periodCosts.push(row.reported_cost_decimal);
      }
    }
    const toMicros = (decimals: string[]) => {
      const s = sumReportedCosts(decimals);
      if (!s) return 0;
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : 0;
    };
    return {
      totalSpentMicros,
      periodSpentMicros: toMicros(periodCosts),
      periodInputTokens,
      periodOutputTokens,
      periodCalls: rows.length,
      from: range.from ? timestamp(range.from) : null,
      to: range.to ? timestamp(range.to) : null,
      byPurpose: [...byPurpose]
        .map(([purpose, b]) => ({
          purpose,
          calls: b.calls,
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          spentMicros: toMicros(b.costs),
        }))
        .sort((a, b) => b.spentMicros - a.spentMicros || b.calls - a.calls),
    };
  }
  listAccountTotals() {
    const rows = this.db
      .prepare(
        `SELECT account_id, COUNT(*) AS attempts, COALESCE(SUM(input_tokens),0) AS input_tokens, COALESCE(SUM(output_tokens),0) AS output_tokens FROM usage_attempts WHERE duplicate_of IS NULL GROUP BY account_id ORDER BY account_id`,
      )
      .all() as Array<{ account_id: string; attempts: number; input_tokens: number; output_tokens: number }>;
    const spentMap = new Map<string, number>();
    const result = rows.map(r => {
      const costRows = this.db
        .prepare(
          `SELECT reported_cost_decimal FROM usage_attempts WHERE account_id=? AND duplicate_of IS NULL AND reported_cost_decimal IS NOT NULL`,
        )
        .all(r.account_id) as Array<{ reported_cost_decimal: string }>;
      const totalCostUsd = sumReportedCosts(costRows.map(c => c.reported_cost_decimal));
      const n = totalCostUsd ? Number(totalCostUsd) : 0;
      const spentMicros = Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000) : 0;
      spentMap.set(r.account_id, spentMicros);
      return {
        accountId: r.account_id,
        attempts: Number(r.attempts),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
        totalCostUsd,
        spentMicros,
      };
    });
    return { accounts: result, spentMap };
  }
  globalSummary(range: UsageRange & { accountId?: string } = {}): UsageSummary {
    const args: any[] = [];
    const clauses = ['duplicate_of IS NULL'];
    if (range.accountId) {
      clauses.push('account_id=?');
      args.push(bounded(range.accountId, 'account', 2048));
    }
    if (range.from) {
      clauses.push('started_at>=?');
      args.push(timestamp(range.from));
    }
    if (range.to) {
      clauses.push('started_at<?');
      args.push(timestamp(range.to));
    }
    const entries = (
      this.db
        .prepare(
          `SELECT actual_model,started_at,status,reported_cost_decimal,input_tokens,output_tokens,cached_input_tokens,noncached_input_tokens,reasoning_tokens FROM usage_attempts WHERE ${clauses.join(' AND ')} ORDER BY seq`,
        )
        .all(...args) as DbRow[]
    ).map(
      row =>
        ({
          actualModel: row.actual_model,
          startedAt: row.started_at,
          status: row.status,
          reportedCostDecimal: row.reported_cost_decimal,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          cachedInputTokens: row.cached_input_tokens,
          nonCachedInputTokens: row.noncached_input_tokens,
          reasoningTokens: row.reasoning_tokens,
        }) as SummaryEntry,
    );
    const models = new Map<string | null, SummaryEntry[]>(),
      days = new Map<string, SummaryEntry[]>();
    for (const entry of entries) {
      let model = models.get(entry.actualModel);
      if (!model) models.set(entry.actualModel, (model = []));
      model.push(entry);
      const day = entry.startedAt.slice(0, 10);
      let daily = days.get(day);
      if (!daily) days.set(day, (daily = []));
      daily.push(entry);
    }
    return {
      ...totals(entries),
      from: range.from ? timestamp(range.from) : null,
      to: range.to ? timestamp(range.to) : null,
      byModel: [...models].map(([actualModel, rows]) => ({ actualModel, ...totals(rows) })),
      byDay: [...days].map(([date, rows]) => ({ date, ...totals(rows) })),
    };
  }
  listRecent(options: UsageRange & { accountId?: string; limit?: number } = {}): UsageEntry[] {
    const args: any[] = [];
    const clauses = ['duplicate_of IS NULL'];
    if (options.accountId) {
      clauses.push('account_id=?');
      args.push(bounded(options.accountId, 'account', 2048));
    }
    if (options.from) {
      clauses.push('started_at>=?');
      args.push(timestamp(options.from));
    }
    if (options.to) {
      clauses.push('started_at<?');
      args.push(timestamp(options.to));
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM usage_attempts WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...args, limit) as DbRow[];
    return rows.map(row => this.entry(row));
  }
  close() {
    this.db.close();
  }
}
