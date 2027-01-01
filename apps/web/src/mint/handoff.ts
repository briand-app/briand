import type { AccountEntitlementRedeemResponse } from '@briand/shared/account-overview';
import { sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import { withBrowserLock } from '../browser-lock';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import {
  MintProtocolError,
  grantsFromPreparedStates,
  inspectInviteForRedemption,
  normalizeBaseUrl,
  readPreparedBlindBatch,
  redeemTypedInvite,
  resolveStorage,
  type RedeemTypedInviteResult,
} from './protocol';
import {
  BRIAND_PLAN_UNIT_13W,
  DEFAULT_MINT_URL,
  DEFAULT_PUBLIC_API_ORIGIN,
  INVITE_STATE_LOCK_NAME,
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

const SAME_OWNER_PENDING_STORAGE_ERROR =
  'Finish claiming your pending 1 GB cloud storage in Enbox Wallet before redeeming another storage invite.';
const FOREIGN_OWNER_PENDING_STORAGE_ERROR =
  'Another wallet’s cloud storage handoff is still pending in this browser. Sign back into that wallet to finish claiming it in Enbox Wallet before redeeming another storage invite.';
const SAME_OWNER_PENDING_AI_ERROR =
  'Finish activating your pending Private AI plan in this browser before redeeming another AI invite.';
const FOREIGN_OWNER_PENDING_AI_ERROR =
  'Another wallet’s plan activation is still pending in this browser. Sign back into that wallet to finish it first.';

const inviteStateListeners = new Set<() => void>();

function notifyInviteStateChanged(): void {
  for (const listener of inviteStateListeners) {
    try {
      listener();
    } catch {
      /* Ignore listener errors */
    }
  }
}

export function subscribeInviteStateChanges(listener: () => void): () => void {
  inviteStateListeners.add(listener);
  return () => {
    inviteStateListeners.delete(listener);
  };
}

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
  if (key === PENDING_STORAGE_HANDOFF_KEY || key === PENDING_AI_REDEEM_KEY) {
    notifyInviteStateChanged();
  }
}

function removeKey(key: string, storage: StorageLike): void {
  storage.removeItem(key);
  if (key === PENDING_STORAGE_HANDOFF_KEY || key === PENDING_AI_REDEEM_KEY) {
    notifyInviteStateChanged();
  }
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

export function samePendingStorageHandoff(
  a: PendingStorageHandoff | null | undefined,
  b: PendingStorageHandoff | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.mintUrl === b.mintUrl &&
    a.createdAt === b.createdAt &&
    storageTokensFingerprint(a.tokens) === storageTokensFingerprint(b.tokens)
  );
}

/**
 * Clears `briand:pending-storage-handoff` under the unified invite-state lock ONLY if storage still
 * holds the exact expected handoff tokens and belongs to `ownerDid` (or is unbound).
 * Mirrors `clearPendingAiRedeem` so a stale tab cannot wipe a replacement storage handoff or another
 * wallet's pending tokens.
 */
export async function clearPendingStorageHandoffForOwner(
  ownerDid: string,
  expected: PendingStorageHandoff,
  storage?: StorageLike,
): Promise<boolean> {
  if (!ownerDid || !expected?.tokens?.length) return false;
  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
    const resolved = resolveStorage(storage);
    const current = readJson(PENDING_STORAGE_HANDOFF_KEY, resolved, isPendingStorageHandoff);
    if (!current) return false;
    if (current.boundOwnerDid && current.boundOwnerDid !== ownerDid) return false;
    if (!samePendingStorageHandoff(current, expected)) return false;
    removeKey(PENDING_STORAGE_HANDOFF_KEY, resolved);
    return true;
  });
}

