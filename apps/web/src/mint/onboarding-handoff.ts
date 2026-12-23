import { withBrowserLock } from '../browser-lock';
import { claimInviteAndSplitForWalletUnlocked } from './onboarding-split';
import { countMintTokenCredits } from './planning';
import { fetchMintConfig } from './protocol';
import {
  getOnboardingMintTokens,
  mergeTokenLists,
  mergeTokensIntoOwnerChange,
  normalizeBaseUrl,
  readOnboardingStorageHandoff,
  readOnboardingStorageSplit,
  readTokenList,
  resolveStorage,
  writeTokenList,
} from './storage';
import {
  DEFAULT_MINT_URL,
  DEFAULT_PUBLIC_API_ORIGIN,
  MINT_CHANGE_PREFIX,
  ONBOARDING_HANDOFF_KEY,
  ONBOARDING_MINT_TOKENS_KEY,
  ONBOARDING_STORAGE_SPLIT_KEY,
  type OnboardingStorageHandoff,
  type OnboardingStorageSplit,
  type ReclaimOnboardingSplitResult,
  type StorageLike,
} from './types';

function encodeStarterHandoffToken(handoffId: string, apiBase: string): string {
  const normalized = apiBase.trim().replace(/\/+$/, '');
  if (!normalized || normalized === DEFAULT_PUBLIC_API_ORIGIN) return handoffId;
  const bytes = new TextEncoder().encode(normalized);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${handoffId}.${encoded}`;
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
  const { merged, added } = mergeTokenLists(readTokenList(changeKey, resolved), onboarding);
  writeTokenList(changeKey, merged, resolved);
  writeTokenList(ONBOARDING_MINT_TOKENS_KEY, [], resolved);
  return added;
}

export async function prepareOnboardingStorageHandoff(params: {
  inviteCode?: string | null;
  apiBase: string;
  blindTokenEndpoints?: number;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<OnboardingStorageHandoff | null> {
  const apiBase = params.apiBase.trim().replace(/\/+$/, '');
  if (!apiBase) return null;

  return withBrowserLock('enbox-mint:onboarding', async () => {
    const storage = resolveStorage(params.storage);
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
    const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
    const splitMatchesExisting = Boolean(
      existingSplit && existingSplit.mintUrl === mintUrl && existingSplit.blindNodes === blindNodes,
    );
    const existingExpiryMs = existingHandoff ? Date.parse(existingHandoff.expiresAt) : NaN;
    if (
      splitMatchesExisting &&
      existingHandoff &&
      existingHandoff.apiBase === apiBase &&
      Number.isFinite(existingExpiryMs) &&
      existingExpiryMs - Date.now() > 120_000
    ) {
      return existingHandoff;
    }

    const split = await claimInviteAndSplitForWalletUnlocked({
      inviteCode: code || null,
      blindTokenEndpoints: blindNodes,
      mintUrl,
      storage,
      fetchFn: params.fetchFn,
    });

    const currentHandoff = readOnboardingStorageHandoff(storage);
    const expiryMs = currentHandoff ? Date.parse(currentHandoff.expiresAt) : NaN;
    if (
      splitMatchesExisting &&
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
  });
}

async function reclaimUnusedOnboardingStorageSplitUnlocked(params: {
  ownerDid: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<ReclaimOnboardingSplitResult> {
  const storage = resolveStorage(params.storage);
  const fetchFn = params.fetchFn ?? fetch;
  const ownerDid = params.ownerDid;
  const handoff = readOnboardingStorageHandoff(storage);
  const split = readOnboardingStorageSplit(storage);

  // Enforce binding across BOTH handoff and split before any transition:
  // a bound split/handoff can only be reconciled by its bound owner (never anonymously or by another DID).
  const boundOwner = handoff?.boundOwnerDid ?? split?.boundOwnerDid;
  if (boundOwner && boundOwner !== ownerDid) {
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
      // Caller already holds `onboarding` -> `owner` locks in strict order before sending DELETE,
      // so persist recovered credits directly before clearing recovery records (zero nested lock).
      mergeTokensIntoOwnerChange(ownerDid, split.tokens, storage);
      storage.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
      storage.removeItem(ONBOARDING_HANDOFF_KEY);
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

export async function reconcileAndMigrateOnboardingTokens(params: {
  ownerDid: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{ migratedCount: number; reclaim: ReclaimOnboardingSplitResult }> {
  return withBrowserLock('enbox-mint:onboarding', () =>
    withBrowserLock(`enbox-mint:${params.ownerDid}`, async () => {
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
