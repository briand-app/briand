import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import {
  isValidMediaPurchaseId,
  MAX_ACTIVE_MEDIA_ORDERS,
  MAX_MEDIA_FILENAME_CHARS,
  type ActiveMediaPointer,
} from '@briand/shared/external-media';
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
import { TurnError } from './http-error.js';
import { computeAnchoredRoutineRunMs } from './jobs/schedules.js';
import { mergeDreamRunMeta, sanitizeDreamRunMeta } from './jobs/types.js';

export type ConfidentialStateDomain = LedgerStateDomain | 'connectors' | 'media';

const CONNECTORS_STATE_KEY = 'briand-state:connectors:v1' as const;
const MEDIA_STATE_KEY = 'briand-state:media:v1' as const;

export const STATE_KEY_BY_DOMAIN: Readonly<Record<LedgerStateDomain, string>> = {
  routines: 'briand-state:routines:v1',
  briefings: 'briand-state:briefings:v1',
  dream: 'briand-state:dream:v1',
  'notification-prefs': 'briand-state:notification-prefs:v1',
};

const ALL_STATE_KEY_BY_DOMAIN: Readonly<Record<ConfidentialStateDomain, string>> = {
  ...STATE_KEY_BY_DOMAIN,
  connectors: CONNECTORS_STATE_KEY,
  media: MEDIA_STATE_KEY,
};

const LEDGER_DOMAINS: readonly LedgerStateDomain[] = ['routines', 'briefings', 'dream', 'notification-prefs'];
const ALL_DOMAINS: readonly ConfidentialStateDomain[] = [...LEDGER_DOMAINS, 'connectors', 'media'];
const DOMAIN_BY_STATE_KEY = new Map<string, ConfidentialStateDomain>(
  ALL_DOMAINS.map(domain => [ALL_STATE_KEY_BY_DOMAIN[domain], domain]),
);

const DEFAULT_DEBOUNCE_MS = 250;
const ACTIVITY_DEBOUNCE_MS = 5_000;
const DEFAULT_HYDRATE_RETRY_DELAYS_MS: readonly number[] = [250, 750];
const DEFAULT_BACKGROUND_HYDRATE_RETRY_BASE_MS = 5_000;
const MAX_BRIEFINGS_PAYLOAD_BYTES = 220_000;
const MAX_CONNECTORS_PAYLOAD_BYTES = 220 * 1024;
const MAX_ACTIVE_MEDIA_PAYLOAD_BYTES = 8 * 1024;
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

export interface ConnectorsStateAdapter {
  list: () => ConnectorRegistrationEntry[];
  replaceAll: (entries: ConnectorRegistrationEntry[]) => void;
}

export interface ConfidentialDwnStateSyncOptions {
  ownerDid: string;
  dwnBackend: Pick<ConfidentialDwnBackend, 'execute'>;
  ledger: BackgroundJobLedger;
  connectors?: ConnectorsStateAdapter;
  onMediaChange?: (pointers: readonly ActiveMediaPointer[]) => void;
  getKUser?: () => Uint8Array | undefined;
  nowMs?: () => number;
  debounceMs?: number;
  activityDebounceMs?: number;
  hydrateRetryDelaysMs?: readonly number[];
  backgroundHydrateRetryBaseMs?: number;
  onWarning?: (code: string) => void;
}

const CONNECTORS_ENC_ALG = 'aes-256-gcm' as const;

function deriveConnectorsKey(kUser: Uint8Array): Buffer {
  return createHmac('sha256', kUser).update(CONNECTORS_STATE_KEY, 'utf8').digest();
}

