import type { RedeemEntitlementsResponse } from '../api';
import { withBrowserLock } from '../browser-lock';
import { countMintTokenCredits, planBriandAllocation, selectBatchTokens } from './planning';
import { claimMintInvite, exchangeMintTokens, fetchMintConfig } from './protocol';
import {
  getSavedMintChangeCredits,
  mergeTokenLists,
  mergeTokensIntoOwnerChange,
  normalizeBaseUrl,
  readTokenList,
  resolveStorage,
  sameTokenBatch,
  writeTokenList,
} from './storage';
import {
  DEFAULT_MINT_URL,
  MINT_CHANGE_PREFIX,
  PENDING_BRIAND_PREFIX,
  type BlindToken,
  type BriandAllocationMode,
  type RedeemInviteResult,
  type StorageLike,
} from './types';

/** Clear pending Briand tokens only if storage still holds the exact expected batch under the owner lock. */
export async function clearPendingBriandTokens(
  ownerDid: string,
  expectedTokens: readonly BlindToken[],
  storage?: StorageLike,
): Promise<boolean> {
  if (!ownerDid || expectedTokens.length === 0) return false;
  return withBrowserLock(`enbox-mint:${ownerDid}`, async () => {
    const resolved = resolveStorage(storage);
    const pendingKey = `${PENDING_BRIAND_PREFIX}${ownerDid}`;
    const current = readTokenList(pendingKey, resolved);
    if (!sameTokenBatch(current, expectedTokens)) return false;
    writeTokenList(pendingKey, [], resolved);
    return true;
  });
}

async function redeemPendingBatchOnGateway(params: {
  tokens: readonly BlindToken[];
  pendingKey: string;
  storage: StorageLike;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
}): Promise<RedeemEntitlementsResponse> {
  const result = await params.redeemOnGateway(params.tokens);
  writeTokenList(params.pendingKey, [], params.storage);
  return result;
}

export async function retryPendingBriandTokens(params: {
  ownerDid: string;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
  storage?: StorageLike;
}): Promise<RedeemEntitlementsResponse | null> {
  return withBrowserLock(`enbox-mint:${params.ownerDid}`, async () => {
    const storage = resolveStorage(params.storage);
    const pendingKey = `${PENDING_BRIAND_PREFIX}${params.ownerDid}`;
    const pending = readTokenList(pendingKey, storage);
    if (pending.length === 0) return null;
    return redeemPendingBatchOnGateway({
      tokens: pending,
      pendingKey,
      storage,
      redeemOnGateway: params.redeemOnGateway,
    });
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
  return withBrowserLock(`enbox-mint:${params.ownerDid}`, async () => {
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
    const { merged: nextSavedChange } = mergeTokenLists(latestChange, exchanged.change);
    writeTokenList(changeKey, nextSavedChange, storage);
    writeTokenList(pendingKey, exchanged.tokens, storage);

    const response = await redeemPendingBatchOnGateway({
      tokens: exchanged.tokens,
      pendingKey,
      storage,
      redeemOnGateway: params.redeemOnGateway,
    });
    return {
      applied: true,
      claimedCredits,
      vmDaysAdded: plan.vmDaysAdded,
      llmUsdAdded: plan.llmUsdAdded,
      changeCredits: countMintTokenCredits(nextSavedChange, config),
      redeemed: response.redeemed,
      status: response.status,
    };
  });
}
