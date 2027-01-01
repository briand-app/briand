import type { AccountEntitlementRedeemResponse } from '@briand/shared/account-overview';
import { toBase64Url } from '@briand/shared/capability-contract';
import { withBrowserLock } from '../browser-lock';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import {
  inspectInvite,
  normalizeBaseUrl,
  redeemTypedInvite,
  resolveStorage,
  type RedeemTypedInviteResult,
} from './protocol';
import {
  DEFAULT_MINT_URL,
  DEFAULT_PUBLIC_API_ORIGIN,
  PENDING_AI_REDEEM_KEY,
  PENDING_INVITE_CODE_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  isDwnAudience,
  parseKeyId,
  type BlindToken,
  type InviteInfo,
  type MintGrantSpec,
  type PendingAiRedeem,
  type PendingStorageHandoff,
  type StorageLike,
} from './types';

function isBlindToken(item: unknown): item is BlindToken {
  return Boolean(
    item &&
      typeof item === 'object' &&
      typeof (item as BlindToken).kid === 'string' &&
      typeof (item as BlindToken).msg === 'string' &&
      typeof (item as BlindToken).sig === 'string',
  );
}

function isPendingStorageHandoff(value: unknown): value is PendingStorageHandoff {
  const v = value as Partial<PendingStorageHandoff> | null;
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof v.mintUrl === 'string' &&
      v.mintUrl.length > 0 &&
      Array.isArray(v.tokens) &&
      v.tokens.length > 0 &&
      v.tokens.every(isBlindToken) &&
      typeof v.createdAt === 'string',
  );
}

function isPendingAiRedeem(value: unknown): value is PendingAiRedeem {
  const v = value as Partial<PendingAiRedeem> | null;
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof v.intentId === 'string' &&
      v.intentId.length > 0 &&
      isBlindToken(v.token) &&
      typeof v.createdAt === 'string',
  );
}

function readJson<T>(key: string, storage: StorageLike, validate: (value: unknown) => value is T): T | null {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown | null, storage: StorageLike): void {
  if (value === null || value === undefined) storage.removeItem(key);
  else storage.setItem(key, JSON.stringify(value));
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

export function getPendingStorageHandoff(ownerDid?: string, storage?: StorageLike): PendingStorageHandoff | null {
  const record = readJson(PENDING_STORAGE_HANDOFF_KEY, resolveStorage(storage), isPendingStorageHandoff);
  if (!record) return null;
  if (ownerDid && record.boundOwnerDid && record.boundOwnerDid !== ownerDid) return null;
  return record;
}

export function setPendingStorageHandoff(record: PendingStorageHandoff | null, storage?: StorageLike): void {
  writeJson(PENDING_STORAGE_HANDOFF_KEY, record, resolveStorage(storage));
}

export function clearPendingStorageHandoff(ownerDid?: string, storage?: StorageLike): boolean {
  const resolved = resolveStorage(storage);
  const current = readJson(PENDING_STORAGE_HANDOFF_KEY, resolved, isPendingStorageHandoff);
  if (!current) return false;
  if (ownerDid && current.boundOwnerDid && current.boundOwnerDid !== ownerDid) return false;
  resolved.removeItem(PENDING_STORAGE_HANDOFF_KEY);
  return true;
}

export function getPendingAiRedeem(ownerDid?: string, storage?: StorageLike): PendingAiRedeem | null {
  const record = readJson(PENDING_AI_REDEEM_KEY, resolveStorage(storage), isPendingAiRedeem);
  if (!record) return null;
  if (ownerDid && record.boundOwnerDid && record.boundOwnerDid !== ownerDid) return null;
  return record;
}

export function hasForeignPendingAiRedeem(ownerDid?: string, storage?: StorageLike): boolean {
  const record = readJson(PENDING_AI_REDEEM_KEY, resolveStorage(storage), isPendingAiRedeem);
  if (!record || !record.boundOwnerDid) return false;
  return ownerDid ? record.boundOwnerDid !== ownerDid : true;
}

export function hasForeignPendingStorageHandoff(ownerDid?: string, storage?: StorageLike): boolean {
  const record = readJson(PENDING_STORAGE_HANDOFF_KEY, resolveStorage(storage), isPendingStorageHandoff);
  if (!record || !record.boundOwnerDid) return false;
  return ownerDid ? record.boundOwnerDid !== ownerDid : true;
}

export function hasUnboundOnboardingStorageHandoff(storage?: StorageLike): boolean {
  const record = readJson(PENDING_STORAGE_HANDOFF_KEY, resolveStorage(storage), isPendingStorageHandoff);
  return Boolean(record && !record.boundOwnerDid && !record.openerClaimed);
}

export function hasUnboundPendingAiRedeem(storage?: StorageLike): boolean {
  const record = readJson(PENDING_AI_REDEEM_KEY, resolveStorage(storage), isPendingAiRedeem);
  return Boolean(record && !record.boundOwnerDid);
}

export function hasUnresolvedOnboardingHandoff(storage?: StorageLike, ownerDid?: string): boolean {
  const resolved = resolveStorage(storage);
  const handoff = readJson(PENDING_STORAGE_HANDOFF_KEY, resolved, isPendingStorageHandoff);
  if (!handoff || handoff.openerClaimed) return false;
  if (!ownerDid) return !handoff.boundOwnerDid;
  if (handoff.boundOwnerDid && handoff.boundOwnerDid !== ownerDid) return false;
  return true;
}

export function samePendingAiRedeem(
  a: PendingAiRedeem | null | undefined,
  b: PendingAiRedeem | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.intentId === b.intentId &&
    a.token.kid === b.token.kid &&
    a.token.msg === b.token.msg &&
    a.token.sig === b.token.sig
  );
}

