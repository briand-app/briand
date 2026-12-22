import { RSABSSA } from '@cloudflare/blindrsa-ts';
import type { AccountEntitlementOverview } from '@briand/shared/account-overview';
import type { RedeemEntitlementsResponse } from './api';
import { withBrowserLock } from './browser-lock';
import { DEFAULT_WALLET_URL } from './wallet-config';

const rawMintEnv =
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MINT_URL;

export const DEFAULT_MINT_URL = (rawMintEnv || 'https://mint.enbox.id').trim().replace(/\/+$/, '');
export const MAX_EXCHANGE_INPUTS = 32;
export const RAW_TOKEN_BYTES = 32;
export const RSA_MODULUS_BYTES = 256;
export const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;

export type BriandUnit = 'vm-seat-30d' | 'llm-usd1' | 'llm-usd5';
export type BriandAllocationMode = 'starter' | 'llm_only' | 'extend_vm';

export interface BlindToken {
  kid: string;
  msg: string;
  sig: string;
}

export interface BlindIssuerJwk {
  kty: 'RSA';
  n: string;
  e: string;
  alg: 'PS384';
  use: 'sig';
  kid: string;
  aud: string;
  unit: string;
  epoch: string;
  notAfter: string;
  redeemBefore: string;
  active: boolean;
}

export interface MintDenomination {
  unit: string;
  credits: number;
}

export interface TariffEntry {
  aud: string;
  unit: string;
  credits: number;
  description?: string;
}

export interface MintConfigDocument {
  version: 1;
  issuer: string;
  suite: string;
  creditValueUsdCents: number;
  mintDenominations: MintDenomination[];
  tariffs: TariffEntry[];
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt?: string;
}

export interface InvitePreview {
  valid: boolean;
  credits: number;
  remainingUses: number;
  expiresAt: string | null;
}

export interface BriandAllocationTarget {
  aud: 'briand';
  unit: BriandUnit;
  count: number;
  creditsPerUnit: number;
}

export interface BriandAllocationPlan {
  mode: BriandAllocationMode;
  targets: BriandAllocationTarget[];
  vmDaysAdded: number;
  llmUsdAdded: number;
  creditsUsed: number;
  changeCredits: number;
}

export interface RedeemInviteResult {
  applied: boolean;
  /** True when a prior unfinished Briand token batch was already waiting and was preserved without starting a new exchange. */
  pendingExisting?: boolean;
  pendingCount?: number;
  claimedCredits: number;
  vmDaysAdded: number;
  llmUsdAdded: number;
  changeCredits: number;
  redeemed?: RedeemEntitlementsResponse['redeemed'];
  status?: AccountEntitlementOverview;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PreparedSlot {
  kid: string;
  preparedMsg: Uint8Array;
  inv: Uint8Array;
  blindedMsgB64u: string;
  publicKey: CryptoKey;
}

const MINT_CHANGE_PREFIX = 'briand:mint-change:v1:';
const PENDING_BRIAND_PREFIX = 'briand:pending-briand-tokens:v1:';
const PENDING_BRIAND_META_PREFIX = 'briand:pending-briand-meta:v1:';
const PENDING_INVITE_CODE_KEY = 'briand:pending-invite-code:v1';
const ONBOARDING_MINT_TOKENS_KEY = 'briand:onboarding-mint-tokens:v1';
const ONBOARDING_STORAGE_SPLIT_KEY = 'briand:onboarding-storage-split:v1';
const CONFIG_CACHE_TTL_MS = 300_000;
export const STARTER_STORAGE_BLOCKS_MAX = 10;

const withMintStorageLock = withBrowserLock;

const cachedConfigs = new Map<string, { config: MintConfigDocument; fetchedAt: number }>();

export function createMemoryStorage(): StorageLike {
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

const fallbackMemoryStorage = createMemoryStorage();

function resolveStorage(override?: StorageLike): StorageLike {
  if (override) return override;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    /* Restricted storage context */
  }
  return fallbackMemoryStorage;
}

function resolveSessionStorage(override?: StorageLike): StorageLike {
  if (override) return override;
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    /* Restricted storage context */
  }
  return fallbackMemoryStorage;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]*$/.test(input) || input.length % 4 === 1) {
    throw new Error('Invalid blind token encoding.');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function parseKeyId(kid: string): { kid: string; aud: string; unit: string; epoch: string } | null {
  if (typeof kid !== 'string') return null;
  const match = KID_REGEX.exec(kid);
  if (!match) return null;
  return { kid, aud: match[1]!, unit: match[2]!, epoch: match[3]! };
}

export function formatKeyId(aud: string, unit: string, epoch: string): string {
  const kid = `${aud}:${unit}:${epoch}`;
  if (!KID_REGEX.test(kid)) {
    throw new Error(`Invalid mint key ID components: ${kid}`);
  }
  return kid;
}

export function decomposeCredits(totalCredits: number, denominations: readonly MintDenomination[]): MintDenomination[] {
  if (!Number.isInteger(totalCredits) || totalCredits < 0) {
    throw new Error(`Credit total must be a non-negative integer, received ${totalCredits}.`);
  }
  if (totalCredits === 0) return [];
  const sorted = [...denominations]
    .filter(d => Number.isInteger(d.credits) && d.credits > 0)
    .sort((a, b) => b.credits - a.credits);
  if (sorted.length === 0) {
    throw new Error('Mint configuration has no valid denominations.');
  }
  const result: MintDenomination[] = [];
  let remaining = totalCredits;
  for (const denom of sorted) {
    while (remaining >= denom.credits) {
      result.push(denom);
      remaining -= denom.credits;
    }
  }
  if (remaining !== 0) {
    throw new Error(`Cannot split ${totalCredits} credits across Mint denominations.`);
  }
  return result;
}

async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as { detail?: string; message?: string; error?: string; code?: string };
    return parsed.detail || parsed.message || parsed.error || parsed.code || text || `HTTP ${res.status}`;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

export function clearMintConfigCache(): void {
  cachedConfigs.clear();
}

export async function fetchMintConfig(
  mintUrl: string = DEFAULT_MINT_URL,
  fetchFn: typeof fetch = fetch,
  forceRefresh = false,
): Promise<MintConfigDocument> {
  const base = normalizeBaseUrl(mintUrl);
  const now = Date.now();
  const cached = cachedConfigs.get(base);
  if (!forceRefresh && cached && now - cached.fetchedAt < CONFIG_CACHE_TTL_MS) {
    return cached.config;
  }
  const res = await fetchFn(`${base}/.well-known/mint-config.json`);
  if (!res.ok) {
    throw new Error(`Could not load credit configuration (${res.status}): ${await readErrorDetail(res)}`);
  }
  const config = (await res.json()) as MintConfigDocument;
  cachedConfigs.set(base, { config, fetchedAt: now });
  return config;
}

export async function previewMintInvite(
  inviteCode: string,
  options: { mintUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<InvitePreview> {
  const code = inviteCode.trim();
  if (!code) {
    throw new Error('Enter an invite code first.');
  }
  const base = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn(`${base}/v1/invites/info`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inviteCode: code }),
  });
  if (!res.ok) {
    throw new Error(`Could not check invite (${res.status}): ${await readErrorDetail(res)}`);
  }
  return (await res.json()) as InvitePreview;
}

