import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';

const rawMintEnv =
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MINT_URL;

export const DEFAULT_MINT_URL = (rawMintEnv || 'https://mint.enbox.id').trim().replace(/\/+$/, '');
export const PENDING_AI_REDEEM_KEY = 'briand:pending-ai-redeem';
export const PENDING_INVITE_CODE_KEY = 'briand:pending-invite-code:v2';
export const REDEEM_REPLAY_TTL_MS = 10 * 60_000;
const REPLAY_PREFIX = 'briand:redeem-replay:v2:';
const CONFIG_TTL_MS = 300_000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface BlindToken {
  kid: string;
  msg: string;
  sig: string;
}
export interface PendingAiRedeem extends BlindToken {
  ownerDid?: string;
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
export interface MintConfigDocument {
  version: 2;
  issuer: string;
  suite: string;
  currentEpoch: string;
  issuedAt?: string;
  units: Array<{ aud: string; unit: string; description?: string }>;
  keys: BlindIssuerJwk[];
}
export interface InviteScopeGrant {
  aud: string;
  unit: string;
  count: number;
}
export interface InviteScopeInfo {
  remainingUses: number;
  grants: InviteScopeGrant[];
}
export interface InviteCheckResponse {
  valid: boolean;
  template?: string;
  expiresAt?: string | null;
  scopes: Partial<Record<'storage' | 'briand', InviteScopeInfo>>;
}
export interface StorageHandoffResult {
  handoffId: string;
  expiresAt: string;
  grants: InviteScopeGrant[];
}
export interface MintCallOptions {
  mintUrl?: string;
  fetchFn?: typeof fetch;
  storage?: StorageLike | null;
  now?: () => number;
}
interface ReplaySlot {
  requestId: string;
  kid: string;
  preparedMsg: string;
  inv: string;
  blindedMsg: string;
  expiresAt: number;
}

const configCache = new Map<string, { config: MintConfigDocument; fetchedAt: number }>();
const defaultStorage = (): StorageLike | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
};
type MintError = Error & { status: number; code?: string };
const baseOf = (mintUrl?: string) => (mintUrl || DEFAULT_MINT_URL).trim().replace(/\/+$/, '');
const mintErr = (message: string, status: number, code?: string): MintError =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const replayKeyFor = async (code: string, mintUrl?: string) =>
  `${REPLAY_PREFIX}${await sha256Hex(`${baseOf(mintUrl)}\0${code.trim()}`)}`;

async function readMintError(res: Response, fallback: string): Promise<MintError> {
  const text = await res.text().catch(() => '');
  try {
    const p = JSON.parse(text) as { detail?: string; message?: string; error?: string; code?: string };
    return mintErr(
      p.detail || p.message || p.error || p.code || fallback,
      res.status,
      typeof p.code === 'string' ? p.code : undefined,
    );
  } catch {
    return mintErr(text || fallback, res.status);
  }
}

export function clearMintConfigCache(): void {
  configCache.clear();
}

export async function fetchMintConfig(
  options: MintCallOptions & { forceRefresh?: boolean } = {},
): Promise<MintConfigDocument> {
  const base = baseOf(options.mintUrl);
  const now = (options.now ?? Date.now)();
  const cached = configCache.get(base);
  if (!options.forceRefresh && cached && now - cached.fetchedAt < CONFIG_TTL_MS) return cached.config;
  const res = await (options.fetchFn ?? fetch)(`${base}/.well-known/mint-config.json`);
  if (!res.ok) throw await readMintError(res, `Could not load mint configuration (${res.status}).`);
  const config = (await res.json()) as MintConfigDocument;
  if (!config || config.version !== 2 || !Array.isArray(config.keys)) {
    throw mintErr('Unsupported mint configuration version.', 502, 'UNSUPPORTED_MINT_CONFIG');
  }
  configCache.set(base, { config, fetchedAt: now });
  return config;
}

