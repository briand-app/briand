import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { BriandUnit, VerifiedBriandToken } from './blind-token-verifier.js';

const MS_PER_DAY = 86_400_000;
const MICROS_PER_USD = 1_000_000;

export class EntitlementError extends Error {
  constructor(
    message: string,
    public readonly status = 402,
    public readonly code = 'ENTITLEMENT_REQUIRED',
  ) {
    super(message);
    this.name = 'EntitlementError';
  }
}

export interface EntitlementGrantRecord {
  grantId: string;
  accountId: string;
  kind: 'vm-seat' | 'llm-credit' | 'admin-adjustment';
  unit: string;
  amount: number;
  source: 'blind-token' | 'admin';
  createdAt: string;
}

export interface AccountEntitlementStatus {
  accountId: string;
  suspended: boolean;
  vmSeatExpiresAt: string | null;
  vmSeatActive: boolean;
  llmGrantedMicros: number;
  llmSpentMicros: number;
  llmRemainingMicros: number;
  entitlementsEnforced: boolean;
  notes: string | null;
  updatedAt: string;
  grants?: EntitlementGrantRecord[];
}

export function coarsenIsoToUtcDay(nowMs: number = Date.now()): string {
  return new Date(Math.floor(nowMs / MS_PER_DAY) * MS_PER_DAY).toISOString();
}

export function coarsenEndOfUtcDay(nowMs: number = Date.now()): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 0)).toISOString();
}

export function decimalUsdToMicros(decimalStr: string | null | undefined): number {
  if (!decimalStr) return 0;
  const parsed = Number(decimalStr);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed * MICROS_PER_USD);
}

export class EntitlementLedger {
  private static readonly RESERVATION_TTL_MS = 10 * 60_000;
  private static readonly REDEEM_RECEIPT_TTL_MS = 15 * 60_000;
  private static readonly DEFAULT_RESERVE_MICROS = 25_000;
  readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly defaultEnforced: boolean;
  private readonly llmReservations = new Map<string, { accountId: string; micros: number; expiresAt: number }>();

