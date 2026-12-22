import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isRecord } from '@briand/shared/record-schema';

export class OnboardingHandoffError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'INVALID_HANDOFF',
  ) {
    super(message);
  }
}

export interface HandoffBlindToken {
  kid: string;
  msg: string;
  sig: string;
}

interface StoredHandoffEntry {
  mintUrl: string;
  tokens: HandoffBlindToken[];
  blocksPerEndpoint: number;
  storageMbPerNode: number;
  credits: number;
  reclaimSecret: string;
  expiresAtMs: number;
  expiresAt: string;
  claimedAt?: number;
  reclaimedAt?: number;
}

export interface OnboardingStorageHandoffOptions {
  production?: boolean;
  now?: () => number;
  ttlMs?: number;
  claimedGraceMs?: number;
  maxEntries?: number;
}

const DEFAULT_TTL_MS = 15 * 60_000;
const DEFAULT_CLAIMED_GRACE_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 500;
const HANDOFF_ID_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;

function parseMintUrl(raw: unknown, production: boolean): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) {
    throw new OnboardingHandoffError('Invalid mintUrl.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new OnboardingHandoffError('Invalid mintUrl.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new OnboardingHandoffError('Invalid mintUrl.');
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
  }
  if (!production && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''));
  }
  throw new OnboardingHandoffError('mintUrl must use HTTPS.');
}

function parseTokens(raw: unknown): HandoffBlindToken[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 16) {
    throw new OnboardingHandoffError('Provide between 1 and 16 blind storage tokens.');
  }
  return raw.map(item => {
    if (!isRecord(item)) throw new OnboardingHandoffError('Invalid blind token entry.');
    const { kid, msg, sig } = item;
    if (
      typeof kid !== 'string' ||
      !kid.startsWith('mint:') ||
      kid.length > 256 ||
      typeof msg !== 'string' ||
      !msg ||
      msg.length > 4096 ||
      typeof sig !== 'string' ||
      !sig ||
      sig.length > 4096
    ) {
      throw new OnboardingHandoffError('Only aud=mint blind storage tokens are accepted.');
    }
    return { kid, msg, sig };
  });
}

function constantTimeMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Ephemeral store for single-use starter Enbox Node storage blind tokens handed off
 * between Briand (which redeems the user's invite once) and Enbox Wallet (including phone QR scans).
 */
export class OnboardingStorageHandoffStore {
  private readonly entries = new Map<string, StoredHandoffEntry>();
  private readonly production: boolean;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly claimedGraceMs: number;
  private readonly maxEntries: number;

  constructor(options: OnboardingStorageHandoffOptions = {}) {
    this.production = options.production ?? false;
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.claimedGraceMs = options.claimedGraceMs ?? DEFAULT_CLAIMED_GRACE_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  private prune(): void {
    const current = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs <= current) {
        this.entries.delete(id);
      } else if (entry.claimedAt !== undefined && current - entry.claimedAt > this.claimedGraceMs) {
        this.entries.delete(id);
      } else if (entry.reclaimedAt !== undefined && current - entry.reclaimedAt > this.claimedGraceMs) {
        this.entries.delete(id);
      }
    }
  }

  create(input: unknown): { handoffId: string; reclaimSecret: string; expiresAt: string } {
    this.prune();
    if (!isRecord(input)) {
      throw new OnboardingHandoffError('Invalid handoff payload.');
    }
    const mintUrl = parseMintUrl(input.mintUrl, this.production);
    const tokens = parseTokens(input.tokens);
    const blocksPerEndpoint = input.blocksPerEndpoint;
    const storageMbPerNode = input.storageMbPerNode;
    if (
      !Number.isInteger(blocksPerEndpoint) ||
      (blocksPerEndpoint as number) < 1 ||
      (blocksPerEndpoint as number) > 10
    ) {
      throw new OnboardingHandoffError('blocksPerEndpoint must be an integer between 1 and 10.');
    }
    if (
      !Number.isInteger(storageMbPerNode) ||
      (storageMbPerNode as number) < 1 ||
      (storageMbPerNode as number) > 1000
    ) {
      throw new OnboardingHandoffError('storageMbPerNode must be an integer between 1 and 1000.');
    }
    const rawCredits = input.credits;
    const credits = rawCredits === undefined ? (blocksPerEndpoint as number) * 2 : rawCredits;
    if (!Number.isInteger(credits) || (credits as number) < 1 || (credits as number) > 24) {
      throw new OnboardingHandoffError('credits must be an integer between 1 and 24.');
    }

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
    }

    const handoffId = randomBytes(16).toString('base64url');
    const reclaimSecret = randomBytes(16).toString('base64url');
    const expiresAtMs = this.now() + this.ttlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    this.entries.set(handoffId, {
      mintUrl,
      tokens,
      blocksPerEndpoint: blocksPerEndpoint as number,
      storageMbPerNode: storageMbPerNode as number,
      credits: credits as number,
      reclaimSecret,
      expiresAtMs,
      expiresAt,
    });

    return { handoffId, reclaimSecret, expiresAt };
  }

  peek(id: string):
    | {
        available: true;
        claimed: boolean;
        credits: number;
        blocksPerEndpoint: number;
        storageMbPerNode: number;
        expiresAt: string;
      }
    | undefined {
    this.prune();
    if (!HANDOFF_ID_PATTERN.test(id)) return undefined;
    const entry = this.entries.get(id);
    if (!entry || entry.reclaimedAt !== undefined) return undefined;
    return {
      available: true,
      claimed: entry.claimedAt !== undefined,
      credits: entry.credits,
      blocksPerEndpoint: entry.blocksPerEndpoint,
      storageMbPerNode: entry.storageMbPerNode,
      expiresAt: entry.expiresAt,
    };
  }

  claim(id: string):
    | {
        mintUrl: string;
        tokens: HandoffBlindToken[];
        blocksPerEndpoint: number;
        storageMbPerNode: number;
      }
    | undefined {
    this.prune();
    if (!HANDOFF_ID_PATTERN.test(id)) return undefined;
    const entry = this.entries.get(id);
    if (!entry || entry.reclaimedAt !== undefined) return undefined;
    const current = this.now();
    if (entry.claimedAt !== undefined && current - entry.claimedAt > this.claimedGraceMs) {
      this.entries.delete(id);
      return undefined;
    }
    entry.claimedAt ??= current;
    return {
      mintUrl: entry.mintUrl,
      tokens: entry.tokens.map(token => ({ ...token })),
      blocksPerEndpoint: entry.blocksPerEndpoint,
      storageMbPerNode: entry.storageMbPerNode,
    };
  }

  reclaim(id: string, reclaimSecret: string): { found: boolean; reclaimed: boolean; claimed: boolean } {
    this.prune();
    if (!HANDOFF_ID_PATTERN.test(id)) {
      return { found: false, reclaimed: false, claimed: false };
    }
    const entry = this.entries.get(id);
    if (!entry) {
      return { found: false, reclaimed: false, claimed: false };
    }
    if (!reclaimSecret || !constantTimeMatch(entry.reclaimSecret, reclaimSecret)) {
      throw new OnboardingHandoffError('Invalid handoff reclaim secret.', 403, 'FORBIDDEN');
    }
    const current = this.now();
    if (entry.claimedAt !== undefined) {
      // Retain settlement briefly within claimedGraceMs so a lost reply / closed tab can retry idempotently.
      return { found: true, reclaimed: false, claimed: true };
    }
    // Keep reclaimed outcome in-memory for claimedGraceMs (invisible to peek/claim) so a lost reply
    // or tab closure before localStorage persistence can recover the exact same reclaimed result.
    entry.reclaimedAt ??= current;
    return { found: true, reclaimed: true, claimed: false };
  }
}