/** Clears `briand:pending-ai-redeem` only if storage still holds the exact expected `intentId` & token under lock. */
export async function clearPendingAiRedeem(
  ownerDid: string,
  expected: PendingAiRedeem,
  storage?: StorageLike,
): Promise<boolean> {
  if (!ownerDid || !expected?.intentId) return false;
  return withBrowserLock('enbox-mint:ai-redeem', async () => {
    const resolved = resolveStorage(storage);
    const current = readJson(PENDING_AI_REDEEM_KEY, resolved, isPendingAiRedeem);
    if (!current) return false;
    if (current.boundOwnerDid && current.boundOwnerDid !== ownerDid) return false;
    if (!samePendingAiRedeem(current, expected)) return false;
    resolved.removeItem(PENDING_AI_REDEEM_KEY);
    return true;
  });
}

export function encodeStarterHandoffToken(handoffId: string, apiBase: string): string {
  const normalized = normalizeBaseUrl(apiBase);
  if (!normalized || normalized === DEFAULT_PUBLIC_API_ORIGIN) return handoffId;
  return `${handoffId}.${toBase64Url(new TextEncoder().encode(normalized))}`;
}

export function buildWalletStorageClaimUrl(handoffToken: string, walletUrl: string = DEFAULT_WALLET_URL): string {
  const base = normalizeBaseUrl(walletUrl || DEFAULT_WALLET_URL);
  const url = new URL('/settings/storage', `${base}/`);
  url.searchParams.set('st', handoffToken);
  return url.toString();
}

