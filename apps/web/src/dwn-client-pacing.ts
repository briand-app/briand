import { DwnPacers, type DwnPace } from '@briand/shared/dwn-pacing';

/** Per-tab pace matching raised cf-dwn limits while backing off automatically if a stricter DWN returns 429. */
export const BROWSER_DWN_PACE: DwnPace = { perSecond: 100, burst: 200, inFlight: 16 };

export interface PacedRpcClient {
  sendDwnRequest?: (request: any) => Promise<any>;
}

const pacedClients = new WeakSet<object>();

/** Runs `worker` over `items` with bounded concurrency while preserving output order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const concurrency = Math.max(1, Math.min(items.length, Math.floor(limit) || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!, index);
      }
    }),
  );
  return results;
}

function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; status?: unknown; statusCode?: unknown; code?: unknown };
  return err.name === 'RateLimitError' || err.status === 429 || err.statusCode === 429 || err.code === -50429;
}

function isRateLimitReply(reply: unknown): boolean {
  if (!reply || typeof reply !== 'object') return false;
  const status = (reply as { status?: { code?: unknown } }).status;
  return status?.code === 429;
}

function extractRetryAfterMs(error: unknown, reply?: unknown): number {
  const candidate = (error && typeof error === 'object' ? error : reply) as
    | {
        retryAfterSec?: unknown;
        retryAfterMs?: unknown;
        status?: { retryAfterSec?: unknown; retryAfterMs?: unknown };
      }
    | undefined;
  const sec = candidate?.retryAfterSec ?? candidate?.status?.retryAfterSec;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) {
    return Math.max(500, Math.round(sec * 1000));
  }
  const ms = candidate?.retryAfterMs ?? candidate?.status?.retryAfterMs;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
    return Math.max(500, Math.round(ms));
  }
  return 2000;
}

function isReplayableRequest(request: any): boolean {
  if (!request || typeof request !== 'object') return true;
  if (request.subscription !== undefined) return false;
  if (typeof ReadableStream !== 'undefined') {
    if (request.data instanceof ReadableStream) return false;
    if (request.message?.data instanceof ReadableStream) return false;
  }
  return true;
}

/**
 * Wraps an `@enbox/dwn-clients` RPC transport instance in place so every remote
 * DWN request shares a per-endpoint, per-owner token bucket and concurrency cap,
 * pausing and retrying replayable requests cleanly if the server returns 429.
 */
export function paceBrowserRpcClient(
  rpc: PacedRpcClient | undefined,
  pacers: DwnPacers = new DwnPacers(BROWSER_DWN_PACE),
): void {
  if (!rpc || typeof rpc.sendDwnRequest !== 'function' || pacedClients.has(rpc)) return;
  const originalSend = rpc.sendDwnRequest.bind(rpc);
  const pacedSend = async (request: any): Promise<any> => {
    const endpoint = String(request?.dwnUrl ?? '');
    const account = String(request?.targetDid ?? 'default');
    const pacer = pacers.for(endpoint, account);
    const replayable = isReplayableRequest(request);
    for (let attempt = 0; ; attempt++) {
      const release = await pacer.take(request?.signal);
      try {
        const reply = await originalSend(request);
        if (isRateLimitReply(reply)) {
          pacer.refused(extractRetryAfterMs(undefined, reply));
          if (replayable && attempt < 2) continue;
        }
        return reply;
      } catch (error) {
        if (isRateLimitError(error)) {
          pacer.refused(extractRetryAfterMs(error));
          if (replayable && attempt < 2) continue;
        }
        throw error;
      } finally {
        release();
      }
    }
  };
  rpc.sendDwnRequest = pacedSend;
  pacedClients.add(rpc);
}
