import { isRecord } from '@briand/shared/record-schema';
import type { Request } from 'express';

export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class EntitlementError extends Error {
  constructor(
    message: string,
    public readonly status = 402,
    public readonly code = 'ENTITLEMENT_REQUIRED',
  ) {
    super(message);
    this.name = 'EntitlementError';
  }
}

export interface OwnerAuth {
  account(req: Request): string | undefined;
  principal(req: Request): string | undefined;
  requireManagement(req: Request, options?: { fresh?: boolean }): Promise<string>;
}

export function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

export function requireText(value: unknown, label: string, max = 32000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TurnError(400, `${label} must contain 1–${max} characters.`);
  }
  return value;
}

export function requireExactFields(value: unknown, keys: readonly string[]): asserts value is Record<string, any> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) {
    throw new TurnError(400, 'Unsupported request fields.');
  }
}

export interface RateLimitCheckResult {
  allowed: boolean;
  overloaded?: boolean;
  retryAfterSeconds?: number;
}

/** Bounded in-memory fixed-window rate limiter keyed by IP or account ID. */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; until: number }>();

  constructor(
    private readonly options: {
      windowMs: number;
      maxEntries?: number;
      evictOldestOnFull?: boolean;
      now?: () => number;
    },
  ) {}

  check(key: string, limit: number): RateLimitCheckResult {
    const now = (this.options.now ?? Date.now)();
    const maxEntries = this.options.maxEntries ?? 10_000;
    if (this.buckets.size >= maxEntries) {
      for (const [k, v] of this.buckets) {
        if (v.until <= now) this.buckets.delete(k);
      }
      if (this.options.evictOldestOnFull) {
        while (this.buckets.size >= maxEntries) {
          const oldest = this.buckets.keys().next().value;
          if (oldest === undefined) break;
          this.buckets.delete(oldest);
        }
      }
    }
    let entry = this.buckets.get(key);
    if (!entry || entry.until <= now) {
      if (!entry && this.buckets.size >= maxEntries) {
        return { allowed: false, overloaded: true };
      }
      entry = { count: 0, until: now + this.options.windowMs };
      this.buckets.set(key, entry);
    }
    if (++entry.count > limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.until - now) / 1000)),
      };
    }
    return { allowed: true };
  }
}
