const rawMintEnv =
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MINT_URL;

export const DEFAULT_MINT_URL = (rawMintEnv || 'https://mint.enbox.id').trim().replace(/\/+$/, '');
export const DEFAULT_PUBLIC_API_ORIGIN = 'https://private-api.briand.app';

export const RAW_TOKEN_BYTES = 32;
export const RSA_MODULUS_BYTES = 256;
export const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;
export const CONFIG_CACHE_TTL_MS = 300_000;
/** Matches Mint's 5-minute `redeemIdempotency` receipt window for interrupted redemptions. */
export const PREPARED_BLIND_RECOVERY_TTL_MS = 300_000;
/**
 * Retains expired prepared blind batches for 24 hours (without ever replaying their outputs)
 * so retries after the 5-minute receipt window surface Support ID guidance instead of a generic invalid error.
 */
export const PREPARED_BLIND_EXPIRED_RETENTION_MS = 24 * 60 * 60_000;
/** Maximum number of concurrent prepared blind batches retained across invites in browser storage. */
export const MAX_PREPARED_BLIND_BATCHES = 16;
/** Unified browser lock serializing ALL invite, storage handoff, and AI redemption mutations. */
export const INVITE_STATE_LOCK_NAME = 'enbox-mint:invite-state';

/** Ephemeral storage keys (zero saved change wallets). */
export const PENDING_INVITE_CODE_KEY = 'briand:pending-invite-code:v1';
export const PREPARED_BLIND_STATE_KEY = 'briand:prepared-blind-state:v1';
export const PENDING_STORAGE_HANDOFF_KEY = 'briand:pending-storage-handoff';
export const PENDING_AI_REDEEM_KEY = 'briand:pending-ai-redeem';

export const DWN_STORAGE_UNIT_1GB = 'storage-1gb-1yr';
export const DWN_STORAGE_UNIT_50MB = 'storage-50mb-1yr';
export const BRIAND_PLAN_UNIT_13W = 'plan-13w';

export type MintTemplateId = 'briand-early-access' | 'briand-ai-13w' | 'dwn-storage-1gb-1yr';

