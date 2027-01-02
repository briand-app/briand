import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import {
  CONFIG_CACHE_TTL_MS,
  DEFAULT_MINT_URL,
  MAX_PREPARED_BLIND_BATCHES,
  PREPARED_BLIND_EXPIRED_RETENTION_MS,
  PREPARED_BLIND_RECOVERY_TTL_MS,
  PREPARED_BLIND_STATE_KEY,
  RAW_TOKEN_BYTES,
  RSA_MODULUS_BYTES,
  formatKeyId,
  isBriandPlanToken,
  isDwnStorageToken,
  type BlindIssuerJwk,
  type BlindToken,
  type InviteInfo,
  type MintConfigDocument,
  type MintGrantSpec,
  type PreparedBlindState,
  type StorageLike,
  type StoredPreparedBlindBatch,
  type StoredPreparedBlindBatchMap,
} from './types';

export const INVITE_RECEIPT_EXPIRED_MESSAGE =
  "That invite code was already attempted here and the 5-minute recovery window has passed. Contact support with your Support ID if your plan didn't activate.";

export class MintProtocolError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'MintProtocolError';
  }
}

const cachedConfigs = new Map<string, { config: MintConfigDocument; fetchedAt: number }>();

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    },
  };
}

const fallbackStorage = createMemoryStorage();

export function resolveStorage(
  override?: StorageLike,
  kind: 'localStorage' | 'sessionStorage' = 'localStorage',
): StorageLike {
  if (override) return override;
  try {
    if (typeof globalThis !== 'undefined' && kind in globalThis && globalThis[kind]) {
      return globalThis[kind];
    }
  } catch {
    /* Restricted storage context */
  }
  return fallbackStorage;
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function parseErrorBody(res: Response): Promise<{ code?: string; detail: string }> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as { detail?: string; message?: string; error?: string; code?: string };
    return {
      code: typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : undefined,
      detail: parsed.detail || parsed.message || parsed.error || parsed.code || text || `HTTP ${res.status}`,
    };
  } catch {
    return { detail: text || `HTTP ${res.status}` };
  }
}

export function clearMintConfigCache(): void {
  cachedConfigs.clear();
}

export interface FetchMintConfigOptions {
  forceRefresh?: boolean;
  cache?: RequestCache;
}

export async function fetchMintConfig(
  mintUrl: string = DEFAULT_MINT_URL,
  fetchFn: typeof fetch = fetch,
  options: FetchMintConfigOptions | boolean = {},
): Promise<MintConfigDocument> {
  const normalizedOpts: FetchMintConfigOptions = typeof options === 'boolean' ? { forceRefresh: options } : options;
  const forceRefresh = Boolean(normalizedOpts.forceRefresh || normalizedOpts.cache === 'no-store');
  const base = normalizeBaseUrl(mintUrl);
  const now = Date.now();
  const cached = cachedConfigs.get(base);
  if (!forceRefresh && cached && now - cached.fetchedAt < CONFIG_CACHE_TTL_MS) {
    return cached.config;
  }

  const init: RequestInit | undefined =
    normalizedOpts.cache !== undefined || forceRefresh ? { cache: normalizedOpts.cache ?? 'no-store' } : undefined;

  const res = init
    ? await fetchFn(`${base}/.well-known/mint-config.json`, init)
    : await fetchFn(`${base}/.well-known/mint-config.json`);
  if (!res.ok) {
    const err = await parseErrorBody(res);
    throw new MintProtocolError(
      `Could not load invite configuration (${res.status}): ${err.detail}`,
      res.status,
      err.code,
    );
  }
  const config = (await res.json()) as MintConfigDocument;
  if (!config || config.version !== 2 || !Array.isArray(config.keys)) {
    throw new MintProtocolError('Unsupported invite issuer configuration version.', 502, 'UnsupportedMintConfig');
  }
  cachedConfigs.set(base, { config, fetchedAt: now });
  return config;
}

async function fetchJwksFallback(mintUrl: string, fetchFn: typeof fetch): Promise<BlindIssuerJwk[]> {
  try {
    const res = await fetchFn(`${normalizeBaseUrl(mintUrl)}/.well-known/jwks.json`, { cache: 'no-store' });
    if (!res.ok) return [];
    const body = (await res.json()) as { keys?: BlindIssuerJwk[] };
    return Array.isArray(body?.keys) ? body.keys : [];
  } catch {
    return [];
  }
}

