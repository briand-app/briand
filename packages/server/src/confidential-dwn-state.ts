import { createHash } from 'node:crypto';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import type { MemoryDreamConfig } from '@briand/shared/memory';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import {
  MAX_BRIEFINGS_PER_OWNER,
  type NotificationPreferences,
  type RoutineBriefing,
  type RoutineDefinition,
} from '@briand/shared/routines';
import type { BackgroundJobLedger, LedgerStateChangeMeta, LedgerStateDomain } from './background-jobs.js';
import type { ConfidentialDwnBackend } from './confidential-worker-runtime.js';
import { dreamScheduleId } from './dream/service.js';
import { computeAnchoredRoutineRunMs } from './jobs/schedules.js';
import type { DreamRunMeta } from './jobs/types.js';

export const STATE_KEY_BY_DOMAIN: Readonly<Record<LedgerStateDomain, string>> = {
  routines: 'briand-state:routines:v1',
  briefings: 'briand-state:briefings:v1',
  dream: 'briand-state:dream:v1',
  'notification-prefs': 'briand-state:notification-prefs:v1',
};

const ALL_DOMAINS: readonly LedgerStateDomain[] = ['routines', 'briefings', 'dream', 'notification-prefs'];
const DOMAIN_BY_STATE_KEY = new Map<string, LedgerStateDomain>(
  ALL_DOMAINS.map(domain => [STATE_KEY_BY_DOMAIN[domain], domain]),
);

const DEFAULT_DEBOUNCE_MS = 250;
const ACTIVITY_DEBOUNCE_MS = 5_000;
const DEFAULT_HYDRATE_RETRY_DELAYS_MS: readonly number[] = [250, 750];
const DEFAULT_BACKGROUND_HYDRATE_RETRY_BASE_MS = 5_000;
const MAX_BRIEFINGS_PAYLOAD_BYTES = 220_000;
const MAX_CATALOG_PAGES = 20;
const HOUR_MS = 60 * 60 * 1_000;

interface PersistedRoutineSchedule {
  id: string;
  routineId: string;
  title: string;
  intervalMs: number;
  enabled: boolean;
  nextRunAt: string;
}

interface DomainSyncSlot {
  recordId?: string;
  dataCid?: string;
  lastSnapshot?: string;
  baseValue?: Record<string, unknown>;
  blockedReason?: 'malformed' | 'unsupported_version' | 'domain_error';
  dirty: boolean;
  activityOnly: boolean;
  retryAttempts: number;
  timer?: ReturnType<typeof setTimeout>;
  inFlight?: Promise<void>;
}

export interface ConfidentialDwnStateSyncOptions {
  ownerDid: string;
  dwnBackend: Pick<ConfidentialDwnBackend, 'execute'>;
  ledger: BackgroundJobLedger;
  nowMs?: () => number;
  debounceMs?: number;
  activityDebounceMs?: number;
  hydrateRetryDelaysMs?: readonly number[];
  backgroundHydrateRetryBaseMs?: number;
  onWarning?: (code: string) => void;
}

function isConflictError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown } | undefined;
  return e?.code === 'BACKGROUND_RECORD_CONFLICT' || e?.status === 409;
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

/**
 * Encrypts and persists volatile in-RAM workspace state (`routines`, `briefings`, `dream`,
 * `notification-prefs`) inside the existing `BRIAND_PRIVATE_PROTOCOL_URI` `catalog` path using
 * `briand-state:<domain>:v1` tag keys (zero protocol definition changes, zero collision with
 * installed catalog modules).
 */
export class ConfidentialDwnStateSync {
  private readonly nowMs: () => number;
  private readonly debounceMs: number;
  private readonly activityDebounceMs: number;
  private readonly hydrateRetryDelaysMs: readonly number[];
  private readonly backgroundHydrateRetryBaseMs: number;
  private readonly slots: Record<LedgerStateDomain, DomainSyncSlot>;
  private hydrateState: 'pending' | 'hydrated' | 'failed' = 'pending';
  private hydrateInFlight?: Promise<boolean>;
  private hydrateRetryTimer?: ReturnType<typeof setTimeout>;
  private hydrateRetryAttempts = 0;
  private disposed = false;