function findActiveKey(config: MintConfigDocument, aud: string, unit: string, epoch: string): BlindIssuerJwk {
  const kid = formatKeyId(aud, unit, epoch);
  const jwk = config.keys.find(entry => entry.kid === kid && entry.active);
  if (!jwk) {
    throw new Error(`Credit issuer has no active signing key for ${kid}.`);
  }
  return jwk;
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

async function prepareOutputs(
  specs: ReadonlyArray<{ aud: string; unit: string }>,
  config: MintConfigDocument,
): Promise<PreparedSlot[]> {
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const keyCache = new Map<string, CryptoKey>();
  const slots: PreparedSlot[] = [];

  for (const spec of specs) {
    const kid = formatKeyId(spec.aud, spec.unit, config.currentEpoch);
    let publicKey = keyCache.get(kid);
    if (!publicKey) {
      const jwk = findActiveKey(config, spec.aud, spec.unit, config.currentEpoch);
      publicKey = await importPublicKey(jwk);
      keyCache.set(kid, publicKey);
    }
    const raw = crypto.getRandomValues(new Uint8Array(RAW_TOKEN_BYTES));
    const preparedMsg = suite.prepare(raw);
    const { blindedMsg, inv } = await suite.blind(publicKey, preparedMsg);
    slots.push({
      kid,
      preparedMsg,
      inv,
      blindedMsgB64u: toBase64Url(blindedMsg),
      publicKey,
    });
  }
  return slots;
}

async function finalizeSlots(
  slots: readonly PreparedSlot[],
  signatures: ReadonlyArray<{ kid: string; blindSig: string }>,
): Promise<BlindToken[]> {
  if (!Array.isArray(signatures) || signatures.length !== slots.length) {
    throw new Error(`Expected ${slots.length} blind signature(s), received ${signatures?.length ?? 0}.`);
  }
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const tokens: BlindToken[] = [];
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!;
    const sigItem = signatures[i]!;
    if (sigItem.kid !== slot.kid) {
      throw new Error(`Signature key mismatch at slot ${i}: expected ${slot.kid}, got ${sigItem.kid}.`);
    }
    const blindSig = fromBase64Url(sigItem.blindSig);
    if (blindSig.byteLength !== RSA_MODULUS_BYTES) {
      throw new Error(`Invalid blind signature length (${blindSig.byteLength} bytes).`);
    }
    const sig = await suite.finalize(slot.publicKey, slot.preparedMsg, blindSig, slot.inv);
    tokens.push({
      kid: slot.kid,
      msg: toBase64Url(slot.preparedMsg),
      sig: toBase64Url(sig),
    });
  }
  return tokens;
}

function resolveUnitCredits(config: MintConfigDocument, aud: string, unit: string): number {
  if (aud === 'mint') {
    const denom = config.mintDenominations.find(d => d.unit === unit);
    if (!denom) throw new Error(`Unknown Mint denomination unit: ${unit}.`);
    return denom.credits;
  }
  const tariff = config.tariffs.find(t => t.aud === aud && t.unit === unit);
  if (!tariff) throw new Error(`Unknown service tariff: ${aud}:${unit}.`);
  return tariff.credits;
}

function tariffCreditsOrDefault(config: MintConfigDocument | undefined, unit: BriandUnit, fallback: number): number {
  const entry = config?.tariffs.find(t => t.aud === 'briand' && t.unit === unit);
  return entry && Number.isInteger(entry.credits) && entry.credits > 0 ? entry.credits : fallback;
}

export function planBriandAllocation(
  totalCredits: number,
  mode: BriandAllocationMode,
  config?: MintConfigDocument,
): BriandAllocationPlan {
  const vmCredits = tariffCreditsOrDefault(config, 'vm-seat-30d', 4);
  const llm5Credits = tariffCreditsOrDefault(config, 'llm-usd5', 20);
  const llm1Credits = tariffCreditsOrDefault(config, 'llm-usd1', 4);

  let remaining = Math.max(0, Math.floor(totalCredits));
  const targets: BriandAllocationTarget[] = [];
  let vmDaysAdded = 0;
  let llmUsdAdded = 0;
  let creditsUsed = 0;

  if ((mode === 'starter' || mode === 'extend_vm') && remaining >= vmCredits) {
    targets.push({ aud: 'briand', unit: 'vm-seat-30d', count: 1, creditsPerUnit: vmCredits });
    remaining -= vmCredits;
    creditsUsed += vmCredits;
    vmDaysAdded = 30;
  }

  const usd5Count = Math.floor(remaining / llm5Credits);
  if (usd5Count > 0) {
    targets.push({ aud: 'briand', unit: 'llm-usd5', count: usd5Count, creditsPerUnit: llm5Credits });
    remaining -= usd5Count * llm5Credits;
    creditsUsed += usd5Count * llm5Credits;
    llmUsdAdded += usd5Count * 5;
  }

  const usd1Count = Math.floor(remaining / llm1Credits);
  if (usd1Count > 0) {
    targets.push({ aud: 'briand', unit: 'llm-usd1', count: usd1Count, creditsPerUnit: llm1Credits });
    remaining -= usd1Count * llm1Credits;
    creditsUsed += usd1Count * llm1Credits;
    llmUsdAdded += usd1Count * 1;
  }

  return {
    mode,
    targets,
    vmDaysAdded,
    llmUsdAdded,
    creditsUsed,
    changeCredits: remaining,
  };
}

export async function claimMintInvite(params: {
  inviteCode: string;
  credits?: number;
  mintUrl?: string;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
}): Promise<{ tokens: BlindToken[]; credits: number }> {
  const code = params.inviteCode.trim();
  if (!code) throw new Error('Enter an invite code first.');
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = params.fetchFn ?? fetch;
  const config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn));

  let credits = params.credits;
  if (credits === undefined) {
    const preview = await previewMintInvite(code, { mintUrl, fetchFn });
    if (!preview.valid || preview.remainingUses <= 0) {
      throw new Error('This invite code is invalid, already used, or expired.');
    }
    credits = preview.credits;
  }

  const denominations = decomposeCredits(credits, config.mintDenominations);
  const slots = await prepareOutputs(
    denominations.map(denom => ({ aud: 'mint', unit: denom.unit })),
    config,
  );

  const res = await fetchFn(`${mintUrl}/v1/invites/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      inviteCode: code,
      outputs: slots.map(slot => ({ kid: slot.kid, blindedMsg: slot.blindedMsgB64u })),
    }),
  });
  if (!res.ok) {
    throw new Error(`Could not claim invite (${res.status}): ${await readErrorDetail(res)}`);
  }

  const body = (await res.json()) as { signatures: Array<{ kid: string; blindSig: string }> };
  const tokens = await finalizeSlots(slots, body.signatures);
  return { tokens, credits };
}

export async function exchangeMintTokens(params: {
  inputs: readonly BlindToken[];
  targetOutputs: ReadonlyArray<{ aud: string; unit: string; count?: number }>;
  mintUrl?: string;
  config?: MintConfigDocument;
  fetchFn?: typeof fetch;
}): Promise<{ tokens: BlindToken[]; change: BlindToken[] }> {
  if (params.inputs.length === 0) {
    throw new Error('At least one Mint token is required for exchange.');
  }
  if (params.inputs.length > MAX_EXCHANGE_INPUTS) {
    throw new Error(`Cannot exchange more than ${MAX_EXCHANGE_INPUTS} tokens at once.`);
  }
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
  const fetchFn = params.fetchFn ?? fetch;
  const config = params.config ?? (await fetchMintConfig(mintUrl, fetchFn));

  let inputCredits = 0;
  for (const input of params.inputs) {
    const parsed = parseKeyId(input.kid);
    if (!parsed || parsed.aud !== 'mint') {
      throw new Error(`Expected a Mint token, got ${input.kid}.`);
    }
    inputCredits += resolveUnitCredits(config, 'mint', parsed.unit);
  }

  const targetSpecs: Array<{ aud: string; unit: string }> = [];
  let targetCredits = 0;
  for (const target of params.targetOutputs) {
    const count = target.count ?? 1;
    if (!Number.isInteger(count) || count <= 0) continue;
    targetCredits += resolveUnitCredits(config, target.aud, target.unit) * count;
    for (let i = 0; i < count; i++) {
      targetSpecs.push({ aud: target.aud, unit: target.unit });
    }
  }

  const changeCredits = inputCredits - targetCredits;
  if (changeCredits < 0) {
    throw new Error(`Not enough credits (${inputCredits}) for selected pack (${targetCredits}).`);
  }

  const changeSpecs = decomposeCredits(changeCredits, config.mintDenominations).map(denom => ({
    aud: 'mint',
    unit: denom.unit,
  }));

  const targetSlots = await prepareOutputs(targetSpecs, config);
  const changeSlots = await prepareOutputs(changeSpecs, config);
  const allSlots = [...targetSlots, ...changeSlots];

  if (allSlots.length === 0) {
    throw new Error('Exchange must request at least one output token.');
  }

  const res = await fetchFn(`${mintUrl}/v1/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      inputs: params.inputs,
      outputs: allSlots.map(slot => ({ kid: slot.kid, blindedMsg: slot.blindedMsgB64u })),
    }),
  });
  if (!res.ok) {
    throw new Error(`Credit exchange failed (${res.status}): ${await readErrorDetail(res)}`);
  }

  const body = (await res.json()) as { signatures: Array<{ kid: string; blindSig: string }> };
  const allTokens = await finalizeSlots(allSlots, body.signatures);
  return {
    tokens: allTokens.slice(0, targetSlots.length),
    change: allTokens.slice(targetSlots.length),
  };
}