export async function inspectInvite(
  inviteCode: string,
  options: { mintUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<InviteInfo> {
  const code = inviteCode.trim();
  if (!code) {
    throw new MintProtocolError('Enter an invite code first.', 400, 'InviteCodeRequired');
  }
  const base = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(`${base}/v1/invites/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  });
  if (!res.ok) {
    const err = await parseErrorBody(res);
    if (res.status === 404 || err.code === 'InviteNotFound') {
      throw new MintProtocolError('That invite code is invalid, already used, or expired.', 404, 'InviteNotFound');
    }
    throw new MintProtocolError(`Could not check invite (${res.status}): ${err.detail}`, res.status, err.code);
  }
  const data = (await res.json()) as Partial<InviteInfo>;
  const grants = Array.isArray(data.grants)
    ? data.grants.filter((g): g is MintGrantSpec =>
        Boolean(
          g &&
            typeof g === 'object' &&
            typeof g.aud === 'string' &&
            g.aud.trim().length > 0 &&
            typeof g.unit === 'string' &&
            g.unit.trim().length > 0 &&
            typeof g.count === 'number' &&
            Number.isInteger(g.count) &&
            g.count > 0,
        ),
      )
    : [];
  return {
    valid: Boolean(data.valid),
    template: typeof data.template === 'string' ? data.template : '',
    label: typeof data.label === 'string' ? data.label : '',
    grants,
    remainingUses: typeof data.remainingUses === 'number' ? data.remainingUses : 0,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : null,
  };
}

export function expandGrantSpecs(grants: readonly MintGrantSpec[]): Array<{ aud: string; unit: string }> {
  const expanded: Array<{ aud: string; unit: string }> = [];
  for (const grant of grants) {
    const count = Number.isInteger(grant.count) && grant.count > 0 ? grant.count : 0;
    for (let i = 0; i < count; i += 1) {
      expanded.push({ aud: grant.aud, unit: grant.unit });
    }
  }
  return expanded;
}

function findActiveKey(config: MintConfigDocument, aud: string, unit: string): BlindIssuerJwk | undefined {
  const expectedKid = formatKeyId(aud, unit, config.currentEpoch);
  return (
    config.keys.find(entry => entry.kid === expectedKid && entry.active) ??
    config.keys.find(entry => entry.aud === aud && entry.unit === unit && entry.active)
  );
}

/**
 * Pre-consumption check: verify ALL grants have active signing keys in `mint-config.json`
 * BEFORE blinding or touching `POST /v1/invites/redeem`.
 */
export function verifyGrantsHaveActiveKeys(grants: readonly MintGrantSpec[], config: MintConfigDocument): void {
  const expanded = expandGrantSpecs(grants);
  if (expanded.length === 0) {
    throw new MintProtocolError('This invite does not contain any valid grants.', 400, 'EmptyInviteGrants');
  }
  const missing: string[] = [];
  for (const spec of expanded) {
    if (!findActiveKey(config, spec.aud, spec.unit)) {
      const label = `${spec.aud}:${spec.unit}`;
      if (!missing.includes(label)) missing.push(label);
    }
  }
  if (missing.length > 0) {
    throw new MintProtocolError(
      `Invite issuer has no active signing key for ${missing.join(', ')}. Please try again shortly.`,
      503,
      'MissingActiveKey',
    );
  }
}

async function importPublicKey(jwk: BlindIssuerJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg, ext: true },
    { name: 'RSA-PSS', hash: 'SHA-384' },
    true,
    ['verify'],
  );
}

function isValidPreparedState(item: unknown): item is PreparedBlindState {
  const s = item as Partial<PreparedBlindState> | null;
  return Boolean(
    s &&
      typeof s === 'object' &&
      typeof s.inviteCodeHash === 'string' &&
      s.inviteCodeHash.length > 0 &&
      typeof s.kid === 'string' &&
      s.kid.length > 0 &&
      typeof s.aud === 'string' &&
      typeof s.unit === 'string' &&
      typeof s.preparedMsg === 'string' &&
      s.preparedMsg.length > 0 &&
      typeof s.blindedMsg === 'string' &&
      s.blindedMsg.length > 0 &&
      typeof s.inv === 'string' &&
      s.inv.length > 0,
  );
}

function isValidStoredPreparedBlindBatch(item: unknown): item is StoredPreparedBlindBatch {
  const parsed = item as Partial<StoredPreparedBlindBatch> | null;
  return Boolean(
    parsed &&
      typeof parsed === 'object' &&
      typeof parsed.inviteCodeHash === 'string' &&
      parsed.inviteCodeHash.length > 0 &&
      typeof parsed.mintUrl === 'string' &&
      parsed.mintUrl.trim().length > 0 &&
      typeof parsed.createdAtMs === 'number' &&
      Number.isFinite(parsed.createdAtMs) &&
      (parsed.lastAttemptAtMs === undefined ||
        (typeof parsed.lastAttemptAtMs === 'number' && Number.isFinite(parsed.lastAttemptAtMs))) &&
      Array.isArray(parsed.states) &&
      parsed.states.length > 0 &&
      parsed.states.every(isValidPreparedState),
  );
}

export function getPreparedBlindBatchLastAttemptAtMs(
  batch: Pick<StoredPreparedBlindBatch, 'createdAtMs' | 'lastAttemptAtMs'>,
): number {
  return typeof batch.lastAttemptAtMs === 'number' && Number.isFinite(batch.lastAttemptAtMs)
    ? batch.lastAttemptAtMs
    : batch.createdAtMs;
}

export function isPreparedBlindBatchResumable(
  batch: Pick<StoredPreparedBlindBatch, 'createdAtMs' | 'lastAttemptAtMs'>,
  nowMs: number = Date.now(),
): boolean {
  return nowMs - getPreparedBlindBatchLastAttemptAtMs(batch) <= PREPARED_BLIND_RECOVERY_TTL_MS;
}

export function preparedBlindBatchKey(mintUrl: string, inviteCodeHash: string): string {
  return `${normalizeBaseUrl(mintUrl)}::${inviteCodeHash}`;
}

function prunePreparedBlindBatchEntries(
  rawEntries: readonly StoredPreparedBlindBatch[],
  nowMs: number,
): Record<string, StoredPreparedBlindBatch> {
  const deduped = new Map<string, { batch: StoredPreparedBlindBatch; order: number }>();
  let order = 0;
  for (const item of rawEntries) {
    if (!isValidStoredPreparedBlindBatch(item)) continue;
    const lastAttemptAtMs = getPreparedBlindBatchLastAttemptAtMs(item);
    if (nowMs - lastAttemptAtMs > PREPARED_BLIND_EXPIRED_RETENTION_MS) continue;
    const normalizedMintUrl = normalizeBaseUrl(item.mintUrl);
    const key = preparedBlindBatchKey(normalizedMintUrl, item.inviteCodeHash);
    const normalized: StoredPreparedBlindBatch =
      normalizedMintUrl === item.mintUrl ? item : { ...item, mintUrl: normalizedMintUrl };
    const existing = deduped.get(key);
    if (!existing || lastAttemptAtMs >= getPreparedBlindBatchLastAttemptAtMs(existing.batch)) {
      deduped.set(key, { batch: normalized, order: order++ });
    }
  }
  const sorted = [...deduped.entries()]
    .sort(
      ([, a], [, b]) =>
        getPreparedBlindBatchLastAttemptAtMs(a.batch) - getPreparedBlindBatchLastAttemptAtMs(b.batch) ||
        a.batch.createdAtMs - b.batch.createdAtMs ||
        a.order - b.order,
    )
    .slice(-MAX_PREPARED_BLIND_BATCHES);
  const result: Record<string, StoredPreparedBlindBatch> = {};
  for (const [key, { batch }] of sorted) {
    result[key] = batch;
  }
  return result;
}

function persistPreparedBlindBatchMap(
  entries: Record<string, StoredPreparedBlindBatch>,
  storage: StorageLike,
  nowMs: number,
): Record<string, StoredPreparedBlindBatch> {
  const pruned = prunePreparedBlindBatchEntries(Object.values(entries), nowMs);
  if (Object.keys(pruned).length === 0) {
    storage.removeItem(PREPARED_BLIND_STATE_KEY);
  } else {
    storage.setItem(
      PREPARED_BLIND_STATE_KEY,
      JSON.stringify({ entries: pruned } satisfies StoredPreparedBlindBatchMap),
    );
  }
  return pruned;
}

export function readRetainedPreparedBlindBatches(
  storage?: StorageLike,
  nowMs?: number,
): Record<string, StoredPreparedBlindBatch> {
  const resolved = resolveStorage(storage);
  const effectiveNow = nowMs ?? Date.now();
  const shouldPruneStorage = nowMs === undefined;
  let raw: string | null;
  try {
    raw = resolved.getItem(PREPARED_BLIND_STATE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (shouldPruneStorage) {
      try {
        resolved.removeItem(PREPARED_BLIND_STATE_KEY);
      } catch {
        /* Ignore storage cleanup failures on read */
      }
    }
    return {};
  }

  let candidates: StoredPreparedBlindBatch[] = [];
  let needsRewrite = false;

  if (
    parsed &&
    typeof parsed === 'object' &&
    'entries' in parsed &&
    (parsed as { entries?: unknown }).entries &&
    typeof (parsed as { entries?: unknown }).entries === 'object' &&
    !Array.isArray((parsed as { entries?: unknown }).entries)
  ) {
    const rawMap = (parsed as { entries: Record<string, unknown> }).entries;
    const rawKeys = Object.keys(rawMap);
    for (const [entryKey, value] of Object.entries(rawMap)) {
      if (!isValidStoredPreparedBlindBatch(value)) {
        needsRewrite = true;
        continue;
      }
      const canonicalKey = preparedBlindBatchKey(value.mintUrl, value.inviteCodeHash);
      if (entryKey !== canonicalKey || value.mintUrl !== normalizeBaseUrl(value.mintUrl)) {
        needsRewrite = true;
      }
      candidates.push(value);
    }
    if (candidates.length !== rawKeys.length) {
      needsRewrite = true;
    }
  } else if (isValidStoredPreparedBlindBatch(parsed)) {
    // Gracefully upgrade any valid unexpired legacy single-entry shape into the keyed map.
    candidates = [parsed];
    needsRewrite = true;
  } else {
    if (shouldPruneStorage) {
      try {
        resolved.removeItem(PREPARED_BLIND_STATE_KEY);
      } catch {
        /* Ignore storage cleanup failures on read */
      }
    }
    return {};
  }

  const pruned = prunePreparedBlindBatchEntries(candidates, effectiveNow);
  if (Object.keys(pruned).length !== candidates.length) {
    needsRewrite = true;
  }
  if (shouldPruneStorage && needsRewrite) {
    try {
      persistPreparedBlindBatchMap(pruned, resolved, effectiveNow);
    } catch {
      /* Ignore storage cleanup failures on read */
    }
  }
  return pruned;
}

export function readRetainedPreparedBlindBatch(
  mintUrl: string,
  inviteCodeHash: string,
  storage?: StorageLike,
  nowMs?: number,
): StoredPreparedBlindBatch | null {
  const entries = readRetainedPreparedBlindBatches(storage, nowMs);
  return entries[preparedBlindBatchKey(mintUrl, inviteCodeHash)] ?? null;
}

export function readPreparedBlindBatches(
  storage?: StorageLike,
  nowMs?: number,
): Record<string, StoredPreparedBlindBatch> {
  const effectiveNow = nowMs ?? Date.now();
  const retained = readRetainedPreparedBlindBatches(storage, nowMs);
  const resumable: Record<string, StoredPreparedBlindBatch> = {};
  for (const [key, batch] of Object.entries(retained)) {
    if (isPreparedBlindBatchResumable(batch, effectiveNow)) {
      resumable[key] = batch;
    }
  }
  return resumable;
}

export function readPreparedBlindBatch(
  mintUrl: string,
  inviteCodeHash: string,
  storage?: StorageLike,
  nowMs?: number,
): StoredPreparedBlindBatch | null {
  const entries = readPreparedBlindBatches(storage, nowMs);
  return entries[preparedBlindBatchKey(mintUrl, inviteCodeHash)] ?? null;
}

export function writePreparedBlindBatch(batch: StoredPreparedBlindBatch, storage?: StorageLike, nowMs?: number): void {
  const resolved = resolveStorage(storage);
  const effectiveNow = nowMs ?? Date.now();
  const entries = readRetainedPreparedBlindBatches(resolved, effectiveNow);
  const normalized: StoredPreparedBlindBatch = { ...batch, mintUrl: normalizeBaseUrl(batch.mintUrl) };
  const key = preparedBlindBatchKey(normalized.mintUrl, normalized.inviteCodeHash);
  // Delete before re-inserting so the newly written entry is newest on timestamp ties.
  delete entries[key];
  entries[key] = normalized;
  persistPreparedBlindBatchMap(entries, resolved, effectiveNow);
}

export function removePreparedBlindBatch(
  mintUrl: string,
  inviteCodeHash: string,
  storage?: StorageLike,
  nowMs?: number,
): void {
  const resolved = resolveStorage(storage);
  const effectiveNow = nowMs ?? Date.now();
  const entries = readRetainedPreparedBlindBatches(resolved, nowMs);
  const key = preparedBlindBatchKey(mintUrl, inviteCodeHash);
  if (!(key in entries)) {
    if (Object.keys(entries).length === 0) resolved.removeItem(PREPARED_BLIND_STATE_KEY);
    return;
  }
  delete entries[key];
  persistPreparedBlindBatchMap(entries, resolved, effectiveNow);
}

export function grantsFromPreparedStates(states: readonly PreparedBlindState[]): MintGrantSpec[] {
  const counts = new Map<string, MintGrantSpec>();
  for (const state of states) {
    const key = `${state.aud}:${state.unit}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { aud: state.aud, unit: state.unit, count: 1 });
  }
  return [...counts.values()];
}

/**
 * Returns the saved `StoredPreparedBlindBatch` if it matches `inviteCode` and `mintUrl`
 * and is still within Mint's 5-minute `redeemIdempotency` recovery window.
 */
export async function findMatchingPreparedBatch(
  inviteCode: string,
  options: { mintUrl?: string; storage?: StorageLike; nowMs?: number } = {},
): Promise<StoredPreparedBlindBatch | null> {
  const code = inviteCode.trim();
  if (!code) return null;
  const mintUrl = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);
  const codeHash = await sha256Hex(code);
  return readPreparedBlindBatch(mintUrl, codeHash, options.storage, options.nowMs);
}

