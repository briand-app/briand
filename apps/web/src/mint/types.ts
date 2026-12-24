import type { AccountEntitlementOverview } from '@briand/shared/account-overview';
import type { RedeemEntitlementsResponse } from '../api';

const rawMintEnv =
  typeof import.meta !== 'undefined' &&
  (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_MINT_URL;

export const DEFAULT_MINT_URL = (rawMintEnv || 'https://mint.enbox.id').trim().replace(/\/+$/, '');
export const MAX_EXCHANGE_INPUTS = 32;
export const RAW_TOKEN_BYTES = 32;
export const RSA_MODULUS_BYTES = 256;
export const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;
export const STARTER_STORAGE_BLOCKS_MAX = 10;

export const MINT_CHANGE_PREFIX = 'briand:mint-change:v1:';
export const PENDING_BRIAND_PREFIX = 'briand:pending-briand-tokens:v1:';
export const PENDING_INVITE_CODE_KEY = 'briand:pending-invite-code:v1';
export const ONBOARDING_MINT_TOKENS_KEY = 'briand:onboarding-mint-tokens:v1';
export const ONBOARDING_STORAGE_SPLIT_KEY = 'briand:onboarding-storage-split:v1';
export const ONBOARDING_HANDOFF_KEY = 'briand:onboarding-handoff:v1';
export const DEFAULT_PUBLIC_API_ORIGIN = 'https://api.briand.app';
export const CONFIG_CACHE_TTL_MS = 300_000;

export type BriandUnit = 'vm-seat-30d' | 'llm-usd1' | 'llm-usd5';
export type BriandAllocationMode = 'starter' | 'llm_only' | 'extend_vm';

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

export interface MintDenomination {
  unit: string;
  credits: number;
}

export interface TariffEntry {
  aud: string;
  unit: string;
  credits: number;
  description?: string;
}

export interface MintConfigDocument {
  version: 1;
  issuer: string;
  suite: string;
  creditValueUsdCents: number;
  mintDenominations: MintDenomination[];
  tariffs: TariffEntry[];
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt?: string;
}

export interface InvitePreview {
  valid: boolean;
  credits: number;
  remainingUses: number;
  expiresAt: string | null;
}

export interface BriandAllocationTarget {
  aud: 'briand';
  unit: BriandUnit;
  count: number;
  creditsPerUnit: number;
}

export interface BriandAllocationPlan {
  mode: BriandAllocationMode;
  targets: BriandAllocationTarget[];
  vmDaysAdded: number;
  llmUsdAdded: number;
  creditsUsed: number;
  changeCredits: number;
}

export interface RedeemInviteResult {
  applied: boolean;
  /** True when a prior unfinished Briand token batch was already waiting and was preserved without starting a new exchange. */
  pendingExisting?: boolean;
  pendingCount?: number;
  claimedCredits: number;
  vmDaysAdded: number;
  llmUsdAdded: number;
  changeCredits: number;
  redeemed?: RedeemEntitlementsResponse['redeemed'];
  status?: AccountEntitlementOverview;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OnboardingStorageSplit {
  mintUrl: string;
  blindNodes: number;
  tokens: BlindToken[];
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  openerClaimed?: boolean;
  boundOwnerDid?: string;
}

export interface OnboardingStorageHandoff {
  handoffId: string;
  reclaimSecret: string;
  apiBase: string;
  expiresAt: string;
  token: string;
  boundOwnerDid?: string;
}

export interface StarterPackPlan {
  storageBlocksPerNode: number;
  storageCredits: number;
  storageMbPerNode: number;
  blindNodes: number;
  briand: BriandAllocationPlan;
}

export interface StarterStorageMessageListenerOptions {
  getInviteCode: () => string | null;
  getInviteCredits: () => number | null;
  onInviteClaimed?: (result: { remainingCredits: number; blocksPerEndpoint: number; storageMbPerNode: number }) => void;
  mintUrl?: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
}

export interface ReclaimOnboardingSplitResult {
  found: boolean;
  reclaimed: boolean;
  claimed: boolean;
  unresolved: boolean;
  ownerMismatch?: boolean;
  restoredCredits: number;
}
