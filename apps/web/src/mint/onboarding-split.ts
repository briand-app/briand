import { withBrowserLock } from '../browser-lock';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { countMintTokenCredits, planStarterPack } from './planning';
import { claimMintInvite, fetchMintConfig, previewMintInvite, splitMintTokensForAmount } from './protocol';
import {
  getOnboardingMintCredits,
  getOnboardingMintTokens,
  mergeTokenLists,
  normalizeBaseUrl,
  readOnboardingStorageHandoff,
  readOnboardingStorageSplit,
  resolveStorage,
  setOnboardingMintTokens,
} from './storage';
import {
  DEFAULT_MINT_URL,
  ONBOARDING_STORAGE_SPLIT_KEY,
  type BlindToken,
  type OnboardingStorageSplit,
  type StarterStorageMessageListenerOptions,
  type StorageLike,
} from './types';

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

export async function claimInviteAndSplitForWalletUnlocked(params: {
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
  if (existingSplit) {
    if (existingSplit.mintUrl === mintUrl && existingSplit.blindNodes === blindNodes) {
      const remaining = getOnboardingMintTokens(storage);
      return {
        mintUrl: existingSplit.mintUrl,
        tokens: existingSplit.tokens,
        blocksPerEndpoint: existingSplit.blocksPerEndpoint,
        storageMbPerNode: existingSplit.storageMbPerNode,
        remainingCredits: countMintTokenCredits(remaining, config),
      };
    }
    if (existingSplit.openerClaimed) {
      const remaining = getOnboardingMintTokens(storage);
      return {
        mintUrl: existingSplit.mintUrl,
        tokens: existingSplit.tokens,
        blocksPerEndpoint: existingSplit.blocksPerEndpoint,
        storageMbPerNode: existingSplit.storageMbPerNode,
        remainingCredits: countMintTokenCredits(remaining, config),
      };
    }
    if (existingSplit.mintUrl !== mintUrl) {
      throw new Error(
        'Starter storage credits were already prepared for another mint. Reconcile or finish connecting before changing mints.',
      );
    }
  }

  let pool = getOnboardingMintTokens(storage);
  if (existingSplit && existingSplit.mintUrl === mintUrl && existingSplit.blindNodes !== blindNodes) {
    // Re-splitting for a different blindNodes count must merge previously split bearer tokens
    // back into the pool instead of overwriting ONBOARDING_STORAGE_SPLIT_KEY and losing them.
    pool = mergeTokenLists(pool, existingSplit.tokens).merged;
  }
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
}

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
  return withBrowserLock('enbox-mint:onboarding', () => claimInviteAndSplitForWalletUnlocked(params));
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
          const existingHandoff = readOnboardingStorageHandoff(storage);
          if (existingSplit?.boundOwnerDid || existingHandoff?.boundOwnerDid) {
            return;
          }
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
      void withBrowserLock('enbox-mint:onboarding', async () => {
        const res = await claimInviteAndSplitForWalletUnlocked({
          inviteCode: options.getInviteCode(),
          blindTokenEndpoints: blindNodes,
          mintUrl: options.mintUrl,
          storage: options.storage,
          fetchFn: options.fetchFn,
        });
        const resolved = resolveStorage(options.storage);
        const currentSplit = readOnboardingStorageSplit(resolved);
        if (currentSplit) {
          resolved.setItem(
            ONBOARDING_STORAGE_SPLIT_KEY,
            JSON.stringify({ ...currentSplit, openerClaimed: true } satisfies OnboardingStorageSplit),
          );
        }
        return res;
      })
        .then(res => {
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