export interface BlindToken {
  kid: string;
  msg: string;
  sig: string;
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

export interface MintUnitSpec {
  aud: string;
  unit: string;
  description?: string;
}

export interface MintGrantSpec {
  aud: string;
  unit: string;
  count: number;
}

export interface MintTemplateSpec {
  id: string;
  label: string;
  description?: string;
  grants: MintGrantSpec[];
}

export interface MintConfigDocument {
  version: 2;
  issuer: string;
  suite: string;
  units: MintUnitSpec[];
  templates: Record<string, MintTemplateSpec>;
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt?: string;
}

export interface InviteInfo {
  valid: boolean;
  template: string;
  label: string;
  grants: MintGrantSpec[];
  remainingUses: number;
  expiresAt: string | null;
  /** True when a matching local PreparedBlindBatch within Mint's 5-minute window allows resuming an interrupted attempt. */
  resumable?: boolean;
}

export type InvitePreview = InviteInfo;

/**
 * Blinded output state persisted locally BEFORE calling `POST /v1/invites/redeem`
 * so network-drop retries resend identical `outputs` and hit Mint's 5-minute
 * `redeemIdempotency` receipt instead of burning single-use invites.
 * `inv` is wiped immediately after unblinded tokens are saved.
 */
export interface PreparedBlindState {
  inviteCodeHash: string;
  kid: string;
  aud: string;
  unit: string;
  preparedMsg: string;
  blindedMsg: string;
  inv: string;
}

export interface StoredPreparedBlindBatch {
  inviteCodeHash: string;
  mintUrl: string;
  createdAtMs: number;
  /** Timestamp of the most recent `POST /v1/invites/redeem` attempt (defaults to `createdAtMs`). */
  lastAttemptAtMs?: number;
  states: PreparedBlindState[];
}

export interface StoredPreparedBlindBatchMap {
  entries: Record<string, StoredPreparedBlindBatch>;
}

export interface PendingStorageHandoff {
  mintUrl: string;
  tokens: BlindToken[];
  handoffId?: string;
  reclaimSecret?: string;
  apiBase?: string;
  expiresAt?: string;
  handoffToken?: string;
  openerClaimed?: boolean;
  boundOwnerDid?: string;
  createdAt: string;
}

export interface PendingAiRedeem {
  intentId: string;
  token: BlindToken;
  boundOwnerDid?: string;
  createdAt: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ParsedKeyId {
  aud: string;
  unit: string;
  epoch: string;
}

export function parseKeyId(kid: string): ParsedKeyId | null {
  const match = KID_REGEX.exec(kid.trim());
  if (!match) return null;
  return { aud: match[1]!, unit: match[2]!, epoch: match[3]! };
}

export function formatKeyId(aud: string, unit: string, epoch: string): string {
  return `${aud}:${unit}:${epoch}`;
}

export function isDwnAudience(aud: string): boolean {
  return aud.startsWith('dwn-');
}

export function isDwnStorageToken(token: Pick<BlindToken, 'kid'>): boolean {
  const parsed = parseKeyId(token.kid);
  return Boolean(parsed && isDwnAudience(parsed.aud));
}

export function isBriandPlanToken(token: Pick<BlindToken, 'kid'>): boolean {
  const parsed = parseKeyId(token.kid);
  return Boolean(parsed && parsed.aud === 'briand' && parsed.unit === BRIAND_PLAN_UNIT_13W);
}

export interface InviteGrantSummary {
  hasDwnStorage: boolean;
  hasAiPlan: boolean;
  dwnNodeCount: number;
  aiPlanCount: number;
  items: string[];
}

/** Summarizes typed Mint v2 grants into calm, dollar-free, credit-free user copy. */
export function summarizeInviteGrants(grants: readonly MintGrantSpec[]): InviteGrantSummary {
  const primaryDwnAuds = new Set<string>();
  const syncDwnAuds = new Set<string>();
  let aiPlanCount = 0;

  for (const grant of grants) {
    const count = Number.isInteger(grant.count) && grant.count > 0 ? grant.count : 0;
    if (count === 0) continue;
    if (isDwnAudience(grant.aud)) {
      if (grant.unit === DWN_STORAGE_UNIT_1GB) primaryDwnAuds.add(grant.aud);
      else if (grant.unit === DWN_STORAGE_UNIT_50MB) syncDwnAuds.add(grant.aud);
    } else if (grant.aud === 'briand' && grant.unit === BRIAND_PLAN_UNIT_13W) {
      aiPlanCount += count;
    }
  }

  const dwnNodeCount = Math.max(primaryDwnAuds.size, syncDwnAuds.size);
  const hasDwnStorage = primaryDwnAuds.size > 0 || syncDwnAuds.size > 0;
  const hasAiPlan = aiPlanCount > 0;
  const items: string[] = [];

  if (primaryDwnAuds.size > 0) {
    const nodeLabel =
      primaryDwnAuds.size === 2
        ? 'across East & West Enbox Nodes'
        : `across ${primaryDwnAuds.size} Enbox Node${primaryDwnAuds.size === 1 ? '' : 's'}`;
    items.push(`1 GB cloud storage for 1 year (${nodeLabel})`);
  } else if (syncDwnAuds.size > 0) {
    items.push(`50 MB sync storage for 1 year (${syncDwnAuds.size} Enbox Node${syncDwnAuds.size === 1 ? '' : 's'})`);
  }

  if (aiPlanCount > 0) {
    const weeks = aiPlanCount * 13;
    items.push(`${weeks} weeks of Private AI, Images & Videos (plus 1-year workspace access)`);
  }

  return {
    hasDwnStorage,
    hasAiPlan,
    dwnNodeCount,
    aiPlanCount,
    items,
  };
}