function readTokenList(key: string, storage: StorageLike): BlindToken[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BlindToken =>
        !!item &&
        typeof item === 'object' &&
        typeof item.kid === 'string' &&
        typeof item.msg === 'string' &&
        typeof item.sig === 'string',
    );
  } catch {
    return [];
  }
}

function writeTokenList(key: string, tokens: readonly BlindToken[], storage: StorageLike): void {
  if (tokens.length === 0) {
    storage.removeItem(key);
    return;
  }
  storage.setItem(key, JSON.stringify(tokens));
}

export function getSavedMintChange(ownerDid: string, storage?: StorageLike): BlindToken[] {
  if (!ownerDid) return [];
  return readTokenList(`${MINT_CHANGE_PREFIX}${ownerDid}`, resolveStorage(storage));
}

export function countMintTokenCredits(tokens: readonly BlindToken[], config?: MintConfigDocument): number {
  const denomCredits = new Map<string, number>();
  for (const d of config?.mintDenominations ?? [
    { unit: 'c1', credits: 1 },
    { unit: 'c4', credits: 4 },
    { unit: 'c16', credits: 16 },
  ]) {
    denomCredits.set(d.unit, d.credits);
  }
  let total = 0;
  for (const token of tokens) {
    const parsed = parseKeyId(token.kid);
    if (!parsed || parsed.aud !== 'mint') continue;
    total += denomCredits.get(parsed.unit) ?? 0;
  }
  return total;
}

export function getSavedMintChangeCredits(
  ownerDid: string,
  config?: MintConfigDocument,
  storage?: StorageLike,
): number {
  return countMintTokenCredits(getSavedMintChange(ownerDid, storage), config);
}

export function getPendingBriandTokens(ownerDid: string, storage?: StorageLike): BlindToken[] {
  if (!ownerDid) return [];
  return readTokenList(`${PENDING_BRIAND_PREFIX}${ownerDid}`, resolveStorage(storage));
}

export function getPendingInviteCode(sessionStore?: StorageLike): string | null {
  try {
    const value = resolveSessionStorage(sessionStore).getItem(PENDING_INVITE_CODE_KEY)?.trim() || '';
    return value || null;
  } catch {
    return null;
  }
}

const ONBOARDING_HANDOFF_KEY = 'briand:onboarding-handoff:v1';
const DEFAULT_PUBLIC_API_ORIGIN = 'https://api.briand.app';

interface OnboardingStorageSplit {
  mintUrl: string;
  blindNodes: number;
  tokens: BlindToken[];
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  openerClaimed?: boolean;
  boundOwnerDid?: string;
}

export interface OnboardingStorageHandoff {
  handoffId: string;
  reclaimSecret: string;
  apiBase: string;
  expiresAt: string;
  token: string;
  boundOwnerDid?: string;
}

