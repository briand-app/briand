import type { RedeemEntitlementsResponse } from '../api';
import { withBrowserLock } from '../browser-lock';
import {
  computePendingBriandBatchId,
  countMintTokenCredits,
  planBriandAllocation,
  selectBatchTokens,
} from './planning';
import { claimMintInvite, exchangeMintTokens, fetchMintConfig } from './protocol';
import {
  clearPendingBriandMeta,
  getSavedMintChangeCredits,
  hasRecordedExpiredPendingToken,
  mergeTokenLists,
  mergeTokensIntoOwnerChange,
  normalizeBaseUrl,
  readTokenList,
  resolveStorage,
  writePendingBriandMeta,
  writeTokenList,
} from './storage';
import {
  DEFAULT_MINT_URL,
  MINT_CHANGE_PREFIX,
  PENDING_BRIAND_PREFIX,
  PendingCreditsAmbiguousError,
  PendingCreditsExpiredError,
  isTokenAlreadySpentError,
  isTokenExpiredError,
  isUnknownKeyError,
  type BlindToken,
  type BriandAllocationMode,
  type ClearPendingBatchResult,
  type RedeemInviteResult,
  type StorageLike,
} from './types';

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
  return withBrowserLock(`enbox-mint:${ownerDid}`, async () => {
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

async function redeemPendingBatchOnGateway(params: {
  ownerDid: string;
  tokens: readonly BlindToken[];
  batchId: string;
  pendingKey: string;
  storage: StorageLike;
  nowMs: number;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
}): Promise<RedeemEntitlementsResponse> {
  try {
    const result = await params.redeemOnGateway(params.tokens);
    writeTokenList(params.pendingKey, [], params.storage);
    clearPendingBriandMeta(params.ownerDid, params.storage);
    return result;
  } catch (err) {
    if (isTokenAlreadySpentError(err)) {
      // Retain pending tokens rather than silently discarding or pretending confirmation.
      throw new PendingCreditsAmbiguousError(undefined, params.batchId);
    }
    if (
      isTokenExpiredError(err) ||
      (isUnknownKeyError(err) &&
        hasRecordedExpiredPendingToken(params.ownerDid, params.tokens, params.batchId, params.storage, params.nowMs))
    ) {
      throw new PendingCreditsExpiredError(undefined, params.batchId);
    }
    throw err;
  }
}

export async function retryPendingBriandTokens(params: {
  ownerDid: string;
  redeemOnGateway: (blindTokens: readonly BlindToken[]) => Promise<RedeemEntitlementsResponse>;
  storage?: StorageLike;
  now?: () => number;
}): Promise<RedeemEntitlementsResponse | null> {
  return withBrowserLock(`enbox-mint:${params.ownerDid}`, async () => {
    const storage = resolveStorage(params.storage);
    const pendingKey = `${PENDING_BRIAND_PREFIX}${params.ownerDid}`;
    const pending = readTokenList(pendingKey, storage);
    if (pending.length === 0) return null;
    return redeemPendingBatchOnGateway({
      ownerDid: params.ownerDid,
      tokens: pending,
      batchId: computePendingBriandBatchId(pending),
      pendingKey,
      storage,
      nowMs: (params.now ?? Date.now)(),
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
    const pendingBatchId = computePendingBriandBatchId(exchanged.tokens);
    writePendingBriandMeta(params.ownerDid, pendingBatchId, exchanged.tokens, config, storage);

    const response = await redeemPendingBatchOnGateway({
      ownerDid: params.ownerDid,
      tokens: exchanged.tokens,
      batchId: pendingBatchId,
      pendingKey,
      storage,
      nowMs: Date.now(),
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