export async function hasMatchingPreparedBatch(
  inviteCode: string,
  mintUrl?: string,
  storage?: StorageLike,
  nowMs?: number,
): Promise<boolean> {
  return Boolean(await findMatchingPreparedBatch(inviteCode, { mintUrl, storage, nowMs }));
}

async function findRetainedPreparedBatch(
  inviteCode: string,
  options: { mintUrl?: string; storage?: StorageLike; nowMs?: number } = {},
): Promise<StoredPreparedBlindBatch | null> {
  const code = inviteCode.trim();
  if (!code) return null;
  const mintUrl = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);
  const codeHash = await sha256Hex(code);
  return readRetainedPreparedBlindBatch(mintUrl, codeHash, options.storage, options.nowMs);
}

/**
 * Inspects an invite code for UI verification and redemption.
 * - Within 5 minutes of the last redeem attempt: resumes a matching `PreparedBlindBatch`
 *   even when `/v1/invites/info` returns `valid: false` or `remainingUses <= 0`.
 * - Between 5 minutes and 24 hours after the last redeem attempt: does NOT resume, and
 *   surfaces Support ID recovery guidance when `/v1/invites/info` reports the invite exhausted.
 */
export async function inspectInviteForRedemption(
  inviteCode: string,
  options: { mintUrl?: string; fetchFn?: typeof fetch; storage?: StorageLike; nowMs?: number } = {},
): Promise<InviteInfo> {
  const code = inviteCode.trim();
  if (!code) {
    throw new MintProtocolError('Enter an invite code first.', 400, 'InviteCodeRequired');
  }
  const retainedBatch = await findRetainedPreparedBatch(code, options);
  const effectiveNow = options.nowMs ?? Date.now();
  const matchingBatch =
    retainedBatch && isPreparedBlindBatchResumable(retainedBatch, effectiveNow) ? retainedBatch : null;
  const hasExpiredBatch = Boolean(retainedBatch && !matchingBatch);
  try {
    const info = await inspectInvite(code, options);
    if (matchingBatch) {
      const batchGrants = grantsFromPreparedStates(matchingBatch.states);
      const grants = info.grants.length > 0 ? info.grants : batchGrants;
      const grantsCompatible =
        info.grants.length === 0 ||
        multisetSignature(matchingBatch.states) === multisetSignature(expandGrantSpecs(info.grants));
      if (grantsCompatible && (!info.valid || info.remainingUses <= 0)) {
        return {
          ...info,
          valid: true,
          grants,
          resumable: true,
        };
      }
      if (grantsCompatible) {
        return {
          ...info,
          grants,
          resumable: true,
        };
      }
    } else if (hasExpiredBatch && (!info.valid || info.remainingUses <= 0)) {
      throw new MintProtocolError(INVITE_RECEIPT_EXPIRED_MESSAGE, 409, 'InviteReceiptExpired');
    }
    return info;
  } catch (err) {
    if (matchingBatch) {
      return {
        valid: true,
        template: '',
        label: 'Resume activation',
        grants: grantsFromPreparedStates(matchingBatch.states),
        remainingUses: 0,
        expiresAt: null,
        resumable: true,
      };
    }
    throw err;
  }
}