function encodeStarterHandoffToken(handoffId: string, apiBase: string): string {
  const normalized = apiBase.trim().replace(/\/+$/, '');
  if (!normalized || normalized === DEFAULT_PUBLIC_API_ORIGIN) return handoffId;
  const bytes = new TextEncoder().encode(normalized);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${handoffId}.${encoded}`;
}

export function readOnboardingStorageHandoff(storage?: StorageLike): OnboardingStorageHandoff | null {
  const resolved = resolveStorage(storage);
  try {
    const raw = resolved.getItem(ONBOARDING_HANDOFF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnboardingStorageHandoff> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.handoffId !== 'string' ||
      typeof parsed.reclaimSecret !== 'string' ||
      typeof parsed.apiBase !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      typeof parsed.token !== 'string'
    ) {
      return null;
    }
    return parsed as OnboardingStorageHandoff;
  } catch {
    return null;
  }
}

function readOnboardingStorageSplit(storage: StorageLike): OnboardingStorageSplit | null {
  try {
    const raw = storage.getItem(ONBOARDING_STORAGE_SPLIT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OnboardingStorageSplit> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.mintUrl !== 'string' ||
      typeof parsed.blindNodes !== 'number' ||
      typeof parsed.blocksPerEndpoint !== 'number' ||
      typeof parsed.storageMbPerNode !== 'number' ||
      !Array.isArray(parsed.tokens) ||
      parsed.tokens.length === 0 ||
      !parsed.tokens.every(
        (t): t is BlindToken =>
          !!t &&
          typeof t === 'object' &&
          typeof t.kid === 'string' &&
          typeof t.msg === 'string' &&
          typeof t.sig === 'string',
      )
    ) {
      return null;
    }
    return parsed as OnboardingStorageSplit;
  } catch {
    return null;
  }
}

export function hasOnboardingStorageSplit(storage?: StorageLike): boolean {
  return readOnboardingStorageSplit(resolveStorage(storage)) !== null;
}

export function hasUnboundOnboardingStorageSplit(storage?: StorageLike): boolean {
  const split = readOnboardingStorageSplit(resolveStorage(storage));
  return Boolean(split && !split.boundOwnerDid);
}

export function hasUnresolvedOnboardingHandoff(storage?: StorageLike, ownerDid?: string): boolean {
  const resolved = resolveStorage(storage);
  const handoff = readOnboardingStorageHandoff(resolved);
  const split = readOnboardingStorageSplit(resolved);
  if (!handoff && (!split || split.openerClaimed)) return false;
  if (!ownerDid) return Boolean(handoff);
  const boundOwner = handoff?.boundOwnerDid ?? split?.boundOwnerDid;
  if (boundOwner && boundOwner !== ownerDid) return false;
  return Boolean(handoff || (split && !split.openerClaimed));
}

export function setPendingInviteCode(code: string | null, sessionStore?: StorageLike): void {
  try {
    const store = resolveSessionStorage(sessionStore);
    const trimmed = code?.trim() || '';
    if (!trimmed) store.removeItem(PENDING_INVITE_CODE_KEY);
    else store.setItem(PENDING_INVITE_CODE_KEY, trimmed);
  } catch {
    /* Ignore storage errors */
  }
}

function tokenCreditValue(token: BlindToken, config: MintConfigDocument): number {
  const parsed = parseKeyId(token.kid);
  if (!parsed || parsed.aud !== 'mint') return 0;
  return config.mintDenominations.find(d => d.unit === parsed.unit)?.credits ?? 0;
}

function selectBatchTokens(
  allTokens: readonly BlindToken[],
  config: MintConfigDocument,
): { selected: BlindToken[]; rest: BlindToken[]; credits: number } {
  if (allTokens.length <= MAX_EXCHANGE_INPUTS) {
    return {
      selected: [...allTokens],
      rest: [],
      credits: countMintTokenCredits(allTokens, config),
    };
  }
  const indexed = allTokens.map((token, idx) => ({ token, idx, credits: tokenCreditValue(token, config) }));
  indexed.sort((a, b) => b.credits - a.credits);
  const picked = indexed.slice(0, MAX_EXCHANGE_INPUTS);
  const pickedIndices = new Set(picked.map(p => p.idx));
  const selected = picked.map(p => p.token);
  const rest = allTokens.filter((_, idx) => !pickedIndices.has(idx));
  return {
    selected,
    rest,
    credits: picked.reduce((sum, p) => sum + p.credits, 0),
  };
}

export function getPendingBriandStorageKey(ownerDid: string): string {
  return `${PENDING_BRIAND_PREFIX}${ownerDid}`;
}

export function getSavedMintChangeStorageKey(ownerDid: string): string {
  return `${MINT_CHANGE_PREFIX}${ownerDid}`;
}

function fnv1a64Hex(input: string, seed: bigint): string {
  let hash = seed;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Deterministic opaque local identifier for a pending Briand token batch.
 * Distinguishes even same-size batches without exposing raw blind tokens.
 */
export function computePendingBriandBatchId(tokens: readonly BlindToken[]): string {
  if (tokens.length === 0) return '';
  const canonical = tokens
    .map(t => `${t.kid}\u0000${t.msg}\u0000${t.sig}`)
    .sort()
    .join('\u0001');
  const h1 = fnv1a64Hex(canonical, 0xcbf29ce484222325n);
  const h2 = fnv1a64Hex(`${tokens.length}:${canonical}`, 0x84222325cbf29ce4n);
  return `batch:v1:${tokens.length}:${h1}${h2}`;
}

export function getPendingBriandBatchId(ownerDid: string, storage?: StorageLike): string {
  if (!ownerDid) return '';
  return computePendingBriandBatchId(getPendingBriandTokens(ownerDid, storage));
}

export function isTokenAlreadySpentError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const status = (err as { status?: unknown }).status;
  return (
    code === 'TOKEN_ALREADY_SPENT' ||
    (status === 409 && /already been redeemed/i.test(String((err as { message?: unknown }).message ?? '')))
  );
}

interface PendingBriandBatchMeta {
  batchId: string;
  redeemBeforeByKid: Record<string, string>;
}

function writePendingBriandMeta(
  ownerDid: string,
  batchId: string,
  tokens: readonly BlindToken[],
  config: MintConfigDocument | undefined,
  storage: StorageLike,
): void {
  const metaKey = `${PENDING_BRIAND_META_PREFIX}${ownerDid}`;
  if (!batchId || tokens.length === 0) {
    storage.removeItem(metaKey);
    return;
  }
  const redeemBeforeByKid: Record<string, string> = {};
  if (config) {
    for (const token of tokens) {
      const key = config.keys.find(k => k.kid === token.kid);
      if (key?.redeemBefore) {
        redeemBeforeByKid[token.kid] = key.redeemBefore;
      }
    }
  }
  if (Object.keys(redeemBeforeByKid).length === 0) {
    storage.removeItem(metaKey);
    return;
  }
  storage.setItem(metaKey, JSON.stringify({ batchId, redeemBeforeByKid } satisfies PendingBriandBatchMeta));
}

function clearPendingBriandMeta(ownerDid: string, storage: StorageLike): void {
  storage.removeItem(`${PENDING_BRIAND_META_PREFIX}${ownerDid}`);
}

function hasRecordedExpiredPendingToken(
  ownerDid: string,
  tokens: readonly BlindToken[],
  batchId: string,
  storage: StorageLike,
  nowMs: number,
): boolean {
  try {
    const raw = storage.getItem(`${PENDING_BRIAND_META_PREFIX}${ownerDid}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<PendingBriandBatchMeta> | null;
    if (
      !parsed ||
      parsed.batchId !== batchId ||
      !parsed.redeemBeforeByKid ||
      typeof parsed.redeemBeforeByKid !== 'object'
    ) {
      return false;
    }
    return tokens.some(token => {
      const deadline = parsed.redeemBeforeByKid?.[token.kid];
      if (typeof deadline !== 'string') return false;
      const ms = Date.parse(deadline);
      return Number.isFinite(ms) && ms <= nowMs;
    });
  } catch {
    return false;
  }
}

export function isUnknownKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const status = (err as { status?: unknown }).status;
  return (
    code === 'UNKNOWN_KEY_ID' ||
    (status === 400 && /unknown.*key|signing key/i.test(String((err as { message?: unknown }).message ?? '')))
  );
}

export function isTokenExpiredError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  const status = (err as { status?: unknown }).status;
  return (
    code === 'TOKEN_EXPIRED' ||
    (status === 400 && /token.*expired|expired.*token/i.test(String((err as { message?: unknown }).message ?? '')))
  );
}

export class PendingCreditsAmbiguousError extends Error {
  readonly code = 'PENDING_CREDITS_UNRESOLVED';
  readonly status = 409;
  readonly batchId: string;
  constructor(
    message = 'These pending credits were already marked spent on the server, so Briand could not confirm whether they applied to this account. Check Settings → Plan & Credits before dismissing or redeeming another invite.',
    batchId = '',
  ) {
    super(message);
    this.name = 'PendingCreditsAmbiguousError';
    this.batchId = batchId;
  }
}

export class PendingCreditsExpiredError extends Error {
  readonly code = 'PENDING_CREDITS_EXPIRED';
  readonly status = 400;
  readonly batchId: string;
  constructor(
    message = 'These pending credits expired past their Mint redemption window and can no longer be applied. Dismiss this expired batch to redeem a new invite.',
    batchId = '',
  ) {
    super(message);
    this.name = 'PendingCreditsExpiredError';
    this.batchId = batchId;
  }
}

export interface ClearPendingBatchResult {
  cleared: boolean;
  currentBatchId: string;
  remainingCount: number;
}

/**
 * Clear an unresolved or expired pending Briand token batch ONLY if the currently stored
 * batch still matches `expectedBatchId` under the owner's serialization lock.
 */
export async function clearUnresolvedPendingBriandTokens(
  ownerDid: string,
  expectedBatchId: string,
  storage?: StorageLike,
): Promise<ClearPendingBatchResult> {
  if (!ownerDid) return { cleared: false, currentBatchId: '', remainingCount: 0 };
  return withMintStorageLock(`enbox-mint:${ownerDid}`, async () => {
    const resolved = resolveStorage(storage);
    const pendingKey = `${PENDING_BRIAND_PREFIX}${ownerDid}`;
    const pending = readTokenList(pendingKey, resolved);
    const currentBatchId = computePendingBriandBatchId(pending);
    if (!expectedBatchId || !currentBatchId || currentBatchId !== expectedBatchId) {
      return { cleared: false, currentBatchId, remainingCount: pending.length };
    }
    writeTokenList(pendingKey, [], resolved);
    clearPendingBriandMeta(ownerDid, resolved);
    return { cleared: true, currentBatchId: '', remainingCount: 0 };
  });
}