  constructor(options: { path: string; defaultEnforced?: boolean; now?: () => number }) {
    if (options.path !== ':memory:') {
      mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(options.path);
    if (options.path !== ':memory:') {
      try {
        chmodSync(options.path, 0o600);
      } catch {
        /* best-effort on non-POSIX filesystems */
      }
    }
    this.now = options.now ?? Date.now;
    this.defaultEnforced = options.defaultEnforced ?? false;

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS blind_nullifiers (
        kid TEXT NOT NULL,
        nullifier TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (kid, nullifier)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS account_entitlements (
        account_id TEXT PRIMARY KEY,
        vm_seat_expires_at TEXT,
        llm_granted_micros INTEGER NOT NULL DEFAULT 0,
        suspended INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS entitlement_grants (
        grant_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        unit TEXT NOT NULL,
        amount INTEGER NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_entitlement_grants_account
        ON entitlement_grants(account_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS gateway_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS redeem_receipts (
        batch_hash TEXT PRIMARY KEY,
        added_vm_days INTEGER NOT NULL,
        added_llm_micros INTEGER NOT NULL,
        vm_seat_expires_at TEXT,
        llm_granted_micros INTEGER NOT NULL,
        expires_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = work();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  isEnforcementEnabled(): boolean {
    const row = this.db
      .prepare(`SELECT value FROM gateway_settings WHERE key = 'entitlements_enforced'`)
      .get() as { value: string } | undefined;
    if (!row) {
      return this.defaultEnforced;
    }
    return row.value === 'true';
  }

  setEnforcementEnabled(enabled: boolean): boolean {
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO gateway_settings (key, value, updated_at) VALUES ('entitlements_enforced', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(enabled ? 'true' : 'false', nowIso);
    return enabled;
  }

  private getOrCreateRow(accountId: string) {
    const existing = this.db
      .prepare(`SELECT * FROM account_entitlements WHERE account_id = ?`)
      .get(accountId) as {
      account_id: string;
      vm_seat_expires_at: string | null;
      llm_granted_micros: number;
      suspended: number;
      notes: string | null;
      updated_at: string;
    } | undefined;
    if (existing) return existing;
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO account_entitlements (account_id, vm_seat_expires_at, llm_granted_micros, suspended, notes, updated_at)
         VALUES (?, NULL, 0, 0, NULL, ?)`,
      )
      .run(accountId, nowIso);
    return {
      account_id: accountId,
      vm_seat_expires_at: null,
      llm_granted_micros: 0,
      suspended: 0,
      notes: null,
      updated_at: nowIso,
    };
  }

  redeemVerifiedTokens(
    accountId: string,
    tokens: readonly VerifiedBriandToken[],
  ): { addedVmDays: number; addedLlmMicros: number; vmSeatExpiresAt: string | null; llmGrantedMicros: number } {
    if (!accountId || tokens.length === 0) {
      throw new EntitlementError('Account ID and verified tokens are required.', 400, 'INVALID_REDEEM');
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const dayIso = coarsenIsoToUtcDay(nowMs);
    const batchFingerprint = tokens
      .map(t => `${t.kid}:${t.nullifier}`)
      .sort()
      .join(',');
    const batchHash = createHash('sha256').update(`${accountId}\0${batchFingerprint}`).digest('hex');

    return this.transaction(() => {
      // Purge expired nullifiers and short-lived idempotency receipts opportunistically.
      this.db.prepare(`DELETE FROM blind_nullifiers WHERE expires_at <= ?`).run(nowIso);
      this.db.prepare(`DELETE FROM redeem_receipts WHERE expires_at <= ?`).run(nowIso);

      // Idempotent replay for the exact same authenticated account and token batch (e.g. lost HTTP reply).
      const priorReceipt = this.db
        .prepare(
          `SELECT added_vm_days, added_llm_micros, vm_seat_expires_at, llm_granted_micros
           FROM redeem_receipts WHERE batch_hash = ? AND expires_at > ? LIMIT 1`,
        )
        .get(batchHash, nowIso) as {
        added_vm_days: number;
        added_llm_micros: number;
        vm_seat_expires_at: string | null;
        llm_granted_micros: number;
      } | undefined;
      if (priorReceipt) {
        return {
          addedVmDays: Number(priorReceipt.added_vm_days),
          addedLlmMicros: Number(priorReceipt.added_llm_micros),
          vmSeatExpiresAt: priorReceipt.vm_seat_expires_at,
          llmGrantedMicros: Number(priorReceipt.llm_granted_micros),
        };
      }

      for (const t of tokens) {
        const existing = this.db
          .prepare(`SELECT 1 FROM blind_nullifiers WHERE kid = ? AND nullifier = ? LIMIT 1`)
          .get(t.kid, t.nullifier);
        if (existing) {
          throw new EntitlementError(
            `Blind token for ${t.kid} has already been redeemed.`,
            409,
            'TOKEN_ALREADY_SPENT',
          );
        }
      }

      for (const t of tokens) {
        this.db
          .prepare(`INSERT INTO blind_nullifiers (kid, nullifier, expires_at) VALUES (?, ?, ?)`)
          .run(t.kid, t.nullifier, t.redeemBefore);
      }

      const row = this.getOrCreateRow(accountId);
      let seatAnchorMs = row.vm_seat_expires_at ? Date.parse(row.vm_seat_expires_at) : 0;
      if (!Number.isFinite(seatAnchorMs) || seatAnchorMs < nowMs) {
        seatAnchorMs = nowMs;
      }

      let addedVmDays = 0;
      let addedLlmMicros = 0;

      const grantSummary: Array<{ kind: 'vm-seat' | 'llm-credit'; unit: BriandUnit; amount: number }> = [];
      for (const t of tokens) {
        if (t.unit === 'vm-seat-30d') {
          seatAnchorMs += 30 * MS_PER_DAY;
          addedVmDays += 30;
          grantSummary.push({ kind: 'vm-seat', unit: t.unit, amount: 30 });
        } else if (t.unit === 'llm-usd1') {
          addedLlmMicros += 1_000_000;
          grantSummary.push({ kind: 'llm-credit', unit: t.unit, amount: 1_000_000 });
        } else if (t.unit === 'llm-usd5') {
          addedLlmMicros += 5_000_000;
          grantSummary.push({ kind: 'llm-credit', unit: t.unit, amount: 5_000_000 });
        }
      }

      const nextSeatIso = addedVmDays > 0 ? coarsenEndOfUtcDay(seatAnchorMs) : row.vm_seat_expires_at;
      const nextMicros = Number(row.llm_granted_micros) + addedLlmMicros;

      this.db
        .prepare(
          `UPDATE account_entitlements SET vm_seat_expires_at = ?, llm_granted_micros = ?, updated_at = ? WHERE account_id = ?`,
        )
        .run(nextSeatIso, nextMicros, dayIso, accountId);

      for (const g of grantSummary) {
        this.db
          .prepare(
            `INSERT INTO entitlement_grants (grant_id, account_id, kind, unit, amount, source, created_at)
             VALUES (?, ?, ?, ?, ?, 'blind-token', ?)`,
          )
          .run(randomUUID(), accountId, g.kind, g.unit, g.amount, dayIso);
      }

      // Retain the one-way batch receipt for the lifetime of the spent blind nullifiers (at least 15m)
      // so lost-reply retries recover cleanly even after 15+ minutes or tab restarts, while remaining
      // bound to the exact authenticated accountId + token batch hash.
      let receiptExpiresMs = nowMs + EntitlementLedger.REDEEM_RECEIPT_TTL_MS;
      for (const t of tokens) {
        const tokenExpiryMs = Date.parse(t.redeemBefore);
        if (Number.isFinite(tokenExpiryMs) && tokenExpiryMs > receiptExpiresMs) {
          receiptExpiresMs = tokenExpiryMs;
        }
      }
      const receiptExpiresAt = new Date(receiptExpiresMs).toISOString();
      this.db
        .prepare(
          `INSERT INTO redeem_receipts (batch_hash, added_vm_days, added_llm_micros, vm_seat_expires_at, llm_granted_micros, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(batch_hash) DO UPDATE SET
             added_vm_days = excluded.added_vm_days,
             added_llm_micros = excluded.added_llm_micros,
             vm_seat_expires_at = excluded.vm_seat_expires_at,
             llm_granted_micros = excluded.llm_granted_micros,
             expires_at = excluded.expires_at`,
        )
        .run(batchHash, addedVmDays, addedLlmMicros, nextSeatIso, nextMicros, receiptExpiresAt);

      return {
        addedVmDays,
        addedLlmMicros,
        vmSeatExpiresAt: nextSeatIso,
        llmGrantedMicros: nextMicros,
      };
    });
  }

  adminAdjustAccount(
    accountId: string,
    input: {
      vmSeatDays?: number;
      llmUsdCents?: number;
      suspended?: boolean;
      notes?: string | null;
    },
  ): AccountEntitlementStatus {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    this.transaction(() => {
      const row = this.getOrCreateRow(accountId);
      let nextSeatIso = row.vm_seat_expires_at;

      if (typeof input.vmSeatDays === 'number' && Number.isFinite(input.vmSeatDays) && input.vmSeatDays !== 0) {
        let baseMs = row.vm_seat_expires_at ? Date.parse(row.vm_seat_expires_at) : nowMs;
        if (!Number.isFinite(baseMs) || (input.vmSeatDays > 0 && baseMs < nowMs)) {
          baseMs = nowMs;
        }
        const shiftedMs = baseMs + input.vmSeatDays * MS_PER_DAY;
        nextSeatIso = shiftedMs <= nowMs ? null : new Date(shiftedMs).toISOString();
        this.db
          .prepare(
            `INSERT INTO entitlement_grants (grant_id, account_id, kind, unit, amount, source, created_at)
             VALUES (?, ?, 'admin-adjustment', 'vm-seat-days', ?, 'admin', ?)`,
          )
          .run(randomUUID(), accountId, Math.round(input.vmSeatDays), nowIso);
      }

      let nextMicros = Number(row.llm_granted_micros);
      if (typeof input.llmUsdCents === 'number' && Number.isFinite(input.llmUsdCents) && input.llmUsdCents !== 0) {
        const deltaMicros = Math.round(input.llmUsdCents * 10_000);
        nextMicros = Math.max(0, nextMicros + deltaMicros);
        this.db
          .prepare(
            `INSERT INTO entitlement_grants (grant_id, account_id, kind, unit, amount, source, created_at)
             VALUES (?, ?, 'admin-adjustment', 'llm-micros', ?, 'admin', ?)`,
          )
          .run(randomUUID(), accountId, deltaMicros, nowIso);
      }

      const nextSuspended =
        typeof input.suspended === 'boolean' ? (input.suspended ? 1 : 0) : row.suspended;
      const nextNotes = input.notes !== undefined ? input.notes : row.notes;

      this.db
        .prepare(
          `UPDATE account_entitlements
           SET vm_seat_expires_at = ?, llm_granted_micros = ?, suspended = ?, notes = ?, updated_at = ?
           WHERE account_id = ?`,
        )
        .run(nextSeatIso, nextMicros, nextSuspended, nextNotes, nowIso, accountId);
    });

    return this.getAccountStatus(accountId, 0, true);
  }

  getAccountStatus(accountId: string, spentMicros = 0, includeGrants = false): AccountEntitlementStatus {
    const row = this.db
      .prepare(`SELECT * FROM account_entitlements WHERE account_id = ?`)
      .get(accountId) as {
      account_id: string;
      vm_seat_expires_at: string | null;
      llm_granted_micros: number;
      suspended: number;
      notes: string | null;
      updated_at: string;
    } | undefined;

    const nowMs = this.now();
    const vmSeatExpiresAt = row?.vm_seat_expires_at ?? null;
    const vmSeatActive = vmSeatExpiresAt !== null && Date.parse(vmSeatExpiresAt) > nowMs;
    const llmGrantedMicros = Number(row?.llm_granted_micros ?? 0);
    const llmRemainingMicros = Math.max(0, llmGrantedMicros - spentMicros);
    const enforced = this.isEnforcementEnabled();

    let grants: EntitlementGrantRecord[] | undefined;
    if (includeGrants) {
      const grantRows = this.db
        .prepare(`SELECT * FROM entitlement_grants WHERE account_id = ? ORDER BY rowid DESC LIMIT 50`)
        .all(accountId) as Array<{
        grant_id: string;
        account_id: string;
        kind: EntitlementGrantRecord['kind'];
        unit: string;
        amount: number;
        source: EntitlementGrantRecord['source'];
        created_at: string;
      }>;
      grants = grantRows.map((g) => ({
        grantId: g.grant_id,
        accountId: g.account_id,
        kind: g.kind,
        unit: g.unit,
        amount: g.amount,
        source: g.source,
        createdAt: g.created_at,
      }));
    }

    return {
      accountId,
      suspended: row ? row.suspended !== 0 : false,
      vmSeatExpiresAt,
      vmSeatActive,
      llmGrantedMicros,
      llmSpentMicros: spentMicros,
      llmRemainingMicros,
      entitlementsEnforced: enforced,
      notes: row?.notes ?? null,
      updatedAt: row?.updated_at ?? new Date(nowMs).toISOString(),
      ...(grants ? { grants } : {}),
    };
  }

  listAccounts(knownAccountIds: readonly string[], spentByAccount: ReadonlyMap<string, number>): AccountEntitlementStatus[] {
    const rows = this.db
      .prepare(`SELECT account_id FROM account_entitlements`)
      .all() as Array<{ account_id: string }>;
    const allIds = new Set<string>([...knownAccountIds, ...rows.map((r) => r.account_id)]);
    return [...allIds]
      .filter((id) => !id.startsWith('system:'))
      .sort()
      .map((id) => this.getAccountStatus(id, spentByAccount.get(id) ?? 0, false));
  }

  assertVmSeatAllowed(accountId: string): void {
    if (!accountId || accountId.startsWith('system:')) return;
    const status = this.getAccountStatus(accountId, 0);
    if (status.suspended) {
      throw new EntitlementError('This account is suspended by the operator.', 403, 'ACCOUNT_SUSPENDED');
    }
    if (status.entitlementsEnforced && !status.vmSeatActive) {
      throw new EntitlementError(
        'An active Briand worker seat (vm-seat-30d) is required to run background tasks.',
        402,
        'VM_SEAT_REQUIRED',
      );
    }
  }

  private sweepReservations(nowMs = this.now()): void {
    for (const [id, entry] of this.llmReservations) {
      if (entry.expiresAt <= nowMs) this.llmReservations.delete(id);
    }
  }

  reservedLlmMicros(accountId: string): number {
    if (!accountId || accountId.startsWith('system:')) return 0;
    this.sweepReservations();
    let total = 0;
    for (const entry of this.llmReservations.values()) {
      if (entry.accountId === accountId) total += entry.micros;
    }
    return total;
  }

  reserveLlm(
    accountId: string,
    spentMicros: number,
    requestedReserveMicros = EntitlementLedger.DEFAULT_RESERVE_MICROS,
  ): { reservationId: string; reservedMicros: number; release: () => void } {
    if (!accountId || accountId.startsWith('system:')) {
      return { reservationId: '', reservedMicros: 0, release: () => {} };
    }
    const nowMs = this.now();
    this.sweepReservations(nowMs);
    const status = this.getAccountStatus(accountId, spentMicros);
    if (status.suspended) {
      throw new EntitlementError('This account is suspended by the operator.', 403, 'ACCOUNT_SUSPENDED');
    }
    const available = status.llmRemainingMicros - this.reservedLlmMicros(accountId);
    if (status.entitlementsEnforced && available <= 0) {
      throw new EntitlementError(
        'Insufficient Briand LLM credits. Redeem a blind token or request credits from the operator.',
        402,
        'LLM_CREDITS_REQUIRED',
      );
    }
    const reservedMicros = status.entitlementsEnforced
      ? Math.min(Math.max(1, requestedReserveMicros), Math.max(1, available))
      : Math.max(0, requestedReserveMicros);
    if (reservedMicros <= 0) {
      return { reservationId: '', reservedMicros: 0, release: () => {} };
    }
    const reservationId = randomUUID();
    this.llmReservations.set(reservationId, {
      accountId,
      micros: reservedMicros,
      expiresAt: nowMs + EntitlementLedger.RESERVATION_TTL_MS,
    });
    return {
      reservationId,
      reservedMicros,
      release: () => {
        this.llmReservations.delete(reservationId);
      },
    };
  }

  releaseLlmReservation(reservationId: string): void {
    this.llmReservations.delete(reservationId);
  }

  assertLlmAllowed(accountId: string, spentMicros: number): void {
    if (!accountId || accountId.startsWith('system:')) return;
    const status = this.getAccountStatus(accountId, spentMicros);
    if (status.suspended) {
      throw new EntitlementError('This account is suspended by the operator.', 403, 'ACCOUNT_SUSPENDED');
    }
    const available = status.llmRemainingMicros - this.reservedLlmMicros(accountId);
    if (status.entitlementsEnforced && available <= 0) {
      throw new EntitlementError(
        'Insufficient Briand LLM credits. Redeem a blind token or request credits from the operator.',
        402,
        'LLM_CREDITS_REQUIRED',
      );
    }
  }

  close(): void {
    this.db.close();
  }
}