function multisetSignature(items: ReadonlyArray<{ aud: string; unit: string }>): string {
  return items
    .map(item => `${item.aud}:${item.unit}`)
    .sort()
    .join('|');
}

async function createPreparedStates(
  inviteCodeHash: string,
  grants: readonly MintGrantSpec[],
  config: MintConfigDocument,
): Promise<PreparedBlindState[]> {
  verifyGrantsHaveActiveKeys(grants, config);
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const expanded = expandGrantSpecs(grants);
  const keyCache = new Map<string, CryptoKey>();
  const states: PreparedBlindState[] = [];

  for (const spec of expanded) {
    const jwk = findActiveKey(config, spec.aud, spec.unit);
    if (!jwk) {
      throw new MintProtocolError(
        `Invite issuer has no active signing key for ${spec.aud}:${spec.unit}.`,
        503,
        'MissingActiveKey',
      );
    }
    let publicKey = keyCache.get(jwk.kid);
    if (!publicKey) {
      publicKey = await importPublicKey(jwk);
      keyCache.set(jwk.kid, publicKey);
    }
    const raw = crypto.getRandomValues(new Uint8Array(RAW_TOKEN_BYTES));
    const preparedMsg = suite.prepare(raw);
    const { blindedMsg, inv } = await suite.blind(publicKey, preparedMsg);
    states.push({
      inviteCodeHash,
      kid: jwk.kid,
      aud: spec.aud,
      unit: spec.unit,
      preparedMsg: toBase64Url(preparedMsg),
      blindedMsg: toBase64Url(blindedMsg),
      inv: toBase64Url(inv),
    });
  }
  return states;
}

