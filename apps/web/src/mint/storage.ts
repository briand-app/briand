import { computePendingBriandBatchId, countMintTokenCredits } from './planning';
import {
  MINT_CHANGE_PREFIX,
  ONBOARDING_HANDOFF_KEY,
  ONBOARDING_MINT_TOKENS_KEY,
  ONBOARDING_STORAGE_SPLIT_KEY,
  PENDING_BRIAND_META_PREFIX,
  PENDING_BRIAND_PREFIX,
  PENDING_INVITE_CODE_KEY,
  type BlindToken,
  type MintConfigDocument,
  type OnboardingStorageHandoff,
  type OnboardingStorageSplit,
  type PendingBriandBatchMeta,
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

export function resolveStorage(override?: StorageLike): StorageLike {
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

export function resolveSessionStorage(override?: StorageLike): StorageLike {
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

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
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

export function writeTokenList(key: string, tokens: readonly BlindToken[], storage: StorageLike): void {
  if (tokens.length === 0) {
    storage.removeItem(key);
    return;
  }
  storage.setItem(key, JSON.stringify(tokens));
}

export function mergeTokensIntoOwnerChange(
  ownerDid: string,
  tokens: readonly BlindToken[],
  storage: StorageLike,
): void {
  const changeKey = `${MINT_CHANGE_PREFIX}${ownerDid}`;
  const { merged } = mergeTokenLists(readTokenList(changeKey, storage), tokens);
  writeTokenList(changeKey, merged, storage);
}

export function getSavedMintChange(ownerDid: string, storage?: StorageLike): BlindToken[] {
  if (!ownerDid) return [];
  return readTokenList(`${MINT_CHANGE_PREFIX}${ownerDid}`, resolveStorage(storage));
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

export function getPendingBriandStorageKey(ownerDid: string): string {
  return `${PENDING_BRIAND_PREFIX}${ownerDid}`;
}

export function getSavedMintChangeStorageKey(ownerDid: string): string {
  return `${MINT_CHANGE_PREFIX}${ownerDid}`;
}

export function getPendingBriandBatchId(ownerDid: string, storage?: StorageLike): string {
  if (!ownerDid) return '';
  return computePendingBriandBatchId(getPendingBriandTokens(ownerDid, storage));
}

export function writePendingBriandMeta(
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

export function clearPendingBriandMeta(ownerDid: string, storage: StorageLike): void {
  storage.removeItem(`${PENDING_BRIAND_META_PREFIX}${ownerDid}`);
}

export function hasRecordedExpiredPendingToken(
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

export function getPendingInviteCode(sessionStore?: StorageLike): string | null {
  try {
    const value = resolveSessionStorage(sessionStore).getItem(PENDING_INVITE_CODE_KEY)?.trim() || '';
    return value || null;
  } catch {
    return null;
  }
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

export function getOnboardingMintTokens(storage?: StorageLike): BlindToken[] {
  return readTokenList(ONBOARDING_MINT_TOKENS_KEY, resolveStorage(storage));
}

export function setOnboardingMintTokens(tokens: readonly BlindToken[], storage?: StorageLike): void {
  writeTokenList(ONBOARDING_MINT_TOKENS_KEY, tokens, resolveStorage(storage));
}

export function getOnboardingMintCredits(config?: MintConfigDocument, storage?: StorageLike): number {
  return countMintTokenCredits(getOnboardingMintTokens(storage), config);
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

export function readOnboardingStorageSplit(storage: StorageLike): OnboardingStorageSplit | null {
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
