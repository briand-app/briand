/**
 * Sending to a DWN no faster than it accepts.
 *
 * A DWN server keeps a token bucket for each account it hosts (in @enbox/dwn-server: 20 requests a second with
 * bursts of 50 by default, over HTTP and WebSocket alike) and another for each IP address over HTTP (30 a second,
 * bursts of 50). A request that finds the bucket empty is refused with the time to wait. Saving a handful of
 * records is a couple of hundred requests, so a worker or browser that sends as fast as it can is refused over and over.
 *
 * The pacer keeps the same kind of bucket on this side, under the server's defaults, so that in the
 * ordinary case nothing is refused. Servers can be configured lower: when one refuses anyway, everything bound for
 * that account waits for as long as the server said, and then continues.
 */
export interface DwnPace {
  /** Requests a second, sustained. */
  perSecond: number;
  /** Requests that may be sent at once after a quiet spell. */
  burst: number;
  /** Requests under way at the same time. */
  inFlight: number;
}

/** Under the server's default account limit (20 a second, bursts of 50), with room for clocks and other clients. */
export const DEFAULT_DWN_PACE: DwnPace = { perSecond: 16, burst: 40, inFlight: 8 };

interface Waiting {
  start: () => void;
}

export class DwnPacer {
  private tokens: number;
  private refilledAt: number;
  private active = 0;
  private pausedUntil = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly waiting: Waiting[] = [];
  lastUsed: number;

  constructor(
    private readonly pace: DwnPace = DEFAULT_DWN_PACE,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = pace.burst;
    this.refilledAt = this.lastUsed = now();
  }

  /** Whether nothing is waiting or under way, so the pacer can be forgotten. */
  get idle(): boolean {
    return this.active === 0 && this.waiting.length === 0;
  }

  /**
   * Resolves when a request may be sent, in the order asked. The function it resolves with must be called once the
   * request has been answered (or has failed), so the next can go.
   */
  take(signal?: AbortSignal | null): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('The request was cancelled.'));
        return;
      }
      let released = false;
      const entry: Waiting = {
        start: () => {
          signal?.removeEventListener('abort', abandon);
          resolve(() => {
            if (released) return;
            released = true;
            this.active--;
            this.lastUsed = this.now();
            this.pump();
          });
        },
      };
      const abandon = () => {
        const index = this.waiting.indexOf(entry);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        reject(signal!.reason ?? new Error('The request was cancelled.'));
      };
      signal?.addEventListener('abort', abandon, { once: true });
      this.waiting.push(entry);
      this.pump();
    });
  }

  /**
   * The DWN refused a request for rate. Nothing more is sent to this account until the time it gave has passed, and
   * sending then resumes from an empty bucket: the server has just said this side was ahead of it.
   */
  refused(retryAfterMs: number): void {
    const now = this.now();
    const waitMs =
      !Number.isFinite(retryAfterMs) || retryAfterMs <= 0 ? 1_000 : Math.min(Math.max(retryAfterMs, 50), 15_000);
    this.tokens = 0;
    this.pausedUntil = Math.max(this.pausedUntil, now + waitMs);
    this.refilledAt = Math.max(this.refilledAt, this.pausedUntil);
    this.pump();
  }

  private pump(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const now = this.now();
    if (now > this.refilledAt) {
      this.tokens = Math.min(this.pace.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.pace.perSecond);
      this.refilledAt = now;
    }
    while (this.waiting.length && this.active < this.pace.inFlight && now >= this.pausedUntil && this.tokens >= 1) {
      this.tokens -= 1;
      this.active++;
      this.waiting.shift()!.start();
    }
    // A request finishing starts the next; otherwise wake when the pause ends or the next token is due.
    if (!this.waiting.length || this.active >= this.pace.inFlight) return;
    const wait =
      now < this.pausedUntil ? this.pausedUntil - now : Math.ceil(((1 - this.tokens) / this.pace.perSecond) * 1000);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.pump();
      },
      Math.max(1, wait),
    );
  }
}

/** One pacer for each account at each DWN, shared by every session in the process (the server counts them together). */
export class DwnPacers {
  private readonly pacers = new Map<string, DwnPacer>();
  constructor(
    private readonly pace: DwnPace = DEFAULT_DWN_PACE,
    private readonly now: () => number = Date.now,
  ) {}
  for(endpoint: string, account: string): DwnPacer {
    let host: string;
    try {
      host = new URL(endpoint).host;
    } catch {
      host = endpoint;
    }
    const key = `${host}\0${account}`;
    let pacer = this.pacers.get(key);
    if (!pacer) {
      // Forget accounts that have been quiet, so a long-lived process does not keep one for everyone it ever served.
      if (this.pacers.size >= 256)
        for (const [other, candidate] of this.pacers)
          if (candidate.idle && this.now() - candidate.lastUsed > 60_000) this.pacers.delete(other);
      this.pacers.set(key, (pacer = new DwnPacer(this.pace, this.now)));
    }
    return pacer;
  }
}