async function finalizePreparedStates(params: {
  states: readonly PreparedBlindState[];
  signatures: ReadonlyArray<{ kid: string; blindSig: string }>;
  config: MintConfigDocument;
  mintUrl: string;
  fetchFn: typeof fetch;
}): Promise<BlindToken[]> {
  const { states, signatures, config, mintUrl, fetchFn } = params;
  if (!Array.isArray(signatures) || signatures.length !== states.length) {
    throw new MintProtocolError(
      `Expected ${states.length} blind signature(s), received ${signatures?.length ?? 0}.`,
      502,
      'SignatureCountMismatch',
    );
  }
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const keyByKid = new Map<string, BlindIssuerJwk>(config.keys.map(k => [k.kid, k]));
  let jwksLoaded = false;
  const importedKeys = new Map<string, CryptoKey>();
  const tokens: BlindToken[] = [];

  for (let i = 0; i < states.length; i += 1) {
    const slot = states[i]!;
    const sigItem = signatures[i]!;
    if (sigItem.kid !== slot.kid) {
      throw new MintProtocolError(
        `Signature key mismatch at slot ${i}: expected ${slot.kid}, got ${sigItem.kid}.`,
        502,
        'SignatureKeyMismatch',
      );
    }
    let jwk = keyByKid.get(slot.kid);
    if (!jwk && !jwksLoaded) {
      jwksLoaded = true;
      for (const extra of await fetchJwksFallback(mintUrl, fetchFn)) {
        keyByKid.set(extra.kid, extra);
      }
      jwk = keyByKid.get(slot.kid);
    }
    if (!jwk) {
      throw new MintProtocolError(`Missing public verification key for ${slot.kid}.`, 502, 'MissingPublicKey');
    }
    let publicKey = importedKeys.get(slot.kid);
    if (!publicKey) {
      publicKey = await importPublicKey(jwk);
      importedKeys.set(slot.kid, publicKey);
    }
    const blindSig = fromBase64Url(sigItem.blindSig);
    if (blindSig.byteLength !== RSA_MODULUS_BYTES) {
      throw new MintProtocolError(
        `Invalid blind signature length (${blindSig.byteLength} bytes).`,
        502,
        'InvalidBlindSignatureLength',
      );
    }
    const preparedMsg = fromBase64Url(slot.preparedMsg);
    const inv = fromBase64Url(slot.inv);
    const sig = await suite.finalize(publicKey, preparedMsg, blindSig, inv);
    tokens.push({
      kid: slot.kid,
      msg: slot.preparedMsg,
      sig: toBase64Url(sig),
    });
  }
  return tokens;
}