/** Clears `briand:pending-ai-redeem` only if storage still holds the exact expected `intentId` & token under lock. */
export async function clearPendingAiRedeem(
  ownerDid: string,
  expected: PendingAiRedeem,
  storage?: StorageLike,
): Promise<boolean> {
  if (!ownerDid || !expected?.intentId) return false;
  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
    const resolved = resolveStorage(storage);
    const current = readJson(PENDING_AI_REDEEM_KEY, resolved, isPendingAiRedeem);
    if (!current) return false;
    if (current.boundOwnerDid && current.boundOwnerDid !== ownerDid) return false;
    if (!samePendingAiRedeem(current, expected)) return false;
    removeKey(PENDING_AI_REDEEM_KEY, resolved);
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

function storageTokensFingerprint(tokens: readonly BlindToken[]): string {
  return tokens.map(token => `${token.kid}:${token.msg}`).join('|');
}

function grantsIncludeDwnStorage(grants: readonly MintGrantSpec[]): boolean {
  return grants.some(grant => isDwnAudience(grant.aud) && grant.count > 0);
}

function grantsIncludeAiPlan(grants: readonly MintGrantSpec[]): boolean {
  return grants.some(
    grant =>
      ((grant.aud === 'briand' && grant.unit === BRIAND_PLAN_UNIT_13W) ||
        grant.aud === 'briand' ||
        grant.aud.startsWith('briand:')) &&
      grant.count > 0,
  );
}

async function resolveInviteGrantProfile(params: {
  code: string;
  inviteInfo?: InviteInfo | null;
  mintUrl: string;
  storage: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{ info: InviteInfo; grants: MintGrantSpec[]; hasDwnStorage: boolean; hasAiPlan: boolean }> {
  const info =
    params.inviteInfo ??
    (await inspectInviteForRedemption(params.code, {
      mintUrl: params.mintUrl,
      fetchFn: params.fetchFn,
      storage: params.storage,
    }));
  if (info.grants.length > 0) {
    return {
      info,
      grants: info.grants,
      hasDwnStorage: grantsIncludeDwnStorage(info.grants),
      hasAiPlan: grantsIncludeAiPlan(info.grants),
    };
  }
  const savedBatch = readPreparedBlindBatch(params.storage);
  if (savedBatch && savedBatch.mintUrl === params.mintUrl) {
    const codeHash = await sha256Hex(params.code.trim());
    if (savedBatch.inviteCodeHash === codeHash) {
      const grants = grantsFromPreparedStates(savedBatch.states);
      return {
        info,
        grants,
        hasDwnStorage: grantsIncludeDwnStorage(grants),
        hasAiPlan: grantsIncludeAiPlan(grants),
      };
    }
  }
  return { info, grants: [], hasDwnStorage: false, hasAiPlan: false };
}

/**
 * Single-source-of-truth pre-consumption guard invoked under `enbox-mint:invite-state` by ALL Mint
 * invite consumption entry points (`prepareOnboardingStorageHandoff`, `redeemInviteForAccount`,
 * and popup `enbox:claim-starter-storage`).
 *
 * - Fails closed (`400 EmptyInviteGrants`) when `grants` contains no valid positive-count grants.
 * - Refuses BEFORE hitting Mint whenever `grants` includes a Briand AI plan (`briand:*`) and ANY
 *   `PENDING_AI_REDEEM_KEY` record exists (bound OR unbound), with distinct messages for foreign
 *   wallets vs same-browser pending AI activation.
 * - Reconciles `PENDING_STORAGE_HANDOFF_KEY` whenever `grants` includes DWN storage (`dwn-*`),
 *   and refuses BEFORE hitting Mint if ANY storage handoff remains (bound OR unbound), with
 *   distinct messages for foreign wallets vs same-browser pending storage.
 * - Still permits AI-only invites (`briand-ai-13w`) when only storage is pending, and storage-only
 *   invites (`dwn-storage-1gb-1yr`) when only AI is pending.
 */
export async function assertCanConsumeInviteGrantsLocked(params: {
  grants: readonly MintGrantSpec[];
  ownerDid?: string;
  storage: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<void> {
  if (!params.grants.some(grant => Number.isInteger(grant.count) && grant.count > 0)) {
    throw new MintProtocolError('This invite does not contain any valid grants.', 400, 'EmptyInviteGrants');
  }

  if (grantsIncludeAiPlan(params.grants)) {
    const existingAi = readJson(PENDING_AI_REDEEM_KEY, params.storage, isPendingAiRedeem);
    if (existingAi) {
      if (existingAi.boundOwnerDid && existingAi.boundOwnerDid !== params.ownerDid) {
        throw new Error(FOREIGN_OWNER_PENDING_AI_ERROR);
      }
      throw new Error(SAME_OWNER_PENDING_AI_ERROR);
    }
  }

  if (grantsIncludeDwnStorage(params.grants)) {
    const existingStorage = readJson(PENDING_STORAGE_HANDOFF_KEY, params.storage, isPendingStorageHandoff);
    if (existingStorage) {
      const reconciled = await reconcilePendingStorageHandoffLocked({
        ownerDid: params.ownerDid,
        storage: params.storage,
        fetchFn: params.fetchFn,
        bindToOwner: false,
      });
      const remainingStorage = readJson(PENDING_STORAGE_HANDOFF_KEY, params.storage, isPendingStorageHandoff);
      if (remainingStorage) {
        if (
          reconciled.ownerMismatch ||
          (remainingStorage.boundOwnerDid && remainingStorage.boundOwnerDid !== params.ownerDid)
        ) {
          throw new Error(FOREIGN_OWNER_PENDING_STORAGE_ERROR);
        }
        throw new Error(SAME_OWNER_PENDING_STORAGE_ERROR);
      }
    }
  }
}

/**
 * Unlocked helper used inside `withBrowserLock(INVITE_STATE_LOCK_NAME, ...)` so callers never
 * deadlock by re-entering the same Web Lock.
 * ONLY removes `PENDING_STORAGE_HANDOFF_KEY` when `openerClaimed === true` or the relay explicitly
 * confirms `claimed === true` (strictly after durable Wallet vault import).
 */
async function reconcilePendingStorageHandoffLocked(params: {
  ownerDid?: string;
  storage: StorageLike;
  fetchFn?: typeof fetch;
  bindToOwner: boolean;
}): Promise<ReconcileStorageHandoffResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const record = readJson(PENDING_STORAGE_HANDOFF_KEY, params.storage, isPendingStorageHandoff);
  if (!record) return { found: false, claimed: false, pending: false };

  const isForeign = Boolean(record.boundOwnerDid && (!params.ownerDid || record.boundOwnerDid !== params.ownerDid));

  if (record.openerClaimed === true) {
    removeKey(PENDING_STORAGE_HANDOFF_KEY, params.storage);
    return { found: !isForeign, claimed: true, pending: false };
  }

  if (record.handoffId && record.apiBase) {
    try {
      const res = await fetchFn(
        `${normalizeBaseUrl(record.apiBase)}/api/onboarding/storage-handoff/${encodeURIComponent(record.handoffId)}`,
      );
      if (res.ok) {
        const data = (await res.json()) as { available?: boolean; claimed?: boolean };
        if (data?.claimed === true) {
          removeKey(PENDING_STORAGE_HANDOFF_KEY, params.storage);
          return { found: !isForeign, claimed: true, pending: false };
        }
      }
    } catch {
      /* Keep pending record intact until relay confirms claimed: true */
    }
  }

  if (isForeign) {
    return { found: false, claimed: false, pending: false, ownerMismatch: true };
  }

  if (params.bindToOwner && params.ownerDid && !record.boundOwnerDid) {
    writeJson(
      PENDING_STORAGE_HANDOFF_KEY,
      { ...record, boundOwnerDid: params.ownerDid } satisfies PendingStorageHandoff,
      params.storage,
    );
  }
  return { found: true, claimed: false, pending: true };
}

/**
 * Onboarding pre-connect preparation:
 * - Redeems `inviteCode` in 1 RT via Mint v2 (persisting `briand:pending-storage-handoff` and/or
 *   `briand:pending-ai-redeem` BEFORE wiping `inv`).
 * - Before consuming any storage-bearing invite, reconciles any existing pending storage handoff
 *   under the unified `enbox-mint:invite-state` lock and refuses if a storage claim is still pending.
 * - If the invite contains typed DWN storage tokens (`briand-early-access` or `dwn-storage-1gb-1yr`),
 *   posts `{ mintUrl, tokens }` to `POST /api/onboarding/storage-handoff` and returns the `?st=` handoff.
 * - If the invite is AI-only (`briand-ai-13w`), bypasses the Wallet storage handoff completely and
 *   returns `null` (leaving `briand:pending-ai-redeem` ready for post-connect redemption, even if a
 *   storage handoff is pending).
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
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);

  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
    const storage = resolveStorage(params.storage);
    const code = params.inviteCode?.trim() || '';

    if (!code) {
      await reconcilePendingStorageHandoffLocked({
        storage,
        fetchFn: params.fetchFn,
        bindToOwner: false,
      });
      const existingHandoff = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
      if (!existingHandoff || existingHandoff.boundOwnerDid || existingHandoff.tokens.length === 0) {
        return null;
      }
      return uploadStorageHandoffTokens({
        handoff: existingHandoff,
        apiBase,
        storage,
        fetchFn: params.fetchFn,
      });
    }

    const { info, grants } = await resolveInviteGrantProfile({
      code,
      inviteInfo: params.inviteInfo,
      mintUrl,
      storage,
      fetchFn: params.fetchFn,
    });

    if (!info.resumable && (!info.valid || info.remainingUses <= 0)) {
      throw new MintProtocolError('That invite code is invalid, already used, or expired.', 409, 'InviteExhausted');
    }

    await assertCanConsumeInviteGrantsLocked({
      grants,
      ownerDid: undefined,
      storage,
      fetchFn: params.fetchFn,
    });

    let createdStorageHandoff: PendingStorageHandoff | null = null;
    const redeemed = await redeemTypedInvite({
      inviteCode: code,
      inviteInfo: info,
      mintUrl,
      fetchFn: params.fetchFn,
      storage,
      onTokensUnblinded: result => {
        const saved = persistRedeemedOutputs(result, storage);
        createdStorageHandoff = saved.storageHandoff;
      },
    });
    if (!createdStorageHandoff || redeemed.dwnTokens.length === 0) {
      await reconcilePendingStorageHandoffLocked({
        storage,
        fetchFn: params.fetchFn,
        bindToOwner: false,
      });
      const existingHandoff = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
      if (!existingHandoff || existingHandoff.boundOwnerDid || existingHandoff.tokens.length === 0) {
        return null;
      }
      return uploadStorageHandoffTokens({
        handoff: existingHandoff,
        apiBase,
        storage,
        fetchFn: params.fetchFn,
      });
    }

    return uploadStorageHandoffTokens({
      handoff: createdStorageHandoff,
      apiBase,
      storage,
      fetchFn: params.fetchFn,
    });
  });
}

/**
 * Ensures an existing `briand:pending-storage-handoff` (for onboarding or Settings) has a fresh
 * relay `handoffToken` for opening Enbox Wallet (`?st=<handoffToken>`).
 * Reconciles first so a handoff already claimed on another device is cleared instead of re-uploaded.
 */
export async function ensureFreshStorageHandoffLink(params: {
  ownerDid?: string;
  apiBase: string;
  walletUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<{ handoff: PendingStorageHandoff; walletClaimUrl: string } | null> {
  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
    const storage = resolveStorage(params.storage);
    await reconcilePendingStorageHandoffLocked({
      ownerDid: params.ownerDid,
      storage,
      fetchFn: params.fetchFn,
      bindToOwner: false,
    });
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
 * Checks whether a pending storage handoff has been durably imported by Enbox Wallet
 * (`GET .../storage-handoff/:id`).
 * Clears `briand:pending-storage-handoff` ONLY once Wallet confirms `claimed: true`
 * (or legacy `openerClaimed === true`). Never clears on `claimed: false` or network errors.
 * If still unclaimed, binds it to `ownerDid` so the user can finish claiming in Enbox Wallet without losing tokens.
 */
export async function reconcileOnboardingStorageHandoff(params: {
  ownerDid: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<ReconcileStorageHandoffResult> {
  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () =>
    reconcilePendingStorageHandoffLocked({
      ownerDid: params.ownerDid,
      storage: resolveStorage(params.storage),
      fetchFn: params.fetchFn,
      bindToOwner: true,
    }),
  );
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
  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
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
    removeKey(PENDING_AI_REDEEM_KEY, storage);
    return response;
  });
}

export interface RedeemInviteForAccountResult {
  appliedAi: boolean;
  redeemed?: AccountEntitlementRedeemResponse['redeemed'];
  overview?: AccountEntitlementRedeemResponse['overview'];
  storageHandoff?: PendingStorageHandoff | null;
  walletClaimUrl?: string;
  template?: string;
  label?: string;
}

/**
 * Connected-account invite redemption (Settings → Plan & Usage):
 * - `briand-ai-13w`: 1-RT Mint redeem -> direct `POST /api/entitlements/redeem` (bypasses Wallet completely,
 *   and stays permitted even while a storage handoff is pending!).
 * - `briand-early-access`: reconciles & protects the single storage slot first, then 1-RT Mint redeem ->
 *   direct `POST /api/entitlements/redeem` AND prepares `POST /api/onboarding/storage-handoff` link.
 * - `dwn-storage-1gb-1yr`: reconciles & protects the single storage slot first, then 1-RT Mint redeem ->
 *   prepares `POST /api/onboarding/storage-handoff` link (no AI redeem call).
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
  const mintUrl = normalizeBaseUrl(params.mintUrl || DEFAULT_MINT_URL);

  return withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
    const storage = resolveStorage(params.storage);

    const { info, grants } = await resolveInviteGrantProfile({
      code,
      inviteInfo: params.inviteInfo,
      mintUrl,
      storage,
      fetchFn: params.fetchFn,
    });

    if (!info.resumable && (!info.valid || info.remainingUses <= 0)) {
      throw new MintProtocolError('That invite code is invalid, already used, or expired.', 409, 'InviteExhausted');
    }

    await assertCanConsumeInviteGrantsLocked({
      grants,
      ownerDid: params.ownerDid,
      storage,
      fetchFn: params.fetchFn,
    });

    let savedAi: PendingAiRedeem | null = null;
    let savedStorage: PendingStorageHandoff | null = null;

    const minted = await redeemTypedInvite({
      inviteCode: code,
      inviteInfo: info,
      mintUrl,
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
      removeKey(PENDING_AI_REDEEM_KEY, storage);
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
 * Popup `window.opener.postMessage` bridge matching `enboxorg/web-wallet` PR #272 (`starter-storage-handoff.ts`):
 * - `enbox:check-starter-storage` -> `enbox:starter-storage-available` (`{ mintUrl, grants }` — strictly `dwn-*`)
 * - `enbox:claim-starter-storage` -> `enbox:starter-storage-tokens` (`{ mintUrl, tokens }` — strictly `dwn-*`,
 *   keeping `PENDING_STORAGE_HANDOFF_KEY` intact until Wallet durably imports them!)
 * - `enbox:starter-storage-confirmed` (`{ requestId }`) -> removes `PENDING_STORAGE_HANDOFF_KEY` under
 *   `enbox-mint:invite-state` lock and invokes `options.onStorageClaimed?.()`.
 */
export function createStarterStorageMessageListener(options: StarterStorageMessageListenerOptions): () => void {
  if (typeof window === 'undefined') return () => {};
  const pendingIssuedRequests = new Map<string, { origin: string; fingerprint: string }>();

  const handler = (event: MessageEvent) => {
    if (!isAllowedWalletOrigin(event.origin, options.allowedOrigins)) return;
    const data = event.data as Record<string, unknown> | null;
    const requestId = data && typeof data === 'object' && typeof data.requestId === 'string' ? data.requestId : '';
    if (!data || !requestId) return;
    const targetOrigin = event.origin;
    const mintUrl = normalizeBaseUrl(options.mintUrl || DEFAULT_MINT_URL);

    if (data.type === 'enbox:starter-storage-confirmed') {
      const issued = pendingIssuedRequests.get(requestId);
      if (!issued || issued.origin !== targetOrigin) return;
      pendingIssuedRequests.delete(requestId);
      void withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
        const storage = resolveStorage(options.storage);
        const current = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
        if (!current) return false;
        if (storageTokensFingerprint(current.tokens) !== issued.fingerprint) return false;
        removeKey(PENDING_STORAGE_HANDOFF_KEY, storage);
        return true;
      }).then(cleared => {
        if (cleared) options.onStorageClaimed?.();
      });
      return;
    }

    if (!event.source || typeof (event.source as Window).postMessage !== 'function') return;
    const target = event.source as Window;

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
          const code = options.getInviteCode()?.trim();
          if (!code) return;
          let info = options.getInviteInfo?.() ?? null;
          if (!info) {
            info = await inspectInviteForRedemption(code, { mintUrl, fetchFn: options.fetchFn, storage });
          }
          if (!info || (!info.resumable && (!info.valid || info.remainingUses <= 0))) return;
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
      void withBrowserLock(INVITE_STATE_LOCK_NAME, async () => {
        const storage = resolveStorage(options.storage);
        const initialPending = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
        if (initialPending && (initialPending.boundOwnerDid || initialPending.openerClaimed)) {
          const reconciled = await reconcilePendingStorageHandoffLocked({
            storage,
            fetchFn: options.fetchFn,
            bindToOwner: false,
          });
          if (reconciled.ownerMismatch) {
            throw new Error(FOREIGN_OWNER_PENDING_STORAGE_ERROR);
          }
        }
        let pending = readJson(PENDING_STORAGE_HANDOFF_KEY, storage, isPendingStorageHandoff);
        if (!pending) {
          const code = options.getInviteCode()?.trim();
          if (!code) {
            throw new Error('No invite code available to provide cloud storage.');
          }
          const { info, grants } = await resolveInviteGrantProfile({
            code,
            inviteInfo: options.getInviteInfo?.() ?? undefined,
            mintUrl,
            storage,
            fetchFn: options.fetchFn,
          });
          if (!info.resumable && (!info.valid || info.remainingUses <= 0)) {
            throw new MintProtocolError(
              'That invite code is invalid, already used, or expired.',
              409,
              'InviteExhausted',
            );
          }
          if (!grantsIncludeDwnStorage(grants)) {
            throw new Error('This invite does not include Enbox cloud storage tokens.');
          }
          await assertCanConsumeInviteGrantsLocked({
            grants,
            ownerDid: undefined,
            storage,
            fetchFn: options.fetchFn,
          });
          await redeemTypedInvite({
            inviteCode: code,
            inviteInfo: info,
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
        // Keep PENDING_STORAGE_HANDOFF_KEY intact (and openerClaimed unset) until Wallet
        // posts back `enbox:starter-storage-confirmed` after its durable vault import!
        return pending;
      })
        .then(pending => {
          pendingIssuedRequests.set(requestId, {
            origin: targetOrigin,
            fingerprint: storageTokensFingerprint(pending.tokens),
          });
          target.postMessage(
            {
              type: 'enbox:starter-storage-tokens',
              requestId,
              mintUrl: pending.mintUrl,
              tokens: pending.tokens,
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
  return () => {
    pendingIssuedRequests.clear();
    window.removeEventListener('message', handler);
  };
}