export async function checkInviteCode(code: string, options: MintCallOptions = {}): Promise<InviteCheckResponse> {
  const trimmed = code.trim();
  if (!trimmed) throw new Error('Enter an invite code first.');
  const res = await (options.fetchFn ?? fetch)(`${baseOf(options.mintUrl)}/v1/invites/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: trimmed }),
  });
  if (!res.ok) throw await readMintError(res, `Could not check invite (${res.status}).`);
  const body = (await res.json()) as InviteCheckResponse;
  return { ...body, scopes: body.scopes ?? {} };
}

export function getPendingInviteCode(storage: StorageLike | null = defaultStorage()): string | null {
  try {
    return storage?.getItem(PENDING_INVITE_CODE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}
export function setPendingInviteCode(code: string | null, storage: StorageLike | null = defaultStorage()): void {
  try {
    const trimmed = code?.trim();
    if (trimmed) storage?.setItem(PENDING_INVITE_CODE_KEY, trimmed);
    else storage?.removeItem(PENDING_INVITE_CODE_KEY);
  } catch {}
}
const pendingKeyFor = (ownerDid?: string) =>
  ownerDid ? `${PENDING_AI_REDEEM_KEY}:${ownerDid}` : PENDING_AI_REDEEM_KEY;
function readPendingRecord(storage: StorageLike | null, key: string): PendingAiRedeem | null {
  try {
    const p = JSON.parse(storage?.getItem(key) ?? 'null') as Partial<PendingAiRedeem> | null;
    if (typeof p?.kid !== 'string' || typeof p?.msg !== 'string' || typeof p?.sig !== 'string') return null;
    const ownerDid = typeof p.ownerDid === 'string' && p.ownerDid.trim() ? p.ownerDid.trim() : undefined;
    return ownerDid ? { kid: p.kid, msg: p.msg, sig: p.sig, ownerDid } : { kid: p.kid, msg: p.msg, sig: p.sig };
  } catch {
    return null;
  }
}
export function getPendingAiRedeem(
  storage: StorageLike | null = defaultStorage(),
  ownerDid?: string,
): PendingAiRedeem | null {
  const owner = ownerDid?.trim();
  const scoped = owner ? readPendingRecord(storage, pendingKeyFor(owner)) : null;
  if (scoped && (!scoped.ownerDid || scoped.ownerDid === owner)) return scoped;
  const unbound = readPendingRecord(storage, PENDING_AI_REDEEM_KEY);
  return unbound && (!owner || !unbound.ownerDid || unbound.ownerDid === owner) ? unbound : null;
}
export function setPendingAiRedeem(token: PendingAiRedeem, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  const owner = token.ownerDid?.trim();
  const rec = owner
    ? { kid: token.kid, msg: token.msg, sig: token.sig, ownerDid: owner }
    : { kid: token.kid, msg: token.msg, sig: token.sig };
  try {
    storage.setItem(pendingKeyFor(owner), JSON.stringify(rec));
  } catch {
    return false;
  }
  try {
    const u = owner ? readPendingRecord(storage, PENDING_AI_REDEEM_KEY) : null;
    if (u && (u.ownerDid === owner || (!u.ownerDid && u.kid === rec.kid && u.msg === rec.msg && u.sig === rec.sig))) {
      storage.removeItem(PENDING_AI_REDEEM_KEY);
    }
  } catch {}
  return true;
}
export function clearPendingAiRedeem(storage: StorageLike | null = defaultStorage(), ownerDid?: string): void {
  try {
    const owner = ownerDid?.trim();
    if (!owner) {
      storage?.removeItem(PENDING_AI_REDEEM_KEY);
      return;
    }
    const hadScoped = readPendingRecord(storage, pendingKeyFor(owner)) !== null;
    storage?.removeItem(pendingKeyFor(owner));
    const u = readPendingRecord(storage, PENDING_AI_REDEEM_KEY);
    if (u && (u.ownerDid === owner || (!hadScoped && !u.ownerDid))) storage?.removeItem(PENDING_AI_REDEEM_KEY);
  } catch {}
}

export async function hasPendingBriandReplay(code: string, options: MintCallOptions = {}): Promise<boolean> {
  const trimmed = code.trim();
  if (!trimmed) return false;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  return readReplaySlot(storage, await replayKeyFor(trimmed, options.mintUrl), (options.now ?? Date.now)()) !== null;
}

function readReplaySlot(storage: StorageLike | null, key: string, now: number): ReplaySlot | null {
  try {
    const s = JSON.parse(storage?.getItem(key) ?? 'null') as Partial<ReplaySlot> | null;
    if (
      s &&
      typeof s.requestId === 'string' &&
      typeof s.kid === 'string' &&
      typeof s.preparedMsg === 'string' &&
      typeof s.inv === 'string' &&
      typeof s.blindedMsg === 'string' &&
      typeof s.expiresAt === 'number' &&
      now < s.expiresAt
    ) {
      return s as ReplaySlot;
    }
    storage?.removeItem(key);
  } catch {}
  return null;
}

const importPublicKey = (jwk: BlindIssuerJwk) =>
  crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: jwk.alg, ext: true },
    { name: 'RSA-PSS', hash: 'SHA-384' },
    true,
    ['verify'],
  );

/** Blinds ONE `briand:plan-13w` output, redeems `scope: 'briand'` with a fixed 10m replay `requestId`, unblinds, and saves to `briand:pending-ai-redeem`. */
export async function redeemBriandPlan(
  code: string,
  options: MintCallOptions & { ownerDid?: string } = {},
): Promise<BlindToken> {
  const trimmed = code.trim();
  if (!trimmed) throw new Error('Enter an invite code first.');
  const base = baseOf(options.mintUrl);
  const fetchFn = options.fetchFn ?? fetch;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = (options.now ?? Date.now)();
  const config = await fetchMintConfig({ mintUrl: base, fetchFn, now: options.now });
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  const replayKey = await replayKeyFor(trimmed, base);

  let slot = readReplaySlot(storage, replayKey, now);
  let jwk = slot ? config.keys.find(k => k.kid === slot!.kid) : undefined;
  if (!slot || !jwk) {
    jwk =
      config.keys.find(
        k => k.aud === 'briand' && k.unit === 'plan-13w' && k.active && k.epoch === config.currentEpoch,
      ) ?? config.keys.find(k => k.aud === 'briand' && k.unit === 'plan-13w' && k.active);
    if (!jwk) throw mintErr('Mint has no active signing key for briand:plan-13w.', 503, 'KEY_UNAVAILABLE');
    const pub = await importPublicKey(jwk);
    const preparedMsg = suite.prepare(crypto.getRandomValues(new Uint8Array(32)));
    const { blindedMsg, inv } = await suite.blind(pub, preparedMsg);
    slot = {
      requestId: crypto.randomUUID(),
      kid: jwk.kid,
      preparedMsg: toBase64Url(preparedMsg),
      inv: toBase64Url(inv),
      blindedMsg: toBase64Url(blindedMsg),
      expiresAt: now + REDEEM_REPLAY_TTL_MS,
    };
    try {
      storage?.setItem(replayKey, JSON.stringify(slot));
    } catch {}
  }

  const publicKey = await importPublicKey(jwk);
  const res = await fetchFn(`${base}/v1/invites/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: trimmed,
      scope: 'briand',
      outputs: [{ kid: slot.kid, blindedMsg: slot.blindedMsg }],
      requestId: slot.requestId,
    }),
  });
  if (!res.ok) {
    const err = await readMintError(res, `Could not redeem invite (${res.status}).`);
    if (err.code === 'InvalidOutputKey') configCache.delete(base);
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      try {
        storage?.removeItem(replayKey);
      } catch {}
    }
    throw err;
  }

  const body = (await res.json()) as { signatures?: Array<{ kid: string; blindSig: string }> };
  const sigItem = body.signatures?.[0];
  if (!Array.isArray(body.signatures) || body.signatures.length !== 1 || !sigItem || sigItem.kid !== slot.kid) {
    throw mintErr('Mint returned an invalid blind signature payload.', 502, 'INVALID_SIGNATURE');
  }
  const blindSig = fromBase64Url(sigItem.blindSig);
  if (blindSig.byteLength !== 256)
    throw mintErr('Mint returned an invalid blind signature length.', 502, 'INVALID_SIGNATURE');
  const sig = await suite.finalize(publicKey, fromBase64Url(slot.preparedMsg), blindSig, fromBase64Url(slot.inv));
  const token: BlindToken = { kid: slot.kid, msg: slot.preparedMsg, sig: toBase64Url(sig) };
  const ownerDid = options.ownerDid?.trim();
  if (setPendingAiRedeem(ownerDid ? { ...token, ownerDid } : token, storage)) {
    try {
      storage?.removeItem(replayKey);
    } catch {}
  }
  return token;
}