export interface RedeemTypedInviteResult {
  mintUrl: string;
  template: string;
  label: string;
  tokens: BlindToken[];
  dwnTokens: BlindToken[];
  aiTokens: BlindToken[];
}

const PERMANENT_INVITE_ERROR_CODES = new Set(['GrantMismatch', 'InviteDisabled', 'InviteNotFound', 'InviteExpired']);

/**
 * 1-RT Mint v2 typed blind invite redemption with:
 * - pre-consumption active-key verification for every grant,
 * - local `PreparedBlindState[]` persistence BEFORE `POST /v1/invites/redeem` so retries resend
 *   identical `outputs` to hit Mint's 5-minute `redeemIdempotency` receipt,
 * - clear reissue/support error if retry happens after the 5-minute receipt expires,
 * - automatic single `no-store` `mint-config.json` refetch + re-blind retry on `400 InvalidOutputKey`
 *   at quarter rollover, and
 * - wiping `inv` ONLY after `onTokensUnblinded` persists the unblinded tokens.
 */
export async function redeemTypedInvite(params: {
  inviteCode: string;
  inviteInfo?: InviteInfo;
  mintUrl?: string;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
  storage?: StorageLike;
  nowMs?: number;
  onTokensUnblinded?: (result: RedeemTypedInviteResult) => void;
}): Promise<RedeemTypedInviteResult> {
  const code = params.inviteCode.trim();
  if (!code) {
    throw new MintProtocolError('Enter an invite code first.', 400, 'InviteCodeRequired');
  }
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = params.fetchFn ?? fetch;
  const storage = resolveStorage(params.storage);
  const getNow = () => params.nowMs ?? Date.now();
  const inviteCodeHash = await sha256Hex(code);

  let config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn));
  const retainedBatch = readRetainedPreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
  const savedBatch = retainedBatch && isPreparedBlindBatchResumable(retainedBatch, getNow()) ? retainedBatch : null;
  const hasMatchingSavedBatch = Boolean(savedBatch);
  const hasExpiredSavedBatch = Boolean(retainedBatch && !savedBatch);

  let info = params.inviteInfo;
  if (!info) {
    try {
      info = await inspectInvite(code, { mintUrl, fetchFn });
    } catch (err) {
      // If we have a matching saved PreparedBlindState[] for a prior interrupted attempt,
      // proceed straight to /v1/invites/redeem so Mint's 5m redeemIdempotency can replay
      // even when remainingUses already reached 0 or /info failed transiently.
      if (!hasMatchingSavedBatch) throw err;
    }
  }

  let states: PreparedBlindState[];
  let activeBatch: StoredPreparedBlindBatch;
  let reusedState = false;

  if (
    hasMatchingSavedBatch &&
    savedBatch &&
    (!info ||
      info.grants.length === 0 ||
      multisetSignature(savedBatch.states) === multisetSignature(expandGrantSpecs(info.grants)))
  ) {
    states = savedBatch.states;
    activeBatch = savedBatch;
    reusedState = true;
  } else {
    if (!info || !info.valid || info.remainingUses <= 0) {
      if (hasExpiredSavedBatch) {
        throw new MintProtocolError(INVITE_RECEIPT_EXPIRED_MESSAGE, 409, 'InviteReceiptExpired');
      }
      throw new MintProtocolError('That invite code is invalid, already used, or expired.', 409, 'InviteExhausted');
    }
    states = await createPreparedStates(inviteCodeHash, info.grants, config);
    const createdAtMs = getNow();
    activeBatch = { inviteCodeHash, mintUrl, createdAtMs, lastAttemptAtMs: createdAtMs, states };
  }

  const sendRedeem = async (batch: StoredPreparedBlindBatch, preserveLastAttemptAt = false) => {
    const attemptAtMs = preserveLastAttemptAt ? getPreparedBlindBatchLastAttemptAtMs(batch) : getNow();
    const updatedBatch: StoredPreparedBlindBatch = { ...batch, lastAttemptAtMs: attemptAtMs };
    writePreparedBlindBatch(updatedBatch, storage, params.nowMs);
    return fetchFn(`${mintUrl}/v1/invites/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        inviteCode: code,
        outputs: updatedBatch.states.map(slot => ({ kid: slot.kid, blindedMsg: slot.blindedMsg })),
      }),
    });
  };

  let res = await sendRedeem(activeBatch, !reusedState);

  // Quarter rollover handling: Mint checks redeemIdempotency FIRST and rejects InvalidOutputKey
  // pre-consumption. Refetch mint-config.json with cache: 'no-store', re-blind once, and retry!
  if (res.status === 400) {
    const err = await parseErrorBody(res);
    if (err.code === 'InvalidOutputKey') {
      removePreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
      config = await fetchMintConfig(mintUrl, fetchFn, { forceRefresh: true, cache: 'no-store' });
      const grantsForRetry: MintGrantSpec[] =
        info && info.grants.length > 0 ? info.grants : grantsFromPreparedStates(states);
      states = await createPreparedStates(inviteCodeHash, grantsForRetry, config);
      reusedState = false;
      const retryAtMs = getNow();
      activeBatch = { inviteCodeHash, mintUrl, createdAtMs: retryAtMs, lastAttemptAtMs: retryAtMs, states };
      res = await sendRedeem(activeBatch, true);
    } else {
      if (err.code && PERMANENT_INVITE_ERROR_CODES.has(err.code)) {
        removePreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
      }
      throw new MintProtocolError(`Could not redeem invite (${res.status}): ${err.detail}`, res.status, err.code);
    }
  }

  if (!res.ok) {
    const err = await parseErrorBody(res);
    if (res.status === 409 && (err.code === 'InviteExhausted' || !err.code) && (reusedState || hasExpiredSavedBatch)) {
      removePreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
      throw new MintProtocolError(INVITE_RECEIPT_EXPIRED_MESSAGE, 409, 'InviteReceiptExpired');
    }
    if (
      res.status === 403 ||
      res.status === 404 ||
      res.status === 409 ||
      res.status === 410 ||
      (err.code && PERMANENT_INVITE_ERROR_CODES.has(err.code))
    ) {
      removePreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
    }
    if (res.status === 404 || res.status === 409 || res.status === 410) {
      throw new MintProtocolError('That invite code is invalid, already used, or expired.', res.status, err.code);
    }
    throw new MintProtocolError(`Could not redeem invite (${res.status}): ${err.detail}`, res.status, err.code);
  }

  const body = (await res.json()) as { signatures: Array<{ kid: string; blindSig: string }> };
  const tokens = await finalizePreparedStates({
    states,
    signatures: body.signatures,
    config,
    mintUrl,
    fetchFn,
  });

  const result: RedeemTypedInviteResult = {
    mintUrl,
    template: info?.template ?? '',
    label: info?.label ?? '',
    tokens,
    dwnTokens: tokens.filter(isDwnStorageToken),
    aiTokens: tokens.filter(isBriandPlanToken),
  };

  // Persist unblinded tokens via callback BEFORE wiping `inv` for this invite!
  params.onTokensUnblinded?.(result);
  removePreparedBlindBatch(mintUrl, inviteCodeHash, storage, params.nowMs);
  return result;
}
