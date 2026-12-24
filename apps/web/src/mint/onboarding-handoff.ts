import { toBase64Url } from '@briand/shared/capability-contract';
import { withBrowserLock } from '../browser-lock';
import { claimInviteAndSplitForWalletUnlocked } from './onboarding-split';
import { countMintTokenCredits } from './planning';
import { fetchMintConfig } from './protocol';
import {
  bindOnboardingOwner,
  getOnboardingMintTokens,
  isOnboardingBoundToOther,
  mergeTokenLists,
  mergeTokensIntoOwnerChange,
  normalizeBaseUrl,
  readOnboardingState,
  readTokenList,
  resolveStorage,
  writeJson,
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
  type ReclaimOnboardingSplitResult,
  type StorageLike,
} from './types';

function encodeStarterHandoffToken(handoffId: string, apiBase: string): string {
  const normalized = normalizeBaseUrl(apiBase);
  if (!normalized || normalized === DEFAULT_PUBLIC_API_ORIGIN) return handoffId;
  return `${handoffId}.${toBase64Url(new TextEncoder().encode(normalized))}`;
}

export function migrateOnboardingTokensToOwner(ownerDid: string, storage?: StorageLike): number {
  if (!ownerDid) return 0;
  const resolved = resolveStorage(storage);
  const state = readOnboardingState(resolved);

  // Never transfer an unresolved onboarding attempt bound to a different wallet.
  if (isOnboardingBoundToOther(state, ownerDid)) return 0;

  // Only clear split state when popup explicitly confirmed claiming and no unresolved handoff remains.
  if (!state.handoff && state.split?.openerClaimed) {
    resolved.removeItem(ONBOARDING_STORAGE_SPLIT_KEY);
  } else if (state.handoff && !state.handoff.boundOwnerDid) {
    bindOnboardingOwner(resolved, state, ownerDid);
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
  const apiBase = normalizeBaseUrl(params.apiBase);
  if (!apiBase) return null;

  return withBrowserLock('enbox-mint:onboarding', async () => {
    const storage = resolveStorage(params.storage);
    const state = readOnboardingState(storage);
    // Never reuse or hand out a storage split/handoff bound to a prior wallet.
    if (isOnboardingBoundToOther(state)) return null;

    const code = params.inviteCode?.trim() || '';
    if (!state.split && getOnboardingMintTokens(storage).length === 0 && !code) return null;

    const blindNodes = Math.max(1, Math.floor(params.blindTokenEndpoints ?? 2));
    const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);
    const expiryMs = state.handoff ? Date.parse(state.handoff.expiresAt) : NaN;
    if (
      state.split?.mintUrl === mintUrl &&
      state.split.blindNodes === blindNodes &&
      state.handoff?.apiBase === apiBase &&
      Number.isFinite(expiryMs) &&
      expiryMs - Date.now() > 120_000
    ) {
      return state.handoff;
    }

    const split = await claimInviteAndSplitForWalletUnlocked({
      inviteCode: code || null,
      blindTokenEndpoints: blindNodes,
      mintUrl,
      storage,
      fetchFn: params.fetchFn,
    });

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
    writeJson(ONBOARDING_HANDOFF_KEY, record, storage);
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
  const { ownerDid } = params;
  const state = readOnboardingState(storage);
  const { handoff, split } = state;

  // Enforce binding across BOTH handoff and split before any transition:
  // a bound split/handoff can only be reconciled by its bound owner (never anonymously or by another DID).
  if (isOnboardingBoundToOther(state, ownerDid)) {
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
      bindOnboardingOwner(storage, state, ownerDid);
      return { found: false, reclaimed: false, claimed, unresolved: true, restoredCredits: 0 };
    }
    const result = (await response.json()) as { found?: boolean; reclaimed?: boolean; claimed?: boolean };
    reclaimed = Boolean(result.reclaimed);
    claimed = claimed || Boolean(result.claimed);
    found = result.found !== undefined ? Boolean(result.found) : reclaimed || claimed;
  } catch {
    bindOnboardingOwner(storage, state, ownerDid);
    return { found: false, reclaimed: false, claimed, unresolved: true, restoredCredits: 0 };
  }

  if (claimed) {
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
  bindOnboardingOwner(storage, state, ownerDid);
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