/** Creates a 15-minute Mint-hosted storage handoff ID, or returns `null` cleanly on `409 ScopeUnavailable`. */
export async function createStorageHandoff(
  code: string,
  options: MintCallOptions = {},
): Promise<StorageHandoffResult | null> {
  const trimmed = code.trim();
  if (!trimmed) return null;
  const res = await (options.fetchFn ?? fetch)(`${baseOf(options.mintUrl)}/v1/handoff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: trimmed, scope: 'storage' }),
  });
  if (res.status === 409) return null;
  if (!res.ok) throw await readMintError(res, `Could not prepare storage handoff (${res.status}).`);
  const body = (await res.json()) as Partial<StorageHandoffResult>;
  if (typeof body.handoffId !== 'string' || !body.handoffId.trim() || typeof body.expiresAt !== 'string') {
    throw mintErr('Mint returned an invalid storage handoff.', 502, 'INVALID_HANDOFF');
  }
  return { handoffId: body.handoffId.trim(), expiresAt: body.expiresAt, grants: body.grants ?? [] };
}

/** Replies to Wallet popup `enbox:get-storage-handoff` from `walletUrl`'s exact origin with `{ handoffId }`. */
export function attachStorageHandoffListener(walletUrl: string, getHandoffId: () => string | null): () => void {
  if (typeof window === 'undefined') return () => {};
  const expectedOrigin = new URL(walletUrl).origin;
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== expectedOrigin || event.data?.type !== 'enbox:get-storage-handoff') return;
    const source = event.source as WindowProxy | null;
    if (!source || typeof source.postMessage !== 'function') return;
    source.postMessage({ type: 'enbox:storage-handoff', handoffId: getHandoffId() ?? null }, expectedOrigin);
  };
  window.addEventListener('message', onMessage);
  return () => window.removeEventListener('message', onMessage);
}