  constructor(private readonly options: ConfidentialDwnStateSyncOptions) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.activityDebounceMs = Math.max(this.debounceMs, options.activityDebounceMs ?? ACTIVITY_DEBOUNCE_MS);
    this.hydrateRetryDelaysMs = options.hydrateRetryDelaysMs ?? DEFAULT_HYDRATE_RETRY_DELAYS_MS;
    this.backgroundHydrateRetryBaseMs = Math.max(
      0,
      options.backgroundHydrateRetryBaseMs ?? DEFAULT_BACKGROUND_HYDRATE_RETRY_BASE_MS,
    );
    this.slots = {
      routines: { dirty: false, activityOnly: false, retryAttempts: 0 },
      briefings: { dirty: false, activityOnly: false, retryAttempts: 0 },
      dream: { dirty: false, activityOnly: false, retryAttempts: 0 },
      'notification-prefs': { dirty: false, activityOnly: false, retryAttempts: 0 },
    };
  }

  isHydrated(): boolean {
    return this.hydrateState === 'hydrated';
  }

  isDomainBlocked(domain: LedgerStateDomain): boolean {
    return this.slots[domain].blockedReason !== undefined;
  }

  getBlockedDomains(): LedgerStateDomain[] {
    return ALL_DOMAINS.filter(domain => this.slots[domain].blockedReason !== undefined);
  }

  ensureHydrated(): Promise<boolean> {
    return this.hydrateState === 'hydrated' ? Promise.resolve(true) : this.hydrate();
  }

  private warn(code: string): void {
    this.options.onWarning?.(code);
  }

  markDirty(domain: LedgerStateDomain, meta?: LedgerStateChangeMeta): void {
    if (this.disposed) return;
    const slot = this.slots[domain];
    const isActivityOnly = Boolean(meta?.activityOnly);
    const wasDirty = slot.dirty;
    slot.dirty = true;
    slot.activityOnly = wasDirty ? slot.activityOnly && isActivityOnly : isActivityOnly;

    const targetDelay = slot.activityOnly ? this.activityDebounceMs : this.debounceMs;
    if (slot.timer) {
      // Upgrade a slow activity timer to fast debounce if a non-activity change arrives.
      if (!isActivityOnly) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      } else {
        return;
      }
    }
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      void this.triggerDomainWrite(domain);
    }, targetDelay);
    slot.timer.unref?.();
  }

  private async queryCatalogRecords(key?: string): Promise<BackgroundDataRecord[]> {
    const all: BackgroundDataRecord[] = [];
    let cursor: unknown;
    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const res = await this.options.dwnBackend.execute(
        {
          operation: 'query',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path: 'catalog',
          limit: 100,
          ...(key ? { tags: { key } } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
        () => {},
      );
      if (Array.isArray(res.records)) all.push(...res.records);
      if (!res.cursor) break;
      cursor = res.cursor;
    }
    return all;
  }

  private scheduleBackgroundHydrateRetry(): void {
    if (this.disposed || this.hydrateState === 'hydrated' || this.hydrateRetryTimer) return;
    const delay = Math.min(
      30_000,
      Math.max(50, this.backgroundHydrateRetryBaseMs) * 2 ** Math.min(this.hydrateRetryAttempts, 5),
    );
    this.hydrateRetryAttempts += 1;
    this.hydrateRetryTimer = setTimeout(() => {
      this.hydrateRetryTimer = undefined;
      void this.hydrate();
    }, delay);
    this.hydrateRetryTimer.unref?.();
  }

  async hydrate(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.hydrateState === 'hydrated') return true;
    if (this.hydrateInFlight) return this.hydrateInFlight;
    const run = this.runHydrate().finally(() => {
      if (this.hydrateInFlight === run) this.hydrateInFlight = undefined;
    });
    this.hydrateInFlight = run;
    return run;
  }

  private async runHydrate(): Promise<boolean> {
    if (this.hydrateRetryTimer) {
      clearTimeout(this.hydrateRetryTimer);
      this.hydrateRetryTimer = undefined;
    }
    let records: BackgroundDataRecord[] | undefined;
    for (let attempt = 0; attempt <= this.hydrateRetryDelaysMs.length; attempt += 1) {
      if (this.disposed) return false;
      try {
        records = await this.queryCatalogRecords();
        break;
      } catch {
        if (attempt < this.hydrateRetryDelaysMs.length) {
          const delayMs = Math.max(0, this.hydrateRetryDelaysMs[attempt] ?? 0);
          if (delayMs > 0) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, delayMs);
              timer.unref?.();
            });
          }
        }
      }
    }
    if (!records || this.disposed) {
      if (!this.disposed) {
        this.hydrateState = 'failed';
        this.warn('STATE_HYDRATE_QUERY_FAILED');
        this.scheduleBackgroundHydrateRetry();
      }
      return false;
    }

    const latestByDomain = new Map<LedgerStateDomain, BackgroundDataRecord>();
    for (const rec of records) {
      if (!isRecord(rec.data) || typeof rec.data.key !== 'string') continue;
      const domain = DOMAIN_BY_STATE_KEY.get(rec.data.key);
      if (!domain) continue;
      const prev = latestByDomain.get(domain);
      if (!prev || Date.parse(rec.updatedAt) >= Date.parse(prev.updatedAt)) {
        latestByDomain.set(domain, rec);
      }
    }

    for (const [domain, rec] of latestByDomain.entries()) {
      const slot = this.slots[domain];
      slot.recordId = rec.id;
      slot.dataCid = rec.dataCid;
      if (!isRecord(rec.data) || !isRecord(rec.data.value)) {
        slot.blockedReason = 'malformed';
        this.warn('STATE_HYDRATE_MALFORMED');
        continue;
      }
      const value = rec.data.value;
      if (value.schemaVersion !== 1) {
        slot.blockedReason = 'unsupported_version';
        this.warn('STATE_HYDRATE_VERSION_UNSUPPORTED');
        continue;
      }
      try {
        this.applyHydratedDomain(domain, value, slot.dirty, slot.activityOnly);
        slot.blockedReason = undefined;
        slot.baseValue = structuredClone(value);
        // Compute canonical snapshot from the live ledger state so unchanged domains skip redundant writes.
        // Leave lastSnapshot unset for dirty domains so delayed hydration persists merged local+remote state.
        if (!slot.dirty) {
          slot.lastSnapshot = canonicalJson(this.buildDomainValue(domain));
        }
      } catch {
        slot.blockedReason = 'domain_error';
        this.warn('STATE_HYDRATE_DOMAIN_FAILED');
      }
    }

    this.hydrateState = 'hydrated';
    this.hydrateRetryAttempts = 0;
    for (const domain of ALL_DOMAINS) {
      if (this.slots[domain].dirty && !this.slots[domain].blockedReason && !this.disposed) {
        void this.triggerDomainWrite(domain);
      }
    }
    return true;
  }

  private applyHydratedDomain(
    domain: LedgerStateDomain,
    value: Record<string, unknown>,
    localDirty = false,
    localActivityOnly = false,
  ): void {
    const owner = this.options.ownerDid;
    this.options.ledger.withStateChangeSuppressed(() => {
      if (domain === 'routines') {
        const routines = Array.isArray(value.routines) ? value.routines : [];
        const schedules = Array.isArray(value.schedules) ? value.schedules : [];
        const existingRoutineIds = localDirty
          ? new Set(this.options.ledger.listRoutines(owner).map(item => item.id))
          : null;
        const existingScheduleIds = localDirty
          ? new Set(this.options.ledger.listSchedules(owner).map(item => item.id))
          : null;
        const routineById = new Map<string, RoutineDefinition>();
        for (const raw of routines) {
          if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
          const routine = raw as unknown as RoutineDefinition;
          routineById.set(routine.id, routine);
          if (existingRoutineIds?.has(routine.id)) continue;
          this.options.ledger.upsertRoutine(owner, routine);
        }
        for (const rawSched of schedules) {
          if (
            !isRecord(rawSched) ||
            typeof rawSched.id !== 'string' ||
            typeof rawSched.routineId !== 'string' ||
            typeof rawSched.title !== 'string' ||
            typeof rawSched.intervalMs !== 'number'
          ) {
            continue;
          }
          if (existingScheduleIds?.has(rawSched.id)) continue;
          const routine = routineById.get(rawSched.routineId);
          const parsedNext = parseEpochMs(rawSched.nextRunAt);
          const nextRunAt =
            parsedNext ??
            (routine
              ? computeAnchoredRoutineRunMs({
                  cadence: routine.cadence,
                  hourLocal: routine.hourLocal,
                  timeZone: routine.timeZone,
                  nowMs: this.nowMs(),
                })
              : this.nowMs() + Math.max(60_000, rawSched.intervalMs));
          this.options.ledger.upsertSchedule({
            ownerDid: owner,
            id: rawSched.id,
            kind: 'routine.run',
            title: rawSched.title,
            input: { trigger: 'schedule', routineId: rawSched.routineId },
            intervalMs: Math.floor(rawSched.intervalMs),
            enabled: Boolean(rawSched.enabled),
            nextRunAt,
          });
        }
        return;
      }

      if (domain === 'briefings') {
        const briefings = Array.isArray(value.briefings) ? value.briefings : [];
        const existingBriefingIds = localDirty
          ? new Set(this.options.ledger.listBriefings(owner, MAX_BRIEFINGS_PER_OWNER).map(item => item.id))
          : null;
        for (const raw of briefings) {
          if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.routineId !== 'string') continue;
          if (existingBriefingIds?.has(raw.id)) continue;
          this.options.ledger.saveBriefing(owner, raw as unknown as RoutineBriefing);
        }
        return;
      }

      if (domain === 'dream') {
        if (isRecord(value.config) && !(localDirty && !localActivityOnly)) {
          const rawConfig = value.config;
          const intervalHours =
            typeof rawConfig.intervalHours === 'number' &&
            Number.isInteger(rawConfig.intervalHours) &&
            rawConfig.intervalHours >= 1 &&
            rawConfig.intervalHours <= 720
              ? rawConfig.intervalHours
              : 12;
          const mode: MemoryDreamConfig['mode'] = rawConfig.mode === 'review' ? 'review' : 'auto';
          const enabled = rawConfig.enabled !== false;
          const nextRunAt = parseEpochMs(value.nextRunAt);
          this.options.ledger.upsertSchedule({
            ownerDid: owner,
            id: dreamScheduleId(owner),
            kind: 'memory.dream',
            title: 'Consolidate memories',
            input: { trigger: 'schedule', mode },
            intervalMs: intervalHours * HOUR_MS,
            enabled,
            ...(nextRunAt !== undefined ? { nextRunAt } : {}),
          });
        }
        if (value.lastActivityAt !== undefined || value.lastDreamAt !== undefined || value.dreamMeta !== undefined) {
          const remoteLastActivityAt = parseEpochMs(value.lastActivityAt) ?? 0;
          const remoteLastDreamAt = parseEpochMs(value.lastDreamAt) ?? 0;
          const current = localDirty ? this.options.ledger.getOwnerActivity(owner) : undefined;
          const lastActivityAt = current
            ? Math.max(current.lastActivityAt, remoteLastActivityAt)
            : remoteLastActivityAt;
          const lastDreamAt = current ? Math.max(current.lastDreamAt, remoteLastDreamAt) : remoteLastDreamAt;
          const remoteDreamMeta = isRecord(value.dreamMeta) ? (value.dreamMeta as unknown as DreamRunMeta) : undefined;
          const dreamMeta = localDirty ? (current?.dreamMeta ?? remoteDreamMeta) : remoteDreamMeta;
          this.options.ledger.restoreOwnerActivity(owner, {
            lastActivityAt,
            lastDreamAt,
            ...(dreamMeta ? { dreamMeta } : {}),
          });
        }
        return;
      }

      if (domain === 'notification-prefs') {
        if (!localDirty && isRecord(value.prefs)) {
          this.options.ledger.setNotificationPreferences(owner, value.prefs as Partial<NotificationPreferences>);
        }
        if (Array.isArray(value.subscriptions)) {
          const existingEndpoints = localDirty
            ? new Set(this.options.ledger.listPushSubscriptions(owner).map(s => s.endpoint))
            : undefined;
          this.upsertHydratedPushSubscriptions(owner, value.subscriptions, existingEndpoints);
        }
      }
    });
  }

  private upsertHydratedPushSubscriptions(
    owner: string,
    rawSubs: readonly unknown[],
    skipEndpoints?: ReadonlySet<string>,
  ): void {
    for (const rawSub of rawSubs) {
      if (
        !isRecord(rawSub) ||
        typeof rawSub.id !== 'string' ||
        typeof rawSub.endpoint !== 'string' ||
        typeof rawSub.p256dh !== 'string' ||
        typeof rawSub.auth !== 'string'
      ) {
        continue;
      }
      if (skipEndpoints?.has(rawSub.endpoint)) continue;
      try {
        this.options.ledger.upsertPushSubscription(owner, {
          id: rawSub.id,
          endpoint: rawSub.endpoint,
          p256dh: rawSub.p256dh,
          auth: rawSub.auth,
          label: typeof rawSub.label === 'string' ? rawSub.label : 'Browser device',
          endpointHost: typeof rawSub.endpointHost === 'string' ? rawSub.endpointHost : '',
          ...(typeof rawSub.createdAt === 'string' ? { createdAt: rawSub.createdAt } : {}),
          ...(typeof rawSub.lastDeliveredAt === 'string' ? { lastDeliveredAt: rawSub.lastDeliveredAt } : {}),
          ...(typeof rawSub.lastError === 'string' ? { lastError: rawSub.lastError } : {}),
        });
      } catch {
        // Ignore malformed or over-limit entries during hydration/merge.
      }
    }
  }

  private buildDomainValue(domain: LedgerStateDomain): Record<string, unknown> {
    const owner = this.options.ownerDid;
    if (domain === 'routines') {
      const routines = this.options.ledger.listRoutines(owner);
      const schedules: PersistedRoutineSchedule[] = this.options.ledger
        .listSchedules(owner)
        .filter(sched => sched.kind === 'routine.run')
        .flatMap(sched => {
          const rawInput = this.options.ledger.getScheduleInput(owner, sched.id);
          const routineId = isRecord(rawInput) && typeof rawInput.routineId === 'string' ? rawInput.routineId : '';
          if (!routineId) return [];
          return [
            {
              id: sched.id,
              routineId,
              title: sched.title,
              intervalMs: sched.intervalMs,
              enabled: sched.enabled,
              nextRunAt: sched.nextRunAt,
            },
          ];
        });
      return { schemaVersion: 1, routines, schedules };
    }

    if (domain === 'briefings') {
      const key = STATE_KEY_BY_DOMAIN.briefings;
      const briefings = [...this.options.ledger.listBriefings(owner, MAX_BRIEFINGS_PER_OWNER)].sort((a, b) => {
        const diff = (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
      const updatedAt = new Date(this.nowMs()).toISOString();
      while (briefings.length > 0) {
        const candidate = { key, value: { schemaVersion: 1, briefings }, updatedAt };
        if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_BRIEFINGS_PAYLOAD_BYTES) break;
        briefings.pop();
      }
      return { schemaVersion: 1, briefings };
    }

    if (domain === 'dream') {
      const schedId = dreamScheduleId(owner);
      const sched = this.options.ledger.listSchedules(owner).find(item => item.id === schedId);
      const rawInput = sched ? this.options.ledger.getScheduleInput(owner, schedId) : undefined;
      const config: MemoryDreamConfig | undefined = sched
        ? {
            enabled: sched.enabled,
            intervalHours: Math.max(1, Math.round(sched.intervalMs / HOUR_MS)),
            mode: isRecord(rawInput) && rawInput.mode === 'review' ? 'review' : 'auto',
          }
        : undefined;
      const activity = this.options.ledger.getOwnerActivity(owner);
      return {
        schemaVersion: 1,
        ...(config ? { config, nextRunAt: sched!.nextRunAt } : {}),
        lastActivityAt: activity.lastActivityAt,
        lastDreamAt: activity.lastDreamAt,
        ...(activity.dreamMeta ? { dreamMeta: activity.dreamMeta } : {}),
      };
    }

    return {
      schemaVersion: 1,
      prefs: this.options.ledger.getNotificationPreferences(owner),
      subscriptions: this.options.ledger.listPushSubscriptions(owner),
    };
  }

  private triggerDomainWrite(domain: LedgerStateDomain): Promise<void> {
    const slot = this.slots[domain];
    if (slot.inFlight) return slot.inFlight;
    const run = this.drainDomain(domain).finally(() => {
      if (slot.inFlight === run) slot.inFlight = undefined;
    });
    slot.inFlight = run;
    return run;
  }

  private mergeByIdThreeWay(
    baseItems: readonly unknown[],
    localItems: readonly unknown[],
    remoteItems: readonly unknown[],
  ): Record<string, unknown>[] {
    const toMap = (items: readonly unknown[]) => {
      const map = new Map<string, Record<string, unknown>>();
      for (const raw of items) {
        if (isRecord(raw) && typeof raw.id === 'string' && raw.id) {
          map.set(raw.id, raw);
        }
      }
      return map;
    };
    const baseMap = toMap(baseItems);
    const localMap = toMap(localItems);
    const remoteMap = toMap(remoteItems);
    const allIds = new Set<string>([...baseMap.keys(), ...localMap.keys(), ...remoteMap.keys()]);
    const merged: Record<string, unknown>[] = [];
    for (const id of allIds) {
      const base = baseMap.get(id);
      const local = localMap.get(id);
      const remote = remoteMap.get(id);
      if (local && remote) {
        if (base) {
          const baseJson = canonicalJson(base);
          if (canonicalJson(local) === baseJson) {
            merged.push(remote);
          } else if (canonicalJson(remote) === baseJson) {
            merged.push(local);
          } else {
            const localTs = parseEpochMs(local.updatedAt) ?? parseEpochMs(local.createdAt) ?? 0;
            const remoteTs = parseEpochMs(remote.updatedAt) ?? parseEpochMs(remote.createdAt) ?? 0;
            merged.push(remoteTs > localTs ? remote : local);
          }
        } else {
          const localTs = parseEpochMs(local.updatedAt) ?? parseEpochMs(local.createdAt) ?? 0;
          const remoteTs = parseEpochMs(remote.updatedAt) ?? parseEpochMs(remote.createdAt) ?? 0;
          merged.push(remoteTs > localTs ? remote : local);
        }
      } else if (local && !remote) {
        if (!base) {
          merged.push(local); // Local addition.
        } else if (canonicalJson(local) !== canonicalJson(base)) {
          merged.push(local); // Local modification beats remote deletion.
        }
        // Else unchanged from base and deleted remotely -> keep deleted.
      } else if (remote && !local) {
        if (!base) {
          merged.push(remote); // Remote addition.
        } else if (canonicalJson(remote) !== canonicalJson(base)) {
          merged.push(remote); // Remote modification beats local deletion.
        }
        // Else unchanged from base and deleted locally -> keep deleted.
      }
    }
    return merged;
  }

  private mergeConflictAndApply(
    domain: LedgerStateDomain,
    baseValue: Record<string, unknown> | undefined,
    localValue: Record<string, unknown>,
    remoteValue: Record<string, unknown>,
  ): void {
    const owner = this.options.ownerDid;
    this.options.ledger.withStateChangeSuppressed(() => {
      if (domain === 'routines') {
        const mergedRoutines = this.mergeByIdThreeWay(
          Array.isArray(baseValue?.routines) ? baseValue.routines : [],
          Array.isArray(localValue.routines) ? localValue.routines : [],
          Array.isArray(remoteValue.routines) ? remoteValue.routines : [],
        );
        const mergedSchedules = this.mergeByIdThreeWay(
          Array.isArray(baseValue?.schedules) ? baseValue.schedules : [],
          Array.isArray(localValue.schedules) ? localValue.schedules : [],
          Array.isArray(remoteValue.schedules) ? remoteValue.schedules : [],
        );
        const keepRoutineIds = new Set(mergedRoutines.map(item => String(item.id)));
        const keepScheduleIds = new Set(mergedSchedules.map(item => String(item.id)));
        for (const existing of this.options.ledger.listRoutines(owner)) {
          if (!keepRoutineIds.has(existing.id)) {
            this.options.ledger.deleteRoutine(owner, existing.id);
          }
        }
        for (const existing of this.options.ledger.listSchedules(owner)) {
          if (existing.kind === 'routine.run' && !keepScheduleIds.has(existing.id)) {
            this.options.ledger.deleteSchedule(owner, existing.id);
          }
        }
        const routineById = new Map<string, RoutineDefinition>();
        for (const raw of mergedRoutines) {
          if (typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
          const routine = raw as unknown as RoutineDefinition;
          routineById.set(routine.id, routine);
          this.options.ledger.upsertRoutine(owner, routine);
        }
        for (const rawSched of mergedSchedules) {
          if (
            typeof rawSched.id !== 'string' ||
            typeof rawSched.routineId !== 'string' ||
            typeof rawSched.title !== 'string' ||
            typeof rawSched.intervalMs !== 'number'
          ) {
            continue;
          }
          const routine = routineById.get(rawSched.routineId);
          const nextRunAt =
            parseEpochMs(rawSched.nextRunAt) ??
            (routine
              ? computeAnchoredRoutineRunMs({
                  cadence: routine.cadence,
                  hourLocal: routine.hourLocal,
                  timeZone: routine.timeZone,
                  nowMs: this.nowMs(),
                })
              : this.nowMs() + Math.max(60_000, rawSched.intervalMs));
          this.options.ledger.upsertSchedule({
            ownerDid: owner,
            id: rawSched.id,
            kind: 'routine.run',
            title: rawSched.title,
            input: { trigger: 'schedule', routineId: rawSched.routineId },
            intervalMs: Math.floor(rawSched.intervalMs),
            enabled: Boolean(rawSched.enabled),
            nextRunAt,
          });
        }
        return;
      }

      if (domain === 'briefings') {
        const mergedBriefings = this.mergeByIdThreeWay(
          Array.isArray(baseValue?.briefings) ? baseValue.briefings : [],
          Array.isArray(localValue.briefings) ? localValue.briefings : [],
          Array.isArray(remoteValue.briefings) ? remoteValue.briefings : [],
        );
        const keepIds = new Set(mergedBriefings.map(item => String(item.id)));
        for (const existing of this.options.ledger.listBriefings(owner, MAX_BRIEFINGS_PER_OWNER)) {
          if (!keepIds.has(existing.id)) {
            this.options.ledger.deleteBriefing(owner, existing.id);
          }
        }
        for (const raw of mergedBriefings) {
          if (typeof raw.id !== 'string' || typeof raw.routineId !== 'string') continue;
          this.options.ledger.saveBriefing(owner, raw as unknown as RoutineBriefing);
        }
        return;
      }

      if (domain === 'dream') {
        const baseConfigJson = isRecord(baseValue?.config) ? canonicalJson(baseValue.config) : undefined;
        const localConfigJson = isRecord(localValue.config) ? canonicalJson(localValue.config) : undefined;
        const remoteConfig = isRecord(remoteValue.config) ? remoteValue.config : undefined;
        const chosenConfig =
          localConfigJson !== baseConfigJson
            ? isRecord(localValue.config)
              ? localValue.config
              : remoteConfig
            : (remoteConfig ?? (isRecord(localValue.config) ? localValue.config : undefined));
        if (chosenConfig) {
          const intervalHours =
            typeof chosenConfig.intervalHours === 'number' &&
            Number.isInteger(chosenConfig.intervalHours) &&
            chosenConfig.intervalHours >= 1 &&
            chosenConfig.intervalHours <= 720
              ? chosenConfig.intervalHours
              : 12;
          const mode: MemoryDreamConfig['mode'] = chosenConfig.mode === 'review' ? 'review' : 'auto';
          const enabled = chosenConfig.enabled !== false;
          const nextRunAt =
            localConfigJson !== baseConfigJson
              ? (parseEpochMs(localValue.nextRunAt) ?? parseEpochMs(remoteValue.nextRunAt))
              : (parseEpochMs(remoteValue.nextRunAt) ?? parseEpochMs(localValue.nextRunAt));
          this.options.ledger.upsertSchedule({
            ownerDid: owner,
            id: dreamScheduleId(owner),
            kind: 'memory.dream',
            title: 'Consolidate memories',
            input: { trigger: 'schedule', mode },
            intervalMs: intervalHours * HOUR_MS,
            enabled,
            ...(nextRunAt !== undefined ? { nextRunAt } : {}),
          });
        }
        const lastActivityAt = Math.max(
          parseEpochMs(localValue.lastActivityAt) ?? 0,
          parseEpochMs(remoteValue.lastActivityAt) ?? 0,
        );
        const lastDreamAt = Math.max(
          parseEpochMs(localValue.lastDreamAt) ?? 0,
          parseEpochMs(remoteValue.lastDreamAt) ?? 0,
        );
        const baseMetaJson = isRecord(baseValue?.dreamMeta) ? canonicalJson(baseValue.dreamMeta) : undefined;
        const localMetaJson = isRecord(localValue.dreamMeta) ? canonicalJson(localValue.dreamMeta) : undefined;
        const dreamMeta =
          localMetaJson !== baseMetaJson
            ? ((isRecord(localValue.dreamMeta) ? localValue.dreamMeta : remoteValue.dreamMeta) as
                | DreamRunMeta
                | undefined)
            : ((isRecord(remoteValue.dreamMeta) ? remoteValue.dreamMeta : localValue.dreamMeta) as
                | DreamRunMeta
                | undefined);
        this.options.ledger.restoreOwnerActivity(owner, {
          lastActivityAt,
          lastDreamAt,
          ...(dreamMeta ? { dreamMeta } : {}),
        });
        return;
      }

      if (domain === 'notification-prefs') {
        const basePrefs = isRecord(baseValue?.prefs) ? baseValue.prefs : {};
        const localPrefs = isRecord(localValue.prefs) ? localValue.prefs : {};
        const remotePrefs = isRecord(remoteValue.prefs) ? remoteValue.prefs : {};
        const patch: Partial<NotificationPreferences> = {};
        const keys = new Set<string>([
          ...Object.keys(basePrefs),
          ...Object.keys(localPrefs),
          ...Object.keys(remotePrefs),
        ]);
        for (const k of keys) {
          if (localPrefs[k] !== basePrefs[k] && typeof localPrefs[k] === 'boolean') {
            (patch as Record<string, boolean>)[k] = localPrefs[k] as boolean;
          } else if (typeof remotePrefs[k] === 'boolean') {
            (patch as Record<string, boolean>)[k] = remotePrefs[k] as boolean;
          } else if (typeof localPrefs[k] === 'boolean') {
            (patch as Record<string, boolean>)[k] = localPrefs[k] as boolean;
          }
        }
        this.options.ledger.setNotificationPreferences(owner, patch);
        const mergedSubs = this.mergeByIdThreeWay(
          Array.isArray(baseValue?.subscriptions) ? baseValue.subscriptions : [],
          Array.isArray(localValue.subscriptions) ? localValue.subscriptions : [],
          Array.isArray(remoteValue.subscriptions) ? remoteValue.subscriptions : [],
        );
        const keepSubIds = new Set(mergedSubs.map(item => String(item.id)));
        for (const existing of this.options.ledger.listPushSubscriptions(owner)) {
          if (!keepSubIds.has(existing.id)) {
            this.options.ledger.deletePushSubscription(owner, existing.id);
          }
        }
        this.upsertHydratedPushSubscriptions(owner, mergedSubs);
      }
    });
  }

  private async drainDomain(domain: LedgerStateDomain): Promise<void> {
    const slot = this.slots[domain];
    if (!slot.dirty || this.disposed) return;
    if (this.hydrateState !== 'hydrated') {
      const hydrated = await this.hydrate();
      if (!hydrated || this.disposed) {
        this.warn('STATE_WRITE_BLOCKED_UNHYDRATED');
        this.scheduleBackgroundHydrateRetry();
        return;
      }
    }
    if (slot.blockedReason) {
      this.warn('STATE_WRITE_BLOCKED_UNSUPPORTED_SCHEMA');
      return;
    }
    while (slot.dirty && !this.disposed) {
      slot.dirty = false;
      slot.activityOnly = false;
      const key = STATE_KEY_BY_DOMAIN[domain];
      const value = this.buildDomainValue(domain);
      const snapshot = canonicalJson(value);
      if (slot.lastSnapshot === snapshot) continue;
      const result = await this.commitSnapshotWithCasRetry(domain, slot, key, value);
      if (result.committed) {
        slot.lastSnapshot = canonicalJson(result.committedValue);
        slot.baseValue = structuredClone(result.committedValue);
        slot.retryAttempts = 0;
      } else if (result.blocked) {
        break;
      } else {
        slot.dirty = true;
        this.warn('STATE_PERSIST_FAILED');
        if (!this.disposed && !slot.timer) {
          const delay = Math.min(30_000, Math.max(250, this.debounceMs || 250) * 2 ** Math.min(slot.retryAttempts, 6));
          slot.retryAttempts += 1;
          slot.timer = setTimeout(() => {
            slot.timer = undefined;
            void this.triggerDomainWrite(domain);
          }, delay);
          slot.timer.unref?.();
        }
        break;
      }
    }
  }

  private async commitSnapshotWithCasRetry(
    domain: LedgerStateDomain,
    slot: DomainSyncSlot,
    key: string,
    initialValue: Record<string, unknown>,
  ): Promise<{ committed: true; committedValue: Record<string, unknown> } | { committed: false; blocked?: boolean }> {
    let currentValue = initialValue;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const payload = {
        key,
        value: currentValue,
        updatedAt: new Date(this.nowMs()).toISOString(),
      };
      const digestPrefix = createHash('sha256')
        .update(`${domain}\0${canonicalJson(currentValue)}`)
        .digest('hex')
        .slice(0, 16);
      const operationId = `state-${domain}-${this.nowMs()}-${digestPrefix}-${attempt}`;
      try {
        const res = await this.options.dwnBackend.execute(
          {
            operation: 'commit',
            module: BRIAND_PRIVATE_PROTOCOL_URI,
            path: 'catalog',
            operationId,
            data: payload,
            tags: { key },
            ...(slot.recordId && slot.dataCid ? { recordId: slot.recordId, expectedDataCid: slot.dataCid } : {}),
          },
          () => {},
        );
        if (res.committed && res.recordId) {
          slot.recordId = res.recordId;
          if (res.dataCid) slot.dataCid = res.dataCid;
          return { committed: true, committedValue: currentValue };
        }
        return { committed: false };
      } catch (err) {
        if (attempt < 2 && isConflictError(err)) {
          try {
            const latest = (await this.queryCatalogRecords(key)).sort(
              (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
            )[0];
            if (latest) {
              slot.recordId = latest.id;
              slot.dataCid = latest.dataCid;
              if (!isRecord(latest.data) || !isRecord(latest.data.value)) {
                slot.blockedReason = 'malformed';
                this.warn('STATE_CONFLICT_MALFORMED');
                return { committed: false, blocked: true };
              }
              const remoteValue = latest.data.value;
              if (remoteValue.schemaVersion !== 1) {
                slot.blockedReason = 'unsupported_version';
                this.warn('STATE_CONFLICT_VERSION_UNSUPPORTED');
                return { committed: false, blocked: true };
              }
              const latestLocal = this.buildDomainValue(domain);
              this.mergeConflictAndApply(domain, slot.baseValue, latestLocal, remoteValue);
              slot.baseValue = structuredClone(remoteValue);
              currentValue = this.buildDomainValue(domain);
            } else {
              slot.recordId = undefined;
              slot.dataCid = undefined;
              slot.baseValue = undefined;
              currentValue = this.buildDomainValue(domain);
            }
            continue;
          } catch {
            return { committed: false };
          }
        }
        return { committed: false };
      }
    }
    return { committed: false };
  }

  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    const writes: Promise<void>[] = [];
    for (const domain of ALL_DOMAINS) {
      const slot = this.slots[domain];
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      if (slot.dirty || slot.inFlight) {
        writes.push(this.triggerDomainWrite(domain));
      }
    }
    if (!writes.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(writes),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.hydrateRetryTimer) {
      clearTimeout(this.hydrateRetryTimer);
      this.hydrateRetryTimer = undefined;
    }
    for (const domain of ALL_DOMAINS) {
      const slot = this.slots[domain];
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      slot.dirty = false;
    }
  }
}