export async function retryPendingBriandTokens(params: {
  ownerDid: string;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
  storage?: StorageLike;
  now?: () => number;
}): Promise<RedeemEntitlementsResponse | null> {
  return withMintStorageLock(`enbox-mint:${params.ownerDid}`, async () => {
    const storage = resolveStorage(params.storage);
    const pendingKey = `${PENDING_BRIAND_PREFIX}${params.ownerDid}`;
    const pending = readTokenList(pendingKey, storage);
    if (pending.length === 0) return null;
    const batchId = computePendingBriandBatchId(pending);
    const nowMs = (params.now ?? Date.now)();

    try {
      const result = await params.redeemOnGateway(pending);
      writeTokenList(pendingKey, [], storage);
      clearPendingBriandMeta(params.ownerDid, storage);
      return result;
    } catch (err) {
      if (isTokenAlreadySpentError(err)) {
        // Retain pending tokens rather than silently discarding or pretending confirmation.
        throw new PendingCreditsAmbiguousError(undefined, batchId);
      }
      if (
        isTokenExpiredError(err) ||
        (isUnknownKeyError(err) && hasRecordedExpiredPendingToken(params.ownerDid, pending, batchId, storage, nowMs))
      ) {
        throw new PendingCreditsExpiredError(undefined, batchId);
      }
      throw err;
    }
  });
}

export async function redeemInviteForBriand(params: {
  ownerDid: string;
  inviteCode?: string;
  mode: BriandAllocationMode;
  mintUrl?: string;
  fetchFn?: typeof fetch;
  storage?: StorageLike;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
}): Promise<RedeemInviteResult> {
  if (!params.ownerDid) {
    throw new Error('Connect your Enbox Wallet before applying an invite.');
  }
  return withMintStorageLock(`enbox-mint:${params.ownerDid}`, async () => {
    const storage = resolveStorage(params.storage);
    const changeKey = `${MINT_CHANGE_PREFIX}${params.ownerDid}`;
    const pendingKey = `${PENDING_BRIAND_PREFIX}${params.ownerDid}`;

    // Never overwrite or discard an unfinished Briand token batch; preserve it for recovery.
    const existingPending = readTokenList(pendingKey, storage);
    if (existingPending.length > 0) {
      return {
        applied: false,
        pendingExisting: true,
        pendingCount: existingPending.length,
        claimedCredits: 0,
        vmDaysAdded: 0,
        llmUsdAdded: 0,
        changeCredits: getSavedMintChangeCredits(params.ownerDid, undefined, storage),
      };
    }

    const savedTokensInitial = readTokenList(changeKey, storage);
    const trimmedCode = params.inviteCode?.trim() || '';
    if (!trimmedCode && savedTokensInitial.length === 0) {
      return {
        applied: false,
        claimedCredits: 0,
        vmDaysAdded: 0,
        llmUsdAdded: 0,
        changeCredits: 0,
      };
    }

    const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
    const fetchFn = params.fetchFn ?? fetch;
    const config = await fetchMintConfig(mintUrl, fetchFn);

    let claimedCredits = 0;
    let savedTokens = savedTokensInitial;

    if (trimmedCode) {
      const claimed = await claimMintInvite({
        inviteCode: trimmedCode,
        mintUrl,
        config,
        fetchFn,
      });
      claimedCredits = claimed.credits;
      // Persist claimed Mint tokens immediately via deduplicated merge before exchanging.
      mergeTokensIntoOwnerChange(params.ownerDid, claimed.tokens, storage);
      savedTokens = readTokenList(changeKey, storage);
    }

    const batch = selectBatchTokens(savedTokens, config);
    const plan = planBriandAllocation(batch.credits, params.mode, config);

    if (plan.targets.length === 0 || plan.creditsUsed <= 0) {
      return {
        applied: false,
        claimedCredits,
        vmDaysAdded: 0,
        llmUsdAdded: 0,
        changeCredits: countMintTokenCredits(savedTokens, config),
      };
    }

    const exchanged = await exchangeMintTokens({
      inputs: batch.selected,
      targetOutputs: plan.targets.map(t => ({ aud: t.aud, unit: t.unit, count: t.count })),
      mintUrl,
      config,
      fetchFn,
    });

    // Apply delta against the latest owner change list rather than overwriting from a stale snapshot.
    const spentIds = new Set(batch.selected.map(t => `${t.kid}:${t.msg}`));
    const latestChange = readTokenList(changeKey, storage).filter(t => !spentIds.has(`${t.kid}:${t.msg}`));
    const nextSeen = new Set(latestChange.map(t => `${t.kid}:${t.msg}`));
    const nextSavedChange = [...latestChange];
    for (const token of exchanged.change) {
      const id = `${token.kid}:${token.msg}`;
      if (nextSeen.has(id)) continue;
      nextSeen.add(id);
      nextSavedChange.push(token);
    }
    writeTokenList(changeKey, nextSavedChange, storage);
    writeTokenList(pendingKey, exchanged.tokens, storage);
    const pendingBatchId = computePendingBriandBatchId(exchanged.tokens);
    writePendingBriandMeta(params.ownerDid, pendingBatchId, exchanged.tokens, config, storage);

    try {
      const response = await params.redeemOnGateway(exchanged.tokens);
      writeTokenList(pendingKey, [], storage);
      clearPendingBriandMeta(params.ownerDid, storage);
      return {
        applied: true,
        claimedCredits,
        vmDaysAdded: plan.vmDaysAdded,
        llmUsdAdded: plan.llmUsdAdded,
        changeCredits: countMintTokenCredits(nextSavedChange, config),
        redeemed: response.redeemed,
        status: response.status,
      };
    } catch (err) {
      if (isTokenAlreadySpentError(err)) {
        // Retain pending tokens rather than silently discarding or pretending confirmation.
        throw new PendingCreditsAmbiguousError(undefined, pendingBatchId);
      }
      if (
        isTokenExpiredError(err) ||
        (isUnknownKeyError(err) &&
          hasRecordedExpiredPendingToken(params.ownerDid, exchanged.tokens, pendingBatchId, storage, Date.now()))
      ) {
        throw new PendingCreditsExpiredError(undefined, pendingBatchId);
      }
      throw err;
    }
  });
}

export interface StarterPackPlan {
  storageBlocksPerNode: number;
  storageCredits: number;
  storageMbPerNode: number;
  blindNodes: number;
  briand: BriandAllocationPlan;
}

export function planStarterPack(totalCredits: number, blindNodes = 2, config?: MintConfigDocument): StarterPackPlan {
  const normalizedCredits = Math.max(0, Math.floor(totalCredits));
  const nodes = Number.isInteger(blindNodes) && blindNodes > 0 ? blindNodes : 0;
  const vmCredits = tariffCreditsOrDefault(config, 'vm-seat-30d', 4);
  const llm5Credits = tariffCreditsOrDefault(config, 'llm-usd5', 20);

  let storageBlocksPerNode = 0;
  if (nodes > 0 && normalizedCredits >= nodes) {
    if (normalizedCredits >= nodes * STARTER_STORAGE_BLOCKS_MAX + vmCredits + 4 * llm5Credits) {
      storageBlocksPerNode = STARTER_STORAGE_BLOCKS_MAX;
    } else if (normalizedCredits >= nodes + vmCredits) {
      storageBlocksPerNode = Math.min(
        STARTER_STORAGE_BLOCKS_MAX,
        Math.max(1, Math.floor((normalizedCredits - vmCredits) / (nodes * 4))),
      );
    } else {
      storageBlocksPerNode = Math.min(STARTER_STORAGE_BLOCKS_MAX, Math.floor(normalizedCredits / nodes));
    }
  }

  const storageCredits = storageBlocksPerNode * nodes;
  const storageMbPerNode = storageBlocksPerNode * 50;
  const briandCredits = Math.max(0, normalizedCredits - storageCredits);
  const briand = planBriandAllocation(briandCredits, 'starter', config);

  return {
    storageBlocksPerNode,
    storageCredits,
    storageMbPerNode,
    blindNodes: nodes,
    briand,
  };
}

function isProductionEnv(): boolean {
  return Boolean(typeof import.meta !== 'undefined' && (import.meta as { env?: { PROD?: boolean } }).env?.PROD);
}

