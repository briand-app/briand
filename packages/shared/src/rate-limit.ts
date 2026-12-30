export interface RateLimitCheckResult {
  allowed: boolean;
  overloaded?: boolean;
  retryAfterSeconds?: number;
}

/** Bounded in-memory fixed-window rate limiter keyed by IP, connector, workspace, or account ID. */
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
    const existing = this.buckets.get(key);
    if (existing && existing.until > now) {
      if (++existing.count > limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.until - now) / 1000)),
        };
      }
      return { allowed: true };
    }
    if (existing) {
      this.buckets.delete(key);
    }
    if (this.buckets.size >= maxEntries) {
      // Prune expired buckets first before evicting active keys.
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
    if (this.buckets.size >= maxEntries) {
      return { allowed: false, overloaded: true };
    }
    const entry = { count: 1, until: now + this.options.windowMs };
    this.buckets.set(key, entry);
    if (entry.count > limit) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.until - now) / 1000)),
      };
    }
    return { allowed: true };
  }
}