export function grantsFromDwnTokens(tokens: readonly BlindToken[]): MintGrantSpec[] {
  const counts = new Map<string, MintGrantSpec>();
  for (const token of tokens) {
    const parsed = parseKeyId(token.kid);
    if (!parsed || !isDwnAudience(parsed.aud)) continue;
    const key = `${parsed.aud}:${parsed.unit}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { aud: parsed.aud, unit: parsed.unit, count: 1 });
  }
  return [...counts.values()];
}

function persistRedeemedOutputs(
  result: RedeemTypedInviteResult,
  storage: StorageLike,
  boundOwnerDid?: string,
): { storageHandoff: PendingStorageHandoff | null; aiRedeem: PendingAiRedeem | null } {
  const nowIso = new Date().toISOString();
  let storageHandoff: PendingStorageHandoff | null = null;
  let aiRedeem: PendingAiRedeem | null = null;

  if (result.dwnTokens.length > 0) {
    storageHandoff = {
      mintUrl: result.mintUrl,
      tokens: result.dwnTokens,
      ...(boundOwnerDid ? { boundOwnerDid } : {}),
      createdAt: nowIso,
    };
    writeJson(PENDING_STORAGE_HANDOFF_KEY, storageHandoff, storage);
  }

  if (result.aiTokens.length > 0) {
    aiRedeem = {
      intentId: crypto.randomUUID(),
      token: result.aiTokens[0]!,
      ...(boundOwnerDid ? { boundOwnerDid } : {}),
      createdAt: nowIso,
    };
    writeJson(PENDING_AI_REDEEM_KEY, aiRedeem, storage);
  }

  return { storageHandoff, aiRedeem };
}

async function uploadStorageHandoffTokens(params: {
  handoff: PendingStorageHandoff;
  apiBase: string;
  storage: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<PendingStorageHandoff> {
  const apiBase = normalizeBaseUrl(params.apiBase);
  const existingExpiryMs = params.handoff.expiresAt ? Date.parse(params.handoff.expiresAt) : NaN;
  if (
    params.handoff.handoffId &&
    params.handoff.handoffToken &&
    params.handoff.apiBase === apiBase &&
    Number.isFinite(existingExpiryMs) &&
    existingExpiryMs - Date.now() > 120_000
  ) {
    return params.handoff;
  }

  const fetchFn = params.fetchFn ?? fetch;
  const response = await fetchFn(`${apiBase}/api/onboarding/storage-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mintUrl: params.handoff.mintUrl,
      tokens: params.handoff.tokens,
    }),
  });
  if (!response.ok) {
    const detail = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(detail?.error || `Failed to prepare cloud storage handoff (${response.status}).`);
  }
  const created = (await response.json()) as { handoffId: string; reclaimSecret: string; expiresAt: string };
  const updated: PendingStorageHandoff = {
    ...params.handoff,
    handoffId: created.handoffId,
    reclaimSecret: created.reclaimSecret,
    apiBase,
    expiresAt: created.expiresAt,
    handoffToken: encodeStarterHandoffToken(created.handoffId, apiBase),
  };
  writeJson(PENDING_STORAGE_HANDOFF_KEY, updated, params.storage);
  return updated;
}

/**
 * Onboarding pre-connect preparation:
 * - Redeems `inviteCode` in 1 RT via Mint v2 (persisting `briand:pending-storage-handoff` and/or
 *   `briand:pending-ai-redeem` BEFORE wiping `inv`).
 * - If the invite contains typed DWN storage tokens (`briand-early-access` or `dwn-storage-1gb-1yr`),
 *   posts `{ mintUrl, tokens }` to `POST /api/onboarding/storage-handoff` and returns the `?st=` handoff.
 * - If the invite is AI-only (`briand-ai-13w`), bypasses the Wallet storage handoff completely and
 *   returns `null` (leaving `briand:pending-ai-redeem` ready for post-connect redemption).
 */