export function isAllowedWalletOrigin(origin: string, extraAllowed: readonly string[] = []): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const normalized = parsed.origin;
  const defaults = [DEFAULT_WALLET_URL, 'https://wallet.enbox.id', 'https://orange-enbox-wallet.pages.dev'];
  for (const allowed of [...defaults, ...extraAllowed]) {
    if (!allowed) continue;
    try {
      if (new URL(allowed).origin === normalized) return true;
    } catch {
      /* Ignore malformed optional override */
    }
  }
  if (!isProductionEnv() && parsed.protocol === 'http:') {
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
      return true;
    }
  }
  return false;
}

export function getOnboardingMintTokens(storage?: StorageLike): BlindToken[] {
  return readTokenList(ONBOARDING_MINT_TOKENS_KEY, resolveStorage(storage));
}

export function setOnboardingMintTokens(tokens: readonly BlindToken[], storage?: StorageLike): void {
  writeTokenList(ONBOARDING_MINT_TOKENS_KEY, tokens, resolveStorage(storage));
}

export function getOnboardingMintCredits(config?: MintConfigDocument, storage?: StorageLike): number {
  return countMintTokenCredits(getOnboardingMintTokens(storage), config);
}

export function migrateOnboardingTokensToOwner(ownerDid: string, storage?: StorageLike): number {
  if (!ownerDid) return 0;
  const resolved = resolveStorage(storage);
  const handoff = readOnboardingStorageHandoff(resolved);
  const split = readOnboardingStorageSplit(resolved);

  // Never transfer an unresolved onboarding attempt bound to a different wallet.
  if (
    (handoff?.boundOwnerDid && handoff.boundOwnerDid !== ownerDid) ||
    (split?.boundOwnerDid && split.boundOwnerDid !== ownerDid)
  ) {
    return 0;
  }

  // Only clear split state when popup explicitly confirmed claiming and no unresolved handoff remains.
  if (!handoff && split?.openerClaimed) {
    resolved.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
  } else if (handoff && !handoff.boundOwnerDid) {
    resolved.setItem(
      ONBOARDING_HANDOFF_KEY,
      JSON.stringify({ ...handoff, boundOwnerDid: ownerDid } satisfies OnboardingStorageHandoff),
    );
    if (split && !split.boundOwnerDid) {
      resolved.setItem(
        ONBOARDING_STORAGE_SPLIT_KEY,
        JSON.stringify({ ...split, boundOwnerDid: ownerDid } satisfies OnboardingStorageSplit),
      );
    }
  }

  const onboarding = readTokenList(ONBOARDING_MINT_TOKENS_KEY, resolved);
  if (onboarding.length === 0) return 0;
  const changeKey = `${MINT_CHANGE_PREFIX}${ownerDid}`;
  const existing = readTokenList(changeKey, resolved);
  const seen = new Set(existing.map(t => `${t.kid}:${t.msg}`));
  const merged = [...existing];
  let migrated = 0;
  for (const token of onboarding) {
    const id = `${token.kid}:${token.msg}`;
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(token);
    migrated += 1;
  }
  writeTokenList(changeKey, merged, resolved);
  writeTokenList(ONBOARDING_MINT_TOKENS_KEY, [], resolved);
  return migrated;
}

function selectExactTokenSubset(
  tokens: readonly BlindToken[],
  targetCredits: number,
  config: MintConfigDocument,
): { selected: BlindToken[]; remaining: BlindToken[] } | null {
  if (targetCredits === 0) {
    return { selected: [], remaining: [...tokens] };
  }
  const sums: Array<number[] | null> = new Array(targetCredits + 1).fill(null);
  sums[0] = [];
  for (let i = 0; i < tokens.length; i++) {
    const value = tokenCreditValue(tokens[i]!, config);
    if (value <= 0 || value > targetCredits) continue;
    for (let s = targetCredits; s >= value; s--) {
      const prev = sums[s - value];
      if (prev !== null && sums[s] === null) {
        sums[s] = [...prev, i];
      }
    }
    if (sums[targetCredits] !== null) break;
  }
  const pickedIndices = sums[targetCredits];
  if (!pickedIndices) return null;
  const chosenSet = new Set(pickedIndices);
  return {
    selected: tokens.filter((_, idx) => chosenSet.has(idx)),
    remaining: tokens.filter((_, idx) => !chosenSet.has(idx)),
  };
}

export async function splitMintTokensForAmount(params: {
  tokens: readonly BlindToken[];
  targetCredits: number;
  config: MintConfigDocument;
  mintUrl: string;
  fetchFn?: typeof fetch;
}): Promise<{ selected: BlindToken[]; remaining: BlindToken[] }> {
  const { tokens, targetCredits, config, mintUrl, fetchFn } = params;
  if (targetCredits <= 0) {
    return { selected: [], remaining: [...tokens] };
  }
  const exact = selectExactTokenSubset(tokens, targetCredits, config);
  if (exact) {
    return exact;
  }

  // No exact subset exists: exchange a minimal covering set (<= MAX_EXCHANGE_INPUTS)
  // into exact aud=mint tokens summing to targetCredits plus Mint change.
  const ranked = tokens
    .map((token, idx) => ({ token, idx, credits: tokenCreditValue(token, config) }))
    .filter(item => item.credits > 0)
    .sort((a, b) => b.credits - a.credits);

  const pickedIndices = new Set<number>();
  let sum = 0;
  for (const item of ranked) {
    if (sum >= targetCredits) break;
    if (pickedIndices.size >= MAX_EXCHANGE_INPUTS) {
      throw new Error(`Needs smaller or fewer Mint notes to peel ${targetCredits} storage credits.`);
    }
    pickedIndices.add(item.idx);
    sum += item.credits;
  }
  if (sum < targetCredits) {
    throw new Error(`Invite credits (${sum}) are below the ${targetCredits} needed.`);
  }

  const inputs = tokens.filter((_, idx) => pickedIndices.has(idx));
  const rest = tokens.filter((_, idx) => !pickedIndices.has(idx));
  const denoms = decomposeCredits(targetCredits, config.mintDenominations);
  const exchanged = await exchangeMintTokens({
    inputs,
    targetOutputs: denoms.map(d => ({ aud: 'mint', unit: d.unit })),
    mintUrl,
    config,
    fetchFn,
  });
  return {
    selected: exchanged.tokens,
    remaining: [...rest, ...exchanged.change],
  };
}

let activeSplitPromise: Promise<{
  mintUrl: string;
  tokens: BlindToken[];
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  remainingCredits: number;
}> | null = null;