function sealConnectorsPayload(
  kUser: Uint8Array,
  ownerDid: string,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const key = deriveConnectorsKey(kUser);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv(CONNECTORS_ENC_ALG, key, iv);
    cipher.setAAD(Buffer.from(`${CONNECTORS_STATE_KEY}\0${ownerDid}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return {
      schemaVersion: 1,
      enc: CONNECTORS_ENC_ALG,
      iv: iv.toString('base64url'),
      ciphertext: ct.toString('base64url'),
    };
  } finally {
    key.fill(0);
  }
}

function unsealConnectorsPayload(
  kUser: Uint8Array | undefined,
  ownerDid: string,
  raw: Record<string, unknown>,
  requireEncrypted: boolean,
): Record<string, unknown> {
  if (raw.enc !== CONNECTORS_ENC_ALG) {
    if (requireEncrypted) {
      throw new Error('Refusing unencrypted connectors state when K_user is configured.');
    }
    return raw;
  }
  if (!kUser || kUser.byteLength !== 32 || typeof raw.iv !== 'string' || typeof raw.ciphertext !== 'string') {
    throw new Error('Cannot decrypt connectors state without matching K_user.');
  }
  const iv = Buffer.from(raw.iv, 'base64url');
  const combined = Buffer.from(raw.ciphertext, 'base64url');
  if (iv.byteLength !== 12 || combined.byteLength < 16) {
    throw new Error('Malformed encrypted connectors state.');
  }
  const key = deriveConnectorsKey(kUser);
  try {
    const decipher = createDecipheriv(CONNECTORS_ENC_ALG, key, iv);
    decipher.setAAD(Buffer.from(`${CONNECTORS_STATE_KEY}\0${ownerDid}`, 'utf8'));
    decipher.setAuthTag(combined.subarray(combined.byteLength - 16));
    const pt = Buffer.concat([decipher.update(combined.subarray(0, combined.byteLength - 16)), decipher.final()]);
    const parsed = JSON.parse(pt.toString('utf8')) as unknown;
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.connectors)) {
      throw new Error('Decrypted connectors state has invalid schema.');
    }
    return parsed;
  } finally {
    key.fill(0);
  }
}

function isBoundedStringArray(raw: unknown, maxItems: number, maxLen: number): raw is string[] {
  return (
    Array.isArray(raw) &&
    raw.length <= maxItems &&
    raw.every(item => typeof item === 'string' && item.length > 0 && item.length <= maxLen)
  );
}

function isValidModuleAccessMap(raw: unknown): raw is Record<string, 'read' | 'write'> {
  if (!isRecord(raw)) return false;
  const entries = Object.entries(raw);
  if (entries.length > 128) return false;
  return entries.every(
    ([uri, access]) => uri.length > 0 && uri.length <= 1024 && (access === 'read' || access === 'write'),
  );
}

export function parseConnectorEntries(raw: unknown, ownerDid: string): ConnectorRegistrationEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectorRegistrationEntry[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.entryId !== 'string' ||
      !item.entryId ||
      item.entryId.length > 128 ||
      item.ownerDid !== ownerDid ||
      typeof item.clientId !== 'string' ||
      !item.clientId ||
      item.clientId.length > 512 ||
      typeof item.spiffeId !== 'string' ||
      !item.spiffeId.startsWith('spiffe://') ||
      item.spiffeId.length > 256 ||
      typeof item.displayName !== 'string' ||
      !item.displayName ||
      item.displayName.length > 120 ||
      typeof item.grantGeneration !== 'number' ||
      !Number.isSafeInteger(item.grantGeneration) ||
      item.grantGeneration < 1 ||
      (item.lineageGeneration !== undefined &&
        (typeof item.lineageGeneration !== 'number' ||
          !Number.isSafeInteger(item.lineageGeneration) ||
          item.lineageGeneration < 1)) ||
      (item.verifiedOrigin !== undefined &&
        (typeof item.verifiedOrigin !== 'string' || item.verifiedOrigin.length > 512)) ||
      (item.revokedAt !== undefined && (typeof item.revokedAt !== 'string' || item.revokedAt.length > 64)) ||
      !isBoundedStringArray(item.allowedProtocols, 128, 1024) ||
      !isBoundedStringArray(item.allowedMemoryScopes, 32, 64) ||
      (item.grantedScopes !== undefined && !isBoundedStringArray(item.grantedScopes, 32, 64)) ||
      (item.moduleAccess !== undefined && !isValidModuleAccessMap(item.moduleAccess))
    ) {
      continue;
    }
    out.push(structuredClone(item) as unknown as ConnectorRegistrationEntry);
  }
  return out;
}

function buildConnectorsPayload(entries: readonly ConnectorRegistrationEntry[]): {
  schemaVersion: 1;
  connectors: ConnectorRegistrationEntry[];
} {
  const connectors = entries.map(item => structuredClone(item)).sort((a, b) => a.entryId.localeCompare(b.entryId));
  while (Buffer.byteLength(JSON.stringify({ schemaVersion: 1, connectors }), 'utf8') > MAX_CONNECTORS_PAYLOAD_BYTES) {
    let oldestRevokedIdx = -1;
    let oldestRevokedTs = Number.POSITIVE_INFINITY;
    for (let i = 0; i < connectors.length; i += 1) {
      const item = connectors[i]!;
      if (!item.revokedAt) continue;
      const ts = parseEpochMs(item.revokedAt) ?? parseEpochMs(item.updatedAt) ?? 0;
      if (ts < oldestRevokedTs) {
        oldestRevokedTs = ts;
        oldestRevokedIdx = i;
      }
    }
    if (oldestRevokedIdx < 0) break;
    connectors.splice(oldestRevokedIdx, 1);
  }
  return { schemaVersion: 1, connectors };
}

function preferRecordByBaseOrTimestamp(
  local: Record<string, unknown>,
  remote: Record<string, unknown>,
  base?: Record<string, unknown>,
): Record<string, unknown> {
  if (base) {
    const baseJson = canonicalJson(base);
    if (canonicalJson(local) === baseJson) return remote;
    if (canonicalJson(remote) === baseJson) return local;
  }
  const localTs = parseEpochMs(local.updatedAt) ?? parseEpochMs(local.createdAt) ?? 0;
  const remoteTs = parseEpochMs(remote.updatedAt) ?? parseEpochMs(remote.createdAt) ?? 0;
  return remoteTs > localTs ? remote : local;
}

function mergeRecordsByIdThreeWay(
  baseItems: readonly unknown[],
  localItems: readonly unknown[],
  remoteItems: readonly unknown[],
): Record<string, unknown>[] {
  const toMap = (items: readonly unknown[]) => {
    const map = new Map<string, Record<string, unknown>>();
    for (const item of items) {
      if (isRecord(item) && typeof item.id === 'string' && item.id) map.set(item.id, item);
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
      merged.push(preferRecordByBaseOrTimestamp(local, remote, base));
    } else if (local && !remote) {
      if (!base || canonicalJson(local) !== canonicalJson(base)) merged.push(local);
    } else if (remote && !local) {
      if (!base || canonicalJson(remote) !== canonicalJson(base)) merged.push(remote);
    }
  }
  return merged;
}

function isConflictError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; dwnReply?: { code?: unknown } } | undefined;
  return e?.code === 'BACKGROUND_RECORD_CONFLICT' || e?.status === 409 || e?.dwnReply?.code === 409;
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
export function parseActiveMediaPointers(raw: unknown): ActiveMediaPointer[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ActiveMediaPointer[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      !isValidMediaPurchaseId(item.purchaseId) ||
      seen.has(item.purchaseId) ||
      (item.kind !== 'image' && item.kind !== 'video') ||
      typeof item.model !== 'string' ||
      !item.model.trim() ||
      item.model.length > 120 ||
      typeof item.filename !== 'string' ||
      !item.filename.trim() ||
      item.filename.length > MAX_MEDIA_FILENAME_CHARS ||
      typeof item.conversationId !== 'string' ||
      !item.conversationId.trim() ||
      item.conversationId.length > 200 ||
      typeof item.assistantMessageRecordId !== 'string' ||
      !item.assistantMessageRecordId.trim() ||
      item.assistantMessageRecordId.length > 200 ||
      typeof item.submitDeadlineAtMs !== 'number' ||
      !Number.isSafeInteger(item.submitDeadlineAtMs) ||
      item.submitDeadlineAtMs <= 0 ||
      typeof item.createdAt !== 'string' ||
      !item.createdAt.trim() ||
      item.createdAt.length > 64
    ) {
      continue;
    }
    seen.add(item.purchaseId);
    out.push({
      purchaseId: item.purchaseId,
      kind: item.kind,
      model: item.model.trim(),
      filename: item.filename.trim(),
      conversationId: item.conversationId.trim(),
      assistantMessageRecordId: item.assistantMessageRecordId.trim(),
      submitDeadlineAtMs: item.submitDeadlineAtMs,
      createdAt: item.createdAt.trim(),
    });
    if (out.length >= MAX_ACTIVE_MEDIA_ORDERS) break;
  }
  out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.purchaseId.localeCompare(b.purchaseId));
  return out;
}

function buildActiveMediaPayload(pointers: readonly ActiveMediaPointer[]): {
  schemaVersion: 1;
  pointers: ActiveMediaPointer[];
} {
  if (pointers.length > MAX_ACTIVE_MEDIA_ORDERS) {
    throw Object.assign(new TurnError(429, 'Too many active media generations are already in progress.'), {
      code: 'TOO_MANY_ACTIVE_MEDIA_ORDERS',
    });
  }
  const normalized = parseActiveMediaPointers(pointers);
  if (normalized.length !== pointers.length) {
    throw new TurnError(400, 'Invalid active media pointer state.');
  }
  const payload = { schemaVersion: 1 as const, pointers: normalized };
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_ACTIVE_MEDIA_PAYLOAD_BYTES) {
    throw Object.assign(new TurnError(429, 'Active media pointer index exceeded maximum size.'), {
      code: 'TOO_MANY_ACTIVE_MEDIA_ORDERS',
    });
  }
  return payload;
}

export class ConfidentialDwnStateSync {
  private readonly nowMs: () => number;
  private readonly debounceMs: number;
  private readonly activityDebounceMs: number;
  private readonly hydrateRetryDelaysMs: readonly number[];
  private readonly backgroundHydrateRetryBaseMs: number;
  private readonly slots: Record<ConfidentialStateDomain, DomainSyncSlot>;
  private activeMediaPointers: ActiveMediaPointer[] = [];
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
      connectors: { dirty: false, activityOnly: false, retryAttempts: 0 },
      media: { dirty: false, activityOnly: false, retryAttempts: 0 },
    };
  }

  isHydrated(): boolean {
    return this.hydrateState === 'hydrated';
  }

  /** True ONLY after a clean DWN hydration where `briand-state:media:v1` was read without error/schema block. */
  hasHydratedMedia(): boolean {
    return this.hydrateState === 'hydrated' && this.slots.media.blockedReason === undefined;
  }

  listActiveMedia(): ActiveMediaPointer[] {
    return this.activeMediaPointers.map(item => ({ ...item }));
  }

  isDomainBlocked(domain: ConfidentialStateDomain): boolean {
    return this.slots[domain].blockedReason !== undefined;
  }

  getBlockedDomains(): ConfidentialStateDomain[] {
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

    const latestByDomain = new Map<ConfidentialStateDomain, BackgroundDataRecord>();
    for (const rec of records) {
      if (!isRecord(rec.data) || typeof rec.data.key !== 'string') continue;
      const domain = DOMAIN_BY_STATE_KEY.get(rec.data.key);
      if (!domain) continue;
      if (domain === 'connectors' && !this.options.connectors) continue;
      const prev = latestByDomain.get(domain);
      if (!prev || Date.parse(rec.updatedAt) >= Date.parse(prev.updatedAt)) {
        latestByDomain.set(domain, rec);
      }
    }

    for (const [domain, rec] of latestByDomain.entries()) {
      const slot = this.slots[domain];
      const value = this.decodeDomainRecord(domain, slot, rec, 'hydrate');
      if (!value) continue;
      try {
        this.applyHydratedDomain(domain, value, slot.dirty, slot.activityOnly);
        slot.blockedReason = undefined;
        if (domain !== 'connectors' && domain !== 'media') {
          slot.baseValue = structuredClone(value);
          // Compute canonical snapshot from the live ledger state so unchanged domains skip redundant writes.
          // Leave lastSnapshot unset for dirty domains so delayed hydration persists merged local+remote state.
          if (!slot.dirty) {
            slot.lastSnapshot = canonicalJson(this.buildDomainValue(domain));
          }
        }
      } catch {
        slot.blockedReason = 'domain_error';
        this.warn('STATE_HYDRATE_DOMAIN_FAILED');
      }
    }

    this.hydrateState = 'hydrated';
    this.hydrateRetryAttempts = 0;
    for (const domain of LEDGER_DOMAINS) {
      if (this.slots[domain].dirty && !this.slots[domain].blockedReason && !this.disposed) {
        void this.triggerDomainWrite(domain);
      }
    }
    return true;
  }

  private decodeDomainRecord(
    domain: ConfidentialStateDomain,
    slot: DomainSyncSlot,
    rec: BackgroundDataRecord,
    phase: 'hydrate' | 'conflict',
  ): Record<string, unknown> | undefined {
    const prefix = phase === 'hydrate' ? 'STATE_HYDRATE' : 'STATE_CONFLICT';
    slot.recordId = rec.id;
    slot.dataCid = rec.dataCid;
    if (!isRecord(rec.data) || !isRecord(rec.data.value)) {
      slot.blockedReason = 'malformed';
      this.warn(`${prefix}_MALFORMED`);
      return undefined;
    }
    const rawValue = rec.data.value;
    if (rawValue.schemaVersion !== 1) {
      slot.blockedReason = 'unsupported_version';
      this.warn(`${prefix}_VERSION_UNSUPPORTED`);
      return undefined;
    }
    try {
      if (domain === 'media' && !Array.isArray(rawValue.pointers)) {
        slot.blockedReason = 'malformed';
        this.warn(`${prefix}_MALFORMED`);
        return undefined;
      }
      return domain === 'connectors'
        ? unsealConnectorsPayload(
            this.options.getKUser?.(),
            this.options.ownerDid,
            rawValue,
            Boolean(this.options.getKUser),
          )
        : rawValue;
    } catch {
      slot.blockedReason = 'malformed';
      this.warn(`${prefix}_MALFORMED`);
      return undefined;
    }
  }

  private upsertRoutinesAndSchedules(
    owner: string,
    routines: readonly unknown[],
    schedules: readonly unknown[],
    skip?: { routineIds: ReadonlySet<string>; scheduleIds: ReadonlySet<string> },
  ): void {
    const routineById = new Map<string, RoutineDefinition>();
    for (const raw of routines) {
      if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') continue;
      const routine = raw as unknown as RoutineDefinition;
      routineById.set(routine.id, routine);
      if (skip?.routineIds.has(routine.id)) continue;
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
      if (skip?.scheduleIds.has(rawSched.id)) continue;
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
  }

  private upsertDreamConfig(owner: string, rawConfig: Record<string, unknown>, nextRunAt: number | undefined): void {
    const intervalHours =
      typeof rawConfig.intervalHours === 'number' &&
      Number.isInteger(rawConfig.intervalHours) &&
      rawConfig.intervalHours >= 1 &&
      rawConfig.intervalHours <= 720
        ? rawConfig.intervalHours
        : 12;
    const mode: MemoryDreamConfig['mode'] = rawConfig.mode === 'review' ? 'review' : 'auto';
    const enabled = rawConfig.enabled !== false;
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

  private applyHydratedDomain(
    domain: ConfidentialStateDomain,
    value: Record<string, unknown>,
    localDirty = false,
    localActivityOnly = false,
  ): void {
    const owner = this.options.ownerDid;
    if (domain === 'connectors') {
      this.options.connectors?.replaceAll(parseConnectorEntries(value.connectors, owner));
      return;
    }
    if (domain === 'media') {
      this.activeMediaPointers = parseActiveMediaPointers(value.pointers);
      this.options.onMediaChange?.(this.listActiveMedia());
      return;
    }
    this.options.ledger.withStateChangeSuppressed(() => {
      if (domain === 'routines') {
        this.upsertRoutinesAndSchedules(
          owner,
          Array.isArray(value.routines) ? value.routines : [],
          Array.isArray(value.schedules) ? value.schedules : [],
          localDirty
            ? {
                routineIds: new Set(this.options.ledger.listRoutines(owner).map(item => item.id)),
                scheduleIds: new Set(this.options.ledger.listSchedules(owner).map(item => item.id)),
              }
            : undefined,
        );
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
          this.upsertDreamConfig(owner, value.config, parseEpochMs(value.nextRunAt));
        }
        if (value.lastActivityAt !== undefined || value.lastDreamAt !== undefined || value.dreamMeta !== undefined) {
          const remoteLastActivityAt = parseEpochMs(value.lastActivityAt) ?? 0;
          const remoteLastDreamAt = parseEpochMs(value.lastDreamAt) ?? 0;
          const current = localDirty ? this.options.ledger.getOwnerActivity(owner) : undefined;
          const lastActivityAt = current
            ? Math.max(current.lastActivityAt, remoteLastActivityAt)
            : remoteLastActivityAt;
          const lastDreamAt = current ? Math.max(current.lastDreamAt, remoteLastDreamAt) : remoteLastDreamAt;
          const remoteDreamMeta = sanitizeDreamRunMeta(value.dreamMeta, this.nowMs());
          const dreamMeta = localDirty
            ? mergeDreamRunMeta(current?.dreamMeta, remoteDreamMeta, this.nowMs())
            : remoteDreamMeta;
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
      const dreamMeta = sanitizeDreamRunMeta(activity.dreamMeta, this.nowMs());
      return {
        schemaVersion: 1,
        ...(config ? { config, nextRunAt: sched!.nextRunAt } : {}),
        lastActivityAt: activity.lastActivityAt,
        lastDreamAt: activity.lastDreamAt,
        ...(dreamMeta ? { dreamMeta } : {}),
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

  private mergeConflictAndApply(
    domain: LedgerStateDomain,
    baseValue: Record<string, unknown> | undefined,
    localValue: Record<string, unknown>,
    remoteValue: Record<string, unknown>,
  ): void {
    const owner = this.options.ownerDid;
    this.options.ledger.withStateChangeSuppressed(() => {
      if (domain === 'routines') {
        const mergedRoutines = mergeRecordsByIdThreeWay(
          Array.isArray(baseValue?.routines) ? baseValue.routines : [],
          Array.isArray(localValue.routines) ? localValue.routines : [],
          Array.isArray(remoteValue.routines) ? remoteValue.routines : [],
        );
        const mergedSchedules = mergeRecordsByIdThreeWay(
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
        this.upsertRoutinesAndSchedules(owner, mergedRoutines, mergedSchedules);
        return;
      }

      if (domain === 'briefings') {
        const mergedBriefings = mergeRecordsByIdThreeWay(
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
          const nextRunAt =
            localConfigJson !== baseConfigJson
              ? (parseEpochMs(localValue.nextRunAt) ?? parseEpochMs(remoteValue.nextRunAt))
              : (parseEpochMs(remoteValue.nextRunAt) ?? parseEpochMs(localValue.nextRunAt));
          this.upsertDreamConfig(owner, chosenConfig, nextRunAt);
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
        const localMeta = sanitizeDreamRunMeta(localValue.dreamMeta, this.nowMs());
        const remoteMeta = sanitizeDreamRunMeta(remoteValue.dreamMeta, this.nowMs());
        const dreamMeta =
          localMetaJson !== baseMetaJson
            ? mergeDreamRunMeta(localMeta, remoteMeta, this.nowMs())
            : mergeDreamRunMeta(remoteMeta, localMeta, this.nowMs());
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
        const mergedSubs = mergeRecordsByIdThreeWay(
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
      const key = ALL_STATE_KEY_BY_DOMAIN[domain];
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

  private async writeDomainRecordOnce(
    domain: ConfidentialStateDomain,
    slot: DomainSyncSlot,
    key: string,
    currentValue: Record<string, unknown>,
    attempt: number,
  ): Promise<{ ok: true; recordId: string; dataCid?: string } | { ok: false; missingKUser?: true }> {
    let storedValue = currentValue;
    if (domain === 'connectors' && this.options.getKUser) {
      const kUser = this.options.getKUser();
      if (!kUser || kUser.byteLength !== 32) {
        this.warn('STATE_CONNECTORS_MISSING_KUSER');
        return { ok: false, missingKUser: true };
      }
      storedValue = sealConnectorsPayload(kUser, this.options.ownerDid, currentValue);
    }
    const payload = { key, value: storedValue, updatedAt: new Date(this.nowMs()).toISOString() };
    const digestPrefix = createHash('sha256')
      .update(`${domain}\0${canonicalJson(currentValue)}`)
      .digest('hex')
      .slice(0, 16);
    const res = await this.options.dwnBackend.execute(
      {
        operation: 'commit',
        module: BRIAND_PRIVATE_PROTOCOL_URI,
        path: 'catalog',
        operationId: `state-${domain}-${this.nowMs()}-${digestPrefix}-${attempt}`,
        data: payload,
        tags: { key },
        ...(slot.recordId && slot.dataCid ? { recordId: slot.recordId, expectedDataCid: slot.dataCid } : {}),
      },
      () => {},
    );
    if (!res.committed || !res.recordId) return { ok: false };
    slot.recordId = res.recordId;
    if (res.dataCid) slot.dataCid = res.dataCid;
    return { ok: true, recordId: res.recordId, ...(res.dataCid ? { dataCid: res.dataCid } : {}) };
  }

  private async fetchLatestCatalogRecord(key: string): Promise<BackgroundDataRecord | undefined> {
    return (await this.queryCatalogRecords(key)).sort(
      (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
    )[0];
  }

  private async commitSnapshotWithCasRetry(
    domain: LedgerStateDomain,
    slot: DomainSyncSlot,
    key: string,
    initialValue: Record<string, unknown>,
  ): Promise<{ committed: true; committedValue: Record<string, unknown> } | { committed: false; blocked?: boolean }> {
    let currentValue = initialValue;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await this.writeDomainRecordOnce(domain, slot, key, currentValue, attempt);
        if (res.ok) return { committed: true, committedValue: currentValue };
        return { committed: false };
      } catch (err) {
        if (attempt < 2 && isConflictError(err)) {
          try {
            const latest = await this.fetchLatestCatalogRecord(key);
            if (latest) {
              const remoteValue = this.decodeDomainRecord(domain, slot, latest, 'conflict');
              if (!remoteValue) return { committed: false, blocked: true };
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

  /**
   * Copy-first, commit-then-swap transactional writer for `connectors` (`briand-state:connectors:v1`).
   * Never mutates live RAM before DWN confirms 200/202 (except adopting authoritative remote state on 409).
   */
  async commitConnectorsDraft(
    computeNext: (current: readonly ConnectorRegistrationEntry[]) => ConnectorRegistrationEntry[] | null,
    timeoutMs = 5_000,
  ): Promise<ConnectorRegistrationEntry[]> {
    if (this.disposed || !this.options.connectors) {
      throw new TurnError(503, 'Encrypted connector storage is unavailable.');
    }
    const slot = this.slots.connectors;

    const prevInFlight = slot.inFlight;
    let releaseQueue!: () => void;
    const queueBarrier = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });
    slot.inFlight = queueBarrier;
    let timedOut = false;

    const commitTask = (async (): Promise<ConnectorRegistrationEntry[]> => {
      try {
        if (prevInFlight) await prevInFlight.catch(() => {});
        if (this.disposed || !this.options.connectors) {
          throw new TurnError(503, 'Encrypted connector storage is unavailable.');
        }
        if (timedOut) {
          throw new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.');
        }
        if (this.hydrateState !== 'hydrated') {
          const hydrated = await this.hydrate();
          if (!hydrated || this.disposed) {
            this.warn('STATE_WRITE_BLOCKED_UNHYDRATED');
            this.scheduleBackgroundHydrateRetry();
            throw new TurnError(503, 'Encrypted connector storage is not hydrated yet. Please retry.');
          }
        }
        if (timedOut) {
          throw new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.');
        }
        if (slot.blockedReason) {
          this.warn('STATE_WRITE_BLOCKED_UNSUPPORTED_SCHEMA');
          throw new TurnError(503, 'Encrypted connector storage is blocked due to incompatible state.');
        }

        const currentEntries = this.options.connectors.list();
        const draftEntries = computeNext(currentEntries);
        if (draftEntries === null) return currentEntries;
        let currentValue = buildConnectorsPayload(draftEntries);

        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (timedOut) {
            throw new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.');
          }
          try {
            const res = await this.writeDomainRecordOnce(
              'connectors',
              slot,
              CONNECTORS_STATE_KEY,
              currentValue,
              attempt,
            );
            if (this.disposed) throw new TurnError(503, 'Encrypted connector storage shut down during write.');
            if (!res.ok) {
              throw new TurnError(
                503,
                res.missingKUser
                  ? 'Encrypted connector storage key is unavailable.'
                  : 'Could not persist connector change to encrypted storage. Please retry.',
              );
            }
            // Adopt an already-committed DWN write into RAM even if the caller timed out while in flight.
            const committedEntries = parseConnectorEntries(currentValue.connectors, this.options.ownerDid);
            this.options.connectors.replaceAll(committedEntries);
            return committedEntries.map(item => structuredClone(item));
          } catch (err) {
            if (err instanceof TurnError) throw err;
            if (attempt < 2 && isConflictError(err)) {
              if (timedOut) {
                throw new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.');
              }
              let latest: BackgroundDataRecord | undefined;
              try {
                latest = await this.fetchLatestCatalogRecord(CONNECTORS_STATE_KEY);
              } catch {
                throw new TurnError(503, 'Could not reconcile connector conflict in encrypted storage. Please retry.');
              }
              if (this.disposed) {
                throw new TurnError(503, 'Encrypted connector storage shut down during conflict merge.');
              }
              let remoteEntries: ConnectorRegistrationEntry[];
              let normalizedRemote: { schemaVersion: 1; connectors: ConnectorRegistrationEntry[] };
              if (latest) {
                const remoteValue = this.decodeDomainRecord('connectors', slot, latest, 'conflict');
                if (!remoteValue) throw new TurnError(503, 'Encrypted connector storage contains incompatible state.');
                remoteEntries = parseConnectorEntries(remoteValue.connectors, this.options.ownerDid);
                normalizedRemote = buildConnectorsPayload(remoteEntries);
              } else {
                slot.recordId = undefined;
                slot.dataCid = undefined;
                remoteEntries = [];
                normalizedRemote = buildConnectorsPayload(remoteEntries);
              }
              // Safe: adopt authoritative committed remote state into live RAM (never resurrects revoked entries).
              this.options.connectors.replaceAll(remoteEntries);
              if (timedOut) {
                throw new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.');
              }
              // Re-invoke `computeNext` directly on the authoritative remote state so concurrent edits or
              // revocations never silently drop the caller's mutation (and validation errors propagate cleanly).
              const nextEntries = computeNext(remoteEntries);
              if (nextEntries === null) {
                return remoteEntries.map(item => structuredClone(item));
              }
              const nextValue = buildConnectorsPayload(nextEntries);
              if (canonicalJson(nextValue) === canonicalJson(normalizedRemote)) {
                return remoteEntries.map(item => structuredClone(item));
              }
              currentValue = nextValue;
              continue;
            }
            if (isConflictError(err)) {
              throw new TurnError(
                409,
                'Connector state changed concurrently in encrypted storage. Please refresh and retry.',
              );
            }
            throw new TurnError(503, 'Could not persist connector change to encrypted storage. Please retry.');
          }
        }
        throw new TurnError(
          409,
          'Connector state changed concurrently in encrypted storage. Please refresh and retry.',
        );
      } finally {
        if (slot.inFlight === queueBarrier) slot.inFlight = undefined;
        releaseQueue();
      }
    })();

    // Prevent unhandled rejections if the caller times out while the in-flight DWN write settles later.
    commitTask.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        commitTask,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => {
              timedOut = true;
              reject(new TurnError(503, 'Timed out confirming connector change in encrypted storage. Please retry.'));
            },
            Math.max(50, timeoutMs),
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Explicitly awaited, CAS-confirmed transactional writer for `briand-state:media:v1`.
   * Modeled directly on `commitConnectorsDraft`: never debounced via `markDirty`, never
   * swallowed by `flush()`, enforces `MAX_ACTIVE_MEDIA_ORDERS = 16` (`<= 4 KiB`), and
   * updates live RAM strictly after DWN confirms the write (or adopts authoritative remote
   * state on 409 conflict before re-running `mutator`).
   */
  async commitActiveMedia(
    mutator: (current: readonly ActiveMediaPointer[]) => ActiveMediaPointer[] | null,
    timeoutMs = 5_000,
  ): Promise<ActiveMediaPointer[]> {
    if (this.disposed) {
      throw new TurnError(503, 'Encrypted media state storage is unavailable.');
    }
    const slot = this.slots.media;

    const prevInFlight = slot.inFlight;
    let releaseQueue!: () => void;
    const queueBarrier = new Promise<void>(resolve => {
      releaseQueue = resolve;
    });
    slot.inFlight = queueBarrier;
    let timedOut = false;

    const commitTask = (async (): Promise<ActiveMediaPointer[]> => {
      try {
        if (prevInFlight) await prevInFlight.catch(() => {});
        if (this.disposed) {
          throw new TurnError(503, 'Encrypted media state storage is unavailable.');
        }
        if (timedOut) {
          throw new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.');
        }
        if (this.hydrateState !== 'hydrated') {
          const hydrated = await this.hydrate();
          if (!hydrated || this.disposed) {
            this.warn('STATE_WRITE_BLOCKED_UNHYDRATED');
            this.scheduleBackgroundHydrateRetry();
            throw new TurnError(503, 'Encrypted media state storage is not hydrated yet. Please retry.');
          }
        }
        if (timedOut) {
          throw new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.');
        }
        if (slot.blockedReason) {
          this.warn('STATE_WRITE_BLOCKED_UNSUPPORTED_SCHEMA');
          throw new TurnError(503, 'Encrypted media state storage is blocked due to incompatible state.');
        }

        const currentPointers = this.listActiveMedia();
        const draftPointers = mutator(currentPointers);
        if (draftPointers === null) return currentPointers;
        let currentValue = buildActiveMediaPayload(draftPointers);
        if (canonicalJson(currentValue) === canonicalJson(buildActiveMediaPayload(currentPointers))) {
          return currentPointers;
        }

        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (timedOut) {
            throw new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.');
          }
          try {
            const res = await this.writeDomainRecordOnce('media', slot, MEDIA_STATE_KEY, currentValue, attempt);
            if (this.disposed) throw new TurnError(503, 'Encrypted media state storage shut down during write.');
            if (!res.ok) {
              throw new TurnError(503, 'Could not persist media state change to encrypted storage. Please retry.');
            }
            this.activeMediaPointers = parseActiveMediaPointers(currentValue.pointers);
            const snapshot = this.listActiveMedia();
            this.options.onMediaChange?.(snapshot);
            return snapshot;
          } catch (err) {
            if (err instanceof TurnError) throw err;
            if (attempt < 2 && isConflictError(err)) {
              if (timedOut) {
                throw new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.');
              }
              let latest: BackgroundDataRecord | undefined;
              try {
                latest = await this.fetchLatestCatalogRecord(MEDIA_STATE_KEY);
              } catch {
                throw new TurnError(503, 'Could not reconcile media state conflict in encrypted storage.');
              }
              if (this.disposed) {
                throw new TurnError(503, 'Encrypted media state storage shut down during conflict merge.');
              }
              let remotePointers: ActiveMediaPointer[];
              let normalizedRemote: { schemaVersion: 1; pointers: ActiveMediaPointer[] };
              if (latest) {
                const remoteValue = this.decodeDomainRecord('media', slot, latest, 'conflict');
                if (!remoteValue) {
                  throw new TurnError(503, 'Encrypted media state storage contains incompatible state.');
                }
                remotePointers = parseActiveMediaPointers(remoteValue.pointers);
                normalizedRemote = buildActiveMediaPayload(remotePointers);
              } else {
                slot.recordId = undefined;
                slot.dataCid = undefined;
                remotePointers = [];
                normalizedRemote = buildActiveMediaPayload(remotePointers);
              }
              this.activeMediaPointers = remotePointers;
              this.options.onMediaChange?.(this.listActiveMedia());
              if (timedOut) {
                throw new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.');
              }
              const nextPointers = mutator(this.listActiveMedia());
              if (nextPointers === null) {
                return this.listActiveMedia();
              }
              const nextValue = buildActiveMediaPayload(nextPointers);
              if (canonicalJson(nextValue) === canonicalJson(normalizedRemote)) {
                return this.listActiveMedia();
              }
              currentValue = nextValue;
              continue;
            }
            if (isConflictError(err)) {
              throw new TurnError(409, 'Media state changed concurrently in encrypted storage. Please retry.');
            }
            throw new TurnError(503, 'Could not persist media state change to encrypted storage. Please retry.');
          }
        }
        throw new TurnError(409, 'Media state changed concurrently in encrypted storage. Please retry.');
      } finally {
        if (slot.inFlight === queueBarrier) slot.inFlight = undefined;
        releaseQueue();
      }
    })();

    commitTask.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        commitTask,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => {
              timedOut = true;
              reject(new TurnError(503, 'Timed out confirming media state change in encrypted storage. Please retry.'));
            },
            Math.max(50, timeoutMs),
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async flush(timeoutMs = 5_000): Promise<void> {
    if (this.disposed) return;
    const writes: Promise<void>[] = [];
    for (const domain of LEDGER_DOMAINS) {
      const slot = this.slots[domain];
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      if (slot.dirty || slot.inFlight) {
        writes.push(this.triggerDomainWrite(domain));
      }
    }
    if (this.slots.connectors.inFlight) {
      writes.push(this.slots.connectors.inFlight);
    }
    if (this.slots.media.inFlight) {
      writes.push(this.slots.media.inFlight);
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
