import { countMintTokenCredits } from './planning';
import {
  MINT_CHANGE_PREFIX,
  ONBOARDING_HANDOFF_KEY,
  ONBOARDING_MINT_TOKENS_KEY,
  ONBOARDING_STORAGE_SPLIT_KEY,
  PENDING_BRIAND_PREFIX,
  PENDING_INVITE_CODE_KEY,
  type BlindToken,
  type MintConfigDocument,
  type OnboardingStorageHandoff,
  type OnboardingStorageSplit,
  type StorageLike,
} from './types';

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
  return fallbackMemoryStorage;
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function isBlindToken(item: unknown): item is BlindToken {
  return (
    !!item &&
    typeof item === 'object' &&
    typeof (item as BlindToken).kid === 'string' &&
    typeof (item as BlindToken).msg === 'string' &&
    typeof (item as BlindToken).sig === 'string'
  );
}

export function readJson<T>(key: string, storage: StorageLike, validate: (value: unknown) => value is T): T | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJson(key: string, value: unknown | null, storage: StorageLike): void {
  if (value === null || value === undefined) storage.removeItem(key);
  else storage.setItem(key, JSON.stringify(value));
}

export function mergeTokenLists(
  base: readonly BlindToken[],
  incoming: readonly BlindToken[],
): { merged: BlindToken[]; added: number } {
  const seen = new Set(base.map(t => `${t.kid}:${t.msg}`));
  const merged = [...base];
  let added = 0;
  for (const token of incoming) {
    const id = `${token.kid}:${token.msg}`;
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(token);
    added += 1;
  }
  return { merged, added };
}

export function readTokenList(key: string, storage: StorageLike): BlindToken[] {
  const parsed = readJson(key, storage, (value): value is unknown[] => Array.isArray(value));
  return parsed ? parsed.filter(isBlindToken) : [];
}

export function writeTokenList(key: string, tokens: readonly BlindToken[], storage: StorageLike): void {
  writeJson(key, tokens.length === 0 ? null : tokens, storage);
}

export function mergeTokensIntoOwnerChange(
  ownerDid: string,
  tokens: readonly BlindToken[],
  storage: StorageLike,
): void {
  const changeKey = `${MINT_CHANGE_PREFIX}${ownerDid}`;
  writeTokenList(changeKey, mergeTokenLists(readTokenList(changeKey, storage), tokens).merged, storage);
}

export function getSavedMintChangeCredits(
  ownerDid: string,
  config?: MintConfigDocument,
  storage?: StorageLike,
): number {
  if (!ownerDid) return 0;
  return countMintTokenCredits(readTokenList(`${MINT_CHANGE_PREFIX}${ownerDid}`, resolveStorage(storage)), config);
}

export function getPendingBriandTokens(ownerDid: string, storage?: StorageLike): BlindToken[] {
  return ownerDid ? readTokenList(`${PENDING_BRIAND_PREFIX}${ownerDid}`, resolveStorage(storage)) : [];
}

export function sameTokenBatch(a: readonly BlindToken[], b: readonly BlindToken[]): boolean {
  return (
    a.length === b.length &&
    a.every((token, index) => {
      const other = b[index];
      return token.kid === other.kid && token.msg === other.msg && token.sig === other.sig;
    })
  );
}

export function getPendingInviteCode(sessionStore?: StorageLike): string | null {
  try {
    return resolveStorage(sessionStore, 'sessionStorage').getItem(PENDING_INVITE_CODE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

export function setPendingInviteCode(code: string | null, sessionStore?: StorageLike): void {
  try {
    const store = resolveStorage(sessionStore, 'sessionStorage');
    const trimmed = code?.trim() || '';
    if (!trimmed) store.removeItem(PENDING_INVITE_CODE_KEY);
    else store.setItem(PENDING_INVITE_CODE_KEY, trimmed);
  } catch {
    /* Ignore storage errors */
  }
}

export function getOnboardingMintTokens(storage?: StorageLike): BlindToken[] {
  return readTokenList(ONBOARDING_MINT_TOKENS_KEY, resolveStorage(storage));
}

export function getOnboardingMintCredits(config?: MintConfigDocument, storage?: StorageLike): number {
  return countMintTokenCredits(getOnboardingMintTokens(storage), config);
}

function isOnboardingHandoff(value: unknown): value is OnboardingStorageHandoff {
  const v = value as Partial<OnboardingStorageHandoff> | null;
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof v.handoffId === 'string' &&
      typeof v.reclaimSecret === 'string' &&
      typeof v.apiBase === 'string' &&
      typeof v.expiresAt === 'string' &&
      typeof v.token === 'string',
  );
}

function isOnboardingSplit(value: unknown): value is OnboardingStorageSplit {
  const v = value as Partial<OnboardingStorageSplit> | null;
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof v.mintUrl === 'string' &&
      typeof v.blindNodes === 'number' &&
      typeof v.blocksPerEndpoint === 'number' &&
      typeof v.storageMbPerNode === 'number' &&
      Array.isArray(v.tokens) &&
      v.tokens.length > 0 &&
      v.tokens.every(isBlindToken),
  );
}

export function readOnboardingStorageHandoff(storage?: StorageLike): OnboardingStorageHandoff | null {
  return readJson(ONBOARDING_HANDOFF_KEY, resolveStorage(storage), isOnboardingHandoff);
}

export function readOnboardingStorageSplit(storage: StorageLike): OnboardingStorageSplit | null {
  return readJson(ONBOARDING_STORAGE_SPLIT_KEY, storage, isOnboardingSplit);
}

export interface OnboardingState {
  handoff: OnboardingStorageHandoff | null;
  split: OnboardingStorageSplit | null;
}

export function readOnboardingState(storage: StorageLike): OnboardingState {
  return {
    handoff: readOnboardingStorageHandoff(storage),
    split: readOnboardingStorageSplit(storage),
  };
}

export function isOnboardingBoundToOther(state: OnboardingState, ownerDid?: string): boolean {
  const check = (bound?: string) => (ownerDid ? Boolean(bound && bound !== ownerDid) : Boolean(bound));
  return check(state.handoff?.boundOwnerDid) || check(state.split?.boundOwnerDid);
}

export function bindOnboardingOwner(storage: StorageLike, state: OnboardingState, ownerDid: string): void {
  if (state.handoff && !state.handoff.boundOwnerDid) {
    writeJson(
      ONBOARDING_HANDOFF_KEY,
      { ...state.handoff, boundOwnerDid: ownerDid } satisfies OnboardingStorageHandoff,
      storage,
    );
  }
  if (state.split && !state.split.boundOwnerDid) {
    writeJson(
      ONBOARDING_STORAGE_SPLIT_KEY,
      { ...state.split, boundOwnerDid: ownerDid } satisfies OnboardingStorageSplit,
      storage,
    );
  }
}

export function hasUnboundOnboardingStorageSplit(storage?: StorageLike): boolean {
  const split = readOnboardingStorageSplit(resolveStorage(storage));
  return Boolean(split && !split.boundOwnerDid);
}

export function hasUnresolvedOnboardingHandoff(storage?: StorageLike, ownerDid?: string): boolean {
  const state = readOnboardingState(resolveStorage(storage));
  if (!state.handoff && (!state.split || state.split.openerClaimed)) return false;
  if (!ownerDid) return Boolean(state.handoff);
  if (isOnboardingBoundToOther(state, ownerDid)) return false;
  return Boolean(state.handoff || (state.split && !state.split.openerClaimed));
}