export async function claimInviteAndSplitForWallet(params: {
  inviteCode?: string | null;
  blindTokenEndpoints: number;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{
  mintUrl: string;
  tokens: BlindToken[];
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  remainingCredits: number;
}> {
  if (activeSplitPromise) {
    return activeSplitPromise;
  }

  const run = () =>
    withMintStorageLock('enbox-mint:onboarding', async () => {
      const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
      const fetchFn = params.fetchFn ?? fetch;
      const storage = resolveStorage(params.storage);
      const config = await fetchMintConfig(mintUrl, fetchFn);
      const blindNodes = Math.max(1, Math.floor(params.blindTokenEndpoints || 2));

      const existingSplit = readOnboardingStorageSplit(storage);
      const existingHandoff = readOnboardingStorageHandoff(storage);
      if (existingSplit?.boundOwnerDid || existingHandoff?.boundOwnerDid) {
        throw new Error(
          'A previous wallet’s cloud storage credit handoff is waiting to be reconciled. Sign back into that wallet to finish recovery first.',
        );
      }
      if (existingSplit && existingSplit.mintUrl === mintUrl && existingSplit.blindNodes === blindNodes) {
        const remaining = getOnboardingMintTokens(storage);
        return {
          mintUrl: existingSplit.mintUrl,
          tokens: existingSplit.tokens,
          blocksPerEndpoint: existingSplit.blocksPerEndpoint,
          storageMbPerNode: existingSplit.storageMbPerNode,
          remainingCredits: countMintTokenCredits(remaining, config),
        };
      }

      let pool = getOnboardingMintTokens(storage);
      if (pool.length === 0) {
        const code = params.inviteCode?.trim();
        if (!code) {
          throw new Error('No invite code available to fund Enbox Node storage.');
        }
        const claimed = await claimMintInvite({ inviteCode: code, mintUrl, config, fetchFn });
        pool = claimed.tokens;
        setOnboardingMintTokens(pool, storage);
      }

      const totalCredits = countMintTokenCredits(pool, config);
      const plan = planStarterPack(totalCredits, blindNodes, config);
      if (plan.storageBlocksPerNode <= 0 || plan.storageCredits <= 0) {
        throw new Error(
          `This invite (${totalCredits} credits) is below the ${blindNodes}-credit minimum for cloud Enbox Nodes.`,
        );
      }

      const { selected, remaining } = await splitMintTokensForAmount({
        tokens: pool,
        targetCredits: plan.storageCredits,
        config,
        mintUrl,
        fetchFn,
      });
      storage.setItem(
        ONBOARDING_STORAGE_SPLIT_KEY,
        JSON.stringify({
          mintUrl,
          blindNodes,
          tokens: selected,
          blocksPerEndpoint: plan.storageBlocksPerNode,
          storageMbPerNode: plan.storageMbPerNode,
        } satisfies OnboardingStorageSplit),
      );
      setOnboardingMintTokens(remaining, storage);

      return {
        mintUrl,
        tokens: selected,
        blocksPerEndpoint: plan.storageBlocksPerNode,
        storageMbPerNode: plan.storageMbPerNode,
        remainingCredits: countMintTokenCredits(remaining, config),
      };
    });

  activeSplitPromise = run().finally(() => {
    activeSplitPromise = null;
  });
  return activeSplitPromise;
}

export interface StarterStorageMessageListenerOptions {
  getInviteCode: () => string | null;
  getInviteCredits: () => number | null;
  onInviteClaimed?: (result: { remainingCredits: number; blocksPerEndpoint: number; storageMbPerNode: number }) => void;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
}

export function createStarterStorageMessageListener(options: StarterStorageMessageListenerOptions): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  const handler = (event: MessageEvent) => {
    if (!isAllowedWalletOrigin(event.origin, options.allowedOrigins)) return;
    if (!event.source || typeof (event.source as Window).postMessage !== 'function') return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    const requestId = typeof data.requestId === 'string' ? data.requestId : '';
    if (!requestId) return;
    const target = event.source as Window;
    const targetOrigin = event.origin;
    const blindNodes = Math.max(1, Number(data.blindTokenEndpoints) || 2);

    if (data.type === 'enbox:check-starter-storage-credits') {
      void (async () => {
        try {
          const storage = resolveStorage(options.storage);
          const existingSplit = readOnboardingStorageSplit(storage);
          if (existingSplit) {
            target.postMessage(
              {
                type: 'enbox:starter-storage-credits-available',
                requestId,
                credits: existingSplit.blocksPerEndpoint * existingSplit.blindNodes,
                blocksPerEndpoint: existingSplit.blocksPerEndpoint,
                storageMbPerNode: existingSplit.storageMbPerNode,
              },
              targetOrigin,
            );
            return;
          }
          let credits = getOnboardingMintCredits(undefined, storage);
          if (credits <= 0) {
            credits = options.getInviteCredits() ?? 0;
          }
          if (credits <= 0) {
            const code = options.getInviteCode()?.trim();
            if (code) {
              const preview = await previewMintInvite(code, {
                mintUrl: options.mintUrl,
                fetchFn: options.fetchFn,
              });
              if (preview.valid && preview.remainingUses > 0) {
                credits = preview.credits;
              }
            }
          }
          if (credits <= 0) return;
          const plan = planStarterPack(credits, blindNodes);
          if (plan.storageBlocksPerNode <= 0 || plan.storageCredits <= 0) return;
          target.postMessage(
            {
              type: 'enbox:starter-storage-credits-available',
              requestId,
              credits: plan.storageCredits,
              blocksPerEndpoint: plan.storageBlocksPerNode,
              storageMbPerNode: plan.storageMbPerNode,
            },
            targetOrigin,
          );
        } catch {
          /* Ignore probe failures; wallet falls back to inline invite box */
        }
      })();
      return;
    }

    if (data.type === 'enbox:claim-starter-storage-credits') {
      void claimInviteAndSplitForWallet({
        inviteCode: options.getInviteCode(),
        blindTokenEndpoints: blindNodes,
        mintUrl: options.mintUrl,
        storage: options.storage,
        fetchFn: options.fetchFn,
      })
        .then(res => {
          const resolved = resolveStorage(options.storage);
          const currentSplit = readOnboardingStorageSplit(resolved);
          if (currentSplit) {
            resolved.setItem(
              ONBOARDING_STORAGE_SPLIT_KEY,
              JSON.stringify({ ...currentSplit, openerClaimed: true } satisfies OnboardingStorageSplit),
            );
          }
          options.onInviteClaimed?.({
            remainingCredits: res.remainingCredits,
            blocksPerEndpoint: res.blocksPerEndpoint,
            storageMbPerNode: res.storageMbPerNode,
          });
          target.postMessage(
            {
              type: 'enbox:starter-storage-credits',
              requestId,
              mintUrl: res.mintUrl,
              tokens: res.tokens,
              blocksPerEndpoint: res.blocksPerEndpoint,
            },
            targetOrigin,
          );
        })
        .catch(err => {
          target.postMessage(
            {
              type: 'enbox:starter-storage-credits-error',
              requestId,
              error: err instanceof Error ? err.message : 'Failed to prepare starter storage credits.',
            },
            targetOrigin,
          );
        });
    }
  };

  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export async function prepareOnboardingStorageHandoff(params: {
  inviteCode?: string | null;
  apiBase: string;
  blindTokenEndpoints?: number;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<OnboardingStorageHandoff | null> {
  const storage = resolveStorage(params.storage);
  const apiBase = params.apiBase.trim().replace(/\/+$/, '');
  if (!apiBase) return null;

  const existingSplit = readOnboardingStorageSplit(storage);
  const existingHandoff = readOnboardingStorageHandoff(storage);
  // Never reuse or hand out a storage split/handoff bound to a prior wallet.
  if (existingSplit?.boundOwnerDid || existingHandoff?.boundOwnerDid) {
    return null;
  }
  const hasPool = getOnboardingMintTokens(storage).length > 0;
  const code = params.inviteCode?.trim() || '';
  if (!existingSplit && !hasPool && !code) {
    return null;
  }

  const blindNodes = Math.max(1, Math.floor(params.blindTokenEndpoints ?? 2));
  const split = await claimInviteAndSplitForWallet({
    inviteCode: code || null,
    blindTokenEndpoints: blindNodes,
    mintUrl: params.mintUrl,
    storage,
    fetchFn: params.fetchFn,
  });

  const currentHandoff = readOnboardingStorageHandoff(storage);
  const expiryMs = currentHandoff ? Date.parse(currentHandoff.expiresAt) : NaN;
  if (
    currentHandoff &&
    currentHandoff.apiBase === apiBase &&
    Number.isFinite(expiryMs) &&
    expiryMs - Date.now() > 120_000
  ) {
    return currentHandoff;
  }

  const fetchFn = params.fetchFn ?? fetch;
  const response = await fetchFn(`${apiBase}/api/onboarding/storage-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mintUrl: split.mintUrl,
      tokens: split.tokens,
      blocksPerEndpoint: split.blocksPerEndpoint,
      storageMbPerNode: split.storageMbPerNode,
      credits: split.blocksPerEndpoint * blindNodes,
    }),
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(detail?.error || `Failed to prepare wallet starter credit handoff (${response.status}).`);
  }
  const created = (await response.json()) as { handoffId: string; reclaimSecret: string; expiresAt: string };
  const record: OnboardingStorageHandoff = {
    handoffId: created.handoffId,
    reclaimSecret: created.reclaimSecret,
    apiBase,
    expiresAt: created.expiresAt,
    token: encodeStarterHandoffToken(created.handoffId, apiBase),
  };
  storage.setItem(ONBOARDING_HANDOFF_KEY, JSON.stringify(record));
  return record;
}

export interface ReclaimOnboardingSplitResult {
  found: boolean;
  reclaimed: boolean;
  claimed: boolean;
  unresolved: boolean;
  ownerMismatch?: boolean;
  restoredCredits: number;
}

function mergeTokensIntoOwnerChange(ownerDid: string, tokens: readonly BlindToken[], storage: StorageLike): void {
  const changeKey = `${MINT_CHANGE_PREFIX}${ownerDid}`;
  const existing = readTokenList(changeKey, storage);
  const seen = new Set(existing.map(t => `${t.kid}:${t.msg}`));
  const merged = [...existing];
  for (const token of tokens) {
    const id = `${token.kid}:${token.msg}`;
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(token);
  }
  writeTokenList(changeKey, merged, storage);
}

async function reclaimUnusedOnboardingStorageSplitUnlocked(params?: {
  storage?: StorageLike;
  fetchFn?: typeof fetch;
  ownerDid?: string;
}): Promise<ReclaimOnboardingSplitResult> {
  const storage = resolveStorage(params?.storage);
  const fetchFn = params?.fetchFn ?? fetch;
  const ownerDid = params?.ownerDid;
  const handoff = readOnboardingStorageHandoff(storage);
  const split = readOnboardingStorageSplit(storage);

  // Enforce binding across BOTH handoff and split before any transition:
  // a bound split/handoff can only be reconciled by its bound owner (never anonymously or by another DID).
  const boundOwner = handoff?.boundOwnerDid ?? split?.boundOwnerDid;
  if (boundOwner && (!ownerDid || boundOwner !== ownerDid)) {
    return {
      found: false,
      reclaimed: false,
      claimed: false,
      unresolved: true,
      ownerMismatch: true,
      restoredCredits: 0,
    };
  }

  if (!handoff) {
    if (split?.openerClaimed) {
      storage.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
      return { found: false, reclaimed: false, claimed: true, unresolved: false, restoredCredits: 0 };
    }
    return { found: false, reclaimed: false, claimed: false, unresolved: Boolean(split), restoredCredits: 0 };
  }

  const bindUnresolvedOwner = () => {
    if (!ownerDid) return;
    if (!handoff.boundOwnerDid) {
      storage.setItem(
        ONBOARDING_HANDOFF_KEY,
        JSON.stringify({ ...handoff, boundOwnerDid: ownerDid } satisfies OnboardingStorageHandoff),
      );
    }
    if (split && !split.boundOwnerDid) {
      storage.setItem(
        ONBOARDING_STORAGE_SPLIT_KEY,
        JSON.stringify({ ...split, boundOwnerDid: ownerDid } satisfies OnboardingStorageSplit),
      );
    }
  };

  let found = false;
  let reclaimed = false;
  let claimed = Boolean(split?.openerClaimed);
  try {
    const response = await fetchFn(
      `${handoff.apiBase}/api/onboarding/storage-handoff/${encodeURIComponent(handoff.handoffId)}`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reclaimSecret: handoff.reclaimSecret }),
      },
    );
    if (!response.ok) {
      // Transient/HTTP failure cannot settle whether the wallet claimed the handoff; preserve both keys.
      bindUnresolvedOwner();
      return { found: false, reclaimed: false, claimed, unresolved: true, restoredCredits: 0 };
    }
    const result = (await response.json()) as { found?: boolean; reclaimed?: boolean; claimed?: boolean };
    reclaimed = Boolean(result.reclaimed);
    claimed = claimed || Boolean(result.claimed);
    found = result.found !== undefined ? Boolean(result.found) : reclaimed || claimed;
  } catch {
    // Network failure cannot settle whether the wallet claimed the handoff; preserve both keys.
    bindUnresolvedOwner();
    return { found: false, reclaimed: false, claimed, unresolved: true, restoredCredits: 0 };
  }

  if (claimed || split?.openerClaimed) {
    storage.removeItem(ONBOARDING_HANDOFF_KEY);
    storage.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
    return { found, reclaimed: false, claimed: true, unresolved: false, restoredCredits: 0 };
  }

  if (found && reclaimed) {
    let restoredCredits = 0;
    if (split && !split.openerClaimed) {
      if (ownerDid) {
        // Caller already holds `onboarding` -> `owner` locks in strict order before sending DELETE,
        // so persist recovered credits directly before clearing recovery records (zero nested lock).
        mergeTokensIntoOwnerChange(ownerDid, split.tokens, storage);
        storage.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
        storage.removeItem(ONBOARDING_HANDOFF_KEY);
      } else {
        const existingPool = getOnboardingMintTokens(storage);
        const seen = new Set(existingPool.map(t => `${t.kid}:${t.msg}`));
        const merged = [...existingPool];
        for (const token of split.tokens) {
          const key = `${token.kid}:${token.msg}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(token);
        }
        setOnboardingMintTokens(merged, storage);
        storage.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
        storage.removeItem(ONBOARDING_HANDOFF_KEY);
      }
      try {
        const config = await fetchMintConfig(split.mintUrl, fetchFn);
        restoredCredits = countMintTokenCredits(split.tokens, config);
      } catch {
        restoredCredits = split.blocksPerEndpoint * split.blindNodes;
      }
    } else {
      storage.removeItem(ONBOARDING_HANDOFF_KEY);
    }
    return { found: true, reclaimed: true, claimed: false, unresolved: false, restoredCredits };
  }

  // A missing gateway entry alone (found === false, e.g. gateway restart or expiry) cannot settle a claim.
  bindUnresolvedOwner();
  return { found: false, reclaimed: false, claimed: false, unresolved: true, restoredCredits: 0 };
}

export async function reclaimUnusedOnboardingStorageSplit(params?: {
  storage?: StorageLike;
  fetchFn?: typeof fetch;
  ownerDid?: string;
}): Promise<ReclaimOnboardingSplitResult> {
  return withMintStorageLock('enbox-mint:onboarding', async () => {
    if (params?.ownerDid) {
      // Acquire owner lock BEFORE issuing the remote DELETE so a tab cannot reclaim remotely
      // and then close while waiting behind another tab's owner exchange lock.
      return withMintStorageLock(`enbox-mint:${params.ownerDid}`, () =>
        reclaimUnusedOnboardingStorageSplitUnlocked(params),
      );
    }
    return reclaimUnusedOnboardingStorageSplitUnlocked(params);
  });
}

export async function reconcileAndMigrateOnboardingTokens(params: {
  ownerDid: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{ migratedCount: number; reclaim: ReclaimOnboardingSplitResult }> {
  return withMintStorageLock('enbox-mint:onboarding', () =>
    withMintStorageLock(`enbox-mint:${params.ownerDid}`, async () => {
      const reclaim = await reclaimUnusedOnboardingStorageSplitUnlocked({
        storage: params.storage,
        fetchFn: params.fetchFn,
        ownerDid: params.ownerDid,
      });
      const migratedCount = migrateOnboardingTokensToOwner(params.ownerDid, params.storage);
      return { migratedCount, reclaim };
    }),
  );
}