export async function prepareOnboardingStorageHandoff(params: {
  inviteCode?: string | null;
  inviteInfo?: InviteInfo | null;
  apiBase: string;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<PendingStorageHandoff | null> {
  const apiBase = normalizeBaseUrl(params.apiBase);
  if (!apiBase) return null;

  return withBrowserLock('enbox-mint:onboarding', async () => {
    const storage = resolveStorage(params.storage);
    if (hasForeignPendingStorageHandoff(undefined, storage) || hasForeignPendingAiRedeem(undefined, storage)) {
      return null;
    }

    let handoff = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
    const code = params.inviteCode?.trim() || '';

    if (!handoff && !code) return null;

    if (!handoff && code) {
      const redeemed = await redeemTypedInvite({
        inviteCode: code,
        inviteInfo: params.inviteInfo ?? undefined,
        mintUrl: params.mintUrl || DEFAULT_MINT_URL,
        fetchFn: params.fetchFn,
        storage,
        onTokensUnblinded: result => {
          const saved = persistRedeemedOutputs(result, storage);
          handoff = saved.storageHandoff;
        },
      });
      if (!handoff && redeemed.dwnTokens.length === 0) {
        return null;
      }
    }

    if (!handoff || handoff.tokens.length === 0) return null;
    return uploadStorageHandoffTokens({
      handoff,
      apiBase,
      storage,
      fetchFn: params.fetchFn,
    });
  });
}

/**
 * Ensures an existing `briand:pending-storage-handoff` (for onboarding or Settings) has a fresh
 * relay `handoffToken` for opening Enbox Wallet (`?st=<handoffToken>`).
 */
export async function ensureFreshStorageHandoffLink(params: {
  ownerDid?: string;
  apiBase: string;
  walletUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{ handoff: PendingStorageHandoff; walletClaimUrl: string } | null> {
  return withBrowserLock('enbox-mint:onboarding', async () => {
    const storage = resolveStorage(params.storage);
    const handoff = getPendingStorageHandoff(params.ownerDid, storage);
    if (!handoff || handoff.openerClaimed) return null;
    const uploaded = await uploadStorageHandoffTokens({
      handoff,
      apiBase: params.apiBase,
      storage,
      fetchFn: params.fetchFn,
    });
    if (!uploaded.handoffToken) return null;
    return {
      handoff: uploaded,
      walletClaimUrl: buildWalletStorageClaimUrl(uploaded.handoffToken, params.walletUrl),
    };
  });
}

export interface ReconcileStorageHandoffResult {
  found: boolean;
  claimed: boolean;
  pending: boolean;
  ownerMismatch?: boolean;
}

/**
 * Checks whether a pending storage handoff has been claimed by Enbox Wallet (`GET .../storage-handoff/:id`).
 * Clears `briand:pending-storage-handoff` once Wallet confirms `claimed: true` (or `openerClaimed`).
 * If still unclaimed, binds it to `ownerDid` so the user can finish claiming in Enbox Wallet without losing tokens.
 */
export async function reconcileOnboardingStorageHandoff(params: {
  ownerDid: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<ReconcileStorageHandoffResult> {
  return withBrowserLock('enbox-mint:onboarding', async () => {
    const storage = resolveStorage(params.storage);
    const fetchFn = params.fetchFn ?? fetch;
    const record = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
    if (!record) return { found: false, claimed: false, pending: false };
    if (record.boundOwnerDid && record.boundOwnerDid !== params.ownerDid) {
      return { found: false, claimed: false, pending: false, ownerMismatch: true };
    }
    if (record.openerClaimed) {
      storage.removeItem(PENDING_STORAGE_HANDOFF_KEY);
      return { found: true, claimed: true, pending: false };
    }

    if (record.handoffId && record.apiBase) {
      try {
        const res = await fetchFn(
          `${normalizeBaseUrl(record.apiBase)}/api/onboarding/storage-handoff/${encodeURIComponent(record.handoffId)}`,
        );
        if (res.ok) {
          const data = (await res.json()) as { available?: boolean; claimed?: boolean };
          if (data?.claimed === true) {
            storage.removeItem(PENDING_STORAGE_HANDOFF_KEY);
            return { found: true, claimed: true, pending: false };
          }
        }
      } catch {
        /* Keep pending record bound to ownerDid until confirmed */
      }
    }

    if (!record.boundOwnerDid) {
      writeJson(
        PENDING_STORAGE_HANDOFF_KEY,
        { ...record, boundOwnerDid: params.ownerDid } satisfies PendingStorageHandoff,
        storage,
      );
    }
    return { found: true, claimed: false, pending: true };
  });
}

export type RedeemAiTokenOnGatewayFn = (
  blindTokens: readonly BlindToken[],
  intentId: string,
) => Promise<AccountEntitlementRedeemResponse>;

/**
 * Retries any saved `briand:pending-ai-redeem` token (`{ intentId, token }`) directly against
 * `POST /api/entitlements/redeem` with the same `intentId` (idempotent on `VmAllocatorDO`),
 * clearing `briand:pending-ai-redeem` ONLY after the redemption succeeds.
 */
export async function retryPendingAiRedeem(params: {
  ownerDid: string;
  redeemOnGateway: RedeemAiTokenOnGatewayFn;
  storage?: StorageLike;
}): Promise<AccountEntitlementRedeemResponse | null> {
  if (!params.ownerDid) return null;
  return withBrowserLock('enbox-mint:ai-redeem', async () => {
    const storage = resolveStorage(params.storage);
    const pending = readJson(PENDING_AI_REDEEM_KEY, storage, isPendingAiRedeem);
    if (!pending) return null;
    if (pending.boundOwnerDid && pending.boundOwnerDid !== params.ownerDid) {
      return null;
    }
    if (!pending.boundOwnerDid) {
      writeJson(
        PENDING_AI_REDEEM_KEY,
        { ...pending, boundOwnerDid: params.ownerDid } satisfies PendingAiRedeem,
        storage,
      );
    }
    const response = await params.redeemOnGateway([pending.token], pending.intentId);
    storage.removeItem(PENDING_AI_REDEEM_KEY);
    return response;
  });
}

export interface RedeemInviteForAccountResult {
  appliedAi: boolean;
  pendingExisting?: boolean;
  redeemed?: AccountEntitlementRedeemResponse['redeemed'];
  overview?: AccountEntitlementRedeemResponse['overview'];
  storageHandoff?: PendingStorageHandoff | null;
  walletClaimUrl?: string;
  template?: string;
  label?: string;
}

/**
 * Connected-account invite redemption (Settings → Plan & Usage):
 * - `briand-ai-13w`: 1-RT Mint redeem -> direct `POST /api/entitlements/redeem` (bypasses Wallet completely!).
 * - `briand-early-access`: 1-RT Mint redeem -> direct `POST /api/entitlements/redeem` AND prepares
 *   `POST /api/onboarding/storage-handoff` link so existing wallets can claim their 1 GB storage.
 * - `dwn-storage-1gb-1yr`: 1-RT Mint redeem -> prepares `POST /api/onboarding/storage-handoff` link
 *   (no AI redeem call).
 */
export async function redeemInviteForAccount(params: {
  ownerDid: string;
  inviteCode: string;
  inviteInfo?: InviteInfo | null;
  apiBase: string;
  mintUrl?: string;
  walletUrl?: string;
  fetchFn?: typeof fetch;
  storage?: StorageLike;
  redeemOnGateway: RedeemAiTokenOnGatewayFn;
}): Promise<RedeemInviteForAccountResult> {
  if (!params.ownerDid) {
    throw new Error('Connect your Enbox Wallet before applying an invite.');
  }
  const code = params.inviteCode.trim();
  if (!code) {
    throw new Error('Enter an invite code first.');
  }

  return withBrowserLock('enbox-mint:ai-redeem', async () => {
    const storage = resolveStorage(params.storage);
    const existingPending = getPendingAiRedeem(params.ownerDid, storage);
    if (existingPending) {
      return { appliedAi: false, pendingExisting: true };
    }
    if (hasForeignPendingAiRedeem(params.ownerDid, storage)) {
      throw new Error(
        'Another wallet’s plan activation is still pending in this browser. Sign back into that wallet to finish it first.',
      );
    }

    let savedAi: PendingAiRedeem | null = null;
    let savedStorage: PendingStorageHandoff | null = null;

    const minted = await redeemTypedInvite({
      inviteCode: code,
      inviteInfo: params.inviteInfo ?? undefined,
      mintUrl: params.mintUrl || DEFAULT_MINT_URL,
      fetchFn: params.fetchFn,
      storage,
      onTokensUnblinded: result => {
        const saved = persistRedeemedOutputs(result, storage, params.ownerDid);
        savedAi = saved.aiRedeem;
        savedStorage = saved.storageHandoff;
      },
    });

    let storageHandoff: PendingStorageHandoff | null = savedStorage;
    let walletClaimUrl: string | undefined;
    if (storageHandoff && params.apiBase) {
      try {
        storageHandoff = await uploadStorageHandoffTokens({
          handoff: storageHandoff,
          apiBase: params.apiBase,
          storage,
          fetchFn: params.fetchFn,
        });
        if (storageHandoff.handoffToken) {
          walletClaimUrl = buildWalletStorageClaimUrl(storageHandoff.handoffToken, params.walletUrl);
        }
      } catch {
        /* Unblinded DWN tokens remain safely persisted in briand:pending-storage-handoff for retry. */
      }
    }

    if (savedAi) {
      const pendingAi: PendingAiRedeem = savedAi;
      const response = await params.redeemOnGateway([pendingAi.token], pendingAi.intentId);
      storage.removeItem(PENDING_AI_REDEEM_KEY);
      return {
        appliedAi: true,
        redeemed: response.redeemed,
        overview: response.overview,
        storageHandoff,
        walletClaimUrl,
        template: minted.template,
        label: minted.label,
      };
    }

    return {
      appliedAi: false,
      storageHandoff,
      walletClaimUrl,
      template: minted.template,
      label: minted.label,
    };
  });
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
  const defaults = [DEFAULT_WALLET_URL, 'https://wallet.enbox.id'];
  for (const allowed of [...defaults, ...extraAllowed]) {
    if (!allowed) continue;
    try {
      if (new URL(allowed).origin === normalized) return true;
    } catch {
      /* Ignore malformed optional override */
    }
  }
  if (!isProductionEnv() && parsed.protocol === 'http:') {
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  }
  return false;
}

export interface StarterStorageMessageListenerOptions {
  getInviteCode: () => string | null;
  getInviteInfo?: () => InviteInfo | null;
  onStorageClaimed?: () => void;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
}

/**
 * Popup `window.opener.postMessage` bridge matching `enboxorg/web-wallet` PR 2 (`starter-storage-handoff.ts`):
 * - `enbox:check-starter-storage` -> `enbox:starter-storage-available` (`{ mintUrl, grants }` — strictly `dwn-*`)
 * - `enbox:claim-starter-storage` -> `enbox:starter-storage-tokens` (`{ mintUrl, tokens }` — strictly `dwn-*`)
 */
export function createStarterStorageMessageListener(options: StarterStorageMessageListenerOptions): () => void {
  if (typeof window === 'undefined') return () => {};

  const handler = (event: MessageEvent) => {
    if (!isAllowedWalletOrigin(event.origin, options.allowedOrigins)) return;
    if (!event.source || typeof (event.source as Window).postMessage !== 'function') return;
    const data = event.data as Record<string, unknown> | null;
    const requestId = data && typeof data === 'object' && typeof data.requestId === 'string' ? data.requestId : '';
    if (!data || !requestId) return;
    const target = event.source as Window;
    const targetOrigin = event.origin;
    const mintUrl = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);

    if (data.type === 'enbox:check-starter-storage') {
      void (async () => {
        try {
          const storage = resolveStorage(options.storage);
          if (hasForeignPendingStorageHandoff(undefined, storage)) return;
          const pending = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
          if (pending && !pending.openerClaimed) {
            const grants = grantsFromDwnTokens(pending.tokens);
            if (grants.length > 0) {
              target.postMessage(
                {
                  type: 'enbox:starter-storage-available',
                  requestId,
                  mintUrl: pending.mintUrl,
                  grants,
                },
                targetOrigin,
              );
            }
            return;
          }
          let info = options.getInviteInfo?.() ?? null;
          if (!info) {
            const code = options.getInviteCode()?.trim();
            if (code) {
              info = await inspectInvite(code, { mintUrl, fetchFn: options.fetchFn });
            }
          }
          if (!info || !info.valid || info.remainingUses <= 0) return;
          const dwnGrants = info.grants.filter(g => isDwnAudience(g.aud) && g.count > 0);
          if (dwnGrants.length === 0) return;
          target.postMessage(
            {
              type: 'enbox:starter-storage-available',
              requestId,
              mintUrl,
              grants: dwnGrants,
            },
            targetOrigin,
          );
        } catch {
          /* Ignore probe failures; wallet falls back to inline invite box */
        }
      })();
      return;
    }

    if (data.type === 'enbox:claim-starter-storage') {
      void withBrowserLock('enbox-mint:onboarding', async () => {
        const storage = resolveStorage(options.storage);
        if (hasForeignPendingStorageHandoff(undefined, storage)) {
          throw new Error(
            'A previous wallet’s cloud storage handoff is waiting to be finished. Sign back into that wallet first.',
          );
        }
        let pending = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
        if (!pending) {
          const code = options.getInviteCode()?.trim();
          if (!code) {
            throw new Error('No invite code available to provide cloud storage.');
          }
          await redeemTypedInvite({
            inviteCode: code,
            inviteInfo: options.getInviteInfo?.() ?? undefined,
            mintUrl,
            fetchFn: options.fetchFn,
            storage,
            onTokensUnblinded: result => {
              const saved = persistRedeemedOutputs(result, storage);
              pending = saved.storageHandoff;
            },
          });
        }
        if (!pending || pending.tokens.length === 0) {
          throw new Error('This invite does not include Enbox cloud storage tokens.');
        }
        const claimedRecord: PendingStorageHandoff = { ...pending, openerClaimed: true };
        writeJson(PENDING_STORAGE_HANDOFF_KEY, claimedRecord, storage);
        return claimedRecord;
      })
        .then(claimed => {
          options.onStorageClaimed?.();
          target.postMessage(
            {
              type: 'enbox:starter-storage-tokens',
              requestId,
              mintUrl: claimed.mintUrl,
              tokens: claimed.tokens,
            },
            targetOrigin,
          );
        })
        .catch(err => {
          target.postMessage(
            {
              type: 'enbox:starter-storage-error',
              requestId,
              error: err instanceof Error ? err.message : 'Failed to prepare cloud storage tokens.',
            },
            targetOrigin,
          );
        });
    }
  };

  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}
