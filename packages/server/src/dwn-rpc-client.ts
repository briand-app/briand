import { randomUUID } from 'node:crypto';
import { DwnPacers, type DwnPace } from '@briand/shared/dwn-pacing';
import {
  createHttpDwnRpcRequestBody,
  HTTP_DWN_RPC_MEDIA_TYPE,
  parseJson,
  DwnRpcError,
  RateLimitError,
  JsonRpcErrorCodes,
  type EnboxRpc,
  type DwnRpcRequest,
  type DwnRpcResponse,
  type DwnReplicationApplyRequest,
  type DidRpcRequest,
  type DidRpcResponse,
  type ServerInfo,
} from '@enbox/dwn-clients';
import type { ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import {
  defaultDnsLookupAll,
  EgressGuardError,
  pinnedHttpsRequest,
  resolveSafeAddress,
  type DnsLookupAllFn,
  type DnsResolvedAddress,
} from './egress-guard.js';
import { DwnEndpointError, normalizeDwnEndpoint } from './dwn-endpoints.js';

type Address = DnsResolvedAddress;
export interface PublicDwnRpcOptions {
  allowLoopback?: boolean;
  dnsLookup?: DnsLookupAllFn;
  maxResponseBytes?: number;
  /** In-process test seam, after the same URL and address validation. */
  transport?: (url: URL, address: Address, init: RequestInit) => Promise<Response>;
  /** How fast to send to one account at one DWN. Defaults to a little under the DWN server's own default limits. */
  pace?: DwnPace;
}

/** How many times a request refused for rate is sent before the refusal is reported. Each wait is the DWN's own. */
const MAX_RATE_ATTEMPTS = 8;
/** How many times a request that met a passing fault is sent before the fault is reported. */
const MAX_FAULT_ATTEMPTS = 4;
/** Every client in the process paces together: the DWN counts an account's requests whichever session sent them. */
const sharedPacers = new DwnPacers();

const retryAfterSeconds = (...values: unknown[]) => values.map(Number).find(n => Number.isFinite(n) && n > 0) ?? 1;

/** Largest DWN upload payload buffered in memory so ReadableStream writes can retry on 429/503. */
export const MAX_REPLAYABLE_UPLOAD_BYTES = 4 * 1024 * 1024;

async function prepareReplayableData(
  data: unknown,
  signal?: AbortSignal,
): Promise<{ data: unknown; replayable: boolean }> {
  if (data === undefined || data === null) return { data, replayable: true };
  if (!(data instanceof ReadableStream)) {
    const isNodeStream = typeof (data as { pipe?: unknown }).pipe === 'function';
    return { data, replayable: !isNodeStream };
  }
  const reader = data.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= MAX_REPLAYABLE_UPLOAD_BYTES) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) {
        reader.releaseLock();
        return { data: Buffer.concat(chunks, total), replayable: true };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
    throw error;
  }
  let offset = 0;
  const restitched = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset < chunks.length) {
        controller.enqueue(chunks[offset++]!);
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (err) {
        try {
          reader.releaseLock();
        } catch {}
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      try {
        reader.releaseLock();
      } catch {}
    },
  });
  return { data: restitched, replayable: false };
}

/** How long to wait before sending again after a fault that may pass, or undefined when sending again cannot help. */
function faultDelay(error: unknown, attempt: number): number | undefined {
  const code = (error as { code?: unknown })?.code;
  const passing =
    (error as { transient?: boolean })?.transient === true ||
    (error instanceof DwnRpcError && code === JsonRpcErrorCodes.InternalError) ||
    (typeof code === 'string' &&
      ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(code)) ||
    (error instanceof Error && /socket hang up|other side closed/i.test(error.message));
  return passing ? Math.min(3000, 200 * 2 ** attempt) * (0.6 + Math.random() * 0.8) : undefined;
}

/** Provider-neutral DWN transport. Each connection resolves and pins public DNS
 * addresses; redirects cannot forward signed messages or credentials elsewhere.
 * Cloud jobs use bounded HTTP operations, never persistent subscriptions. */
export class PublicDwnRpcClient implements EnboxRpc {
  readonly transportProtocols = ['http:', 'https:'];
  private readonly tokens = new Map<string, string>();
  private readonly controllers = new Set<AbortController>();
  private readonly dns: DnsLookupAllFn;
  private readonly pacers: DwnPacers;
  constructor(private readonly options: PublicDwnRpcOptions = {}) {
    this.pacers = options.pace ? new DwnPacers(options.pace) : sharedPacers;
    this.dns = options.dnsLookup ?? defaultDnsLookupAll;
  }
  setDwnEndpointBearerToken(endpoint: string, token: string): void {
    this.tokens.set(normalizeDwnEndpoint(endpoint, this.options.allowLoopback), token);
  }
  async sendDidRequest(_request: DidRpcRequest): Promise<DidRpcResponse> {
    return { ok: false, status: { code: 501, message: 'Use the DID resolver for identity operations.' } };
  }
  async close(): Promise<void> {
    for (const controller of [...this.controllers]) controller.abort();
    this.controllers.clear();
    this.tokens.clear();
  }

  /**
   * The address to connect to for a DWN: resolved once, refused if any answer is private, local or reserved, and
   * then used as given so that a second lookup cannot lead somewhere the check refused.
   */
  private async locate(url: URL, signal: AbortSignal): Promise<Address> {
    try {
      return await resolveSafeAddress(url, {
        allowLoopback: this.options.allowLoopback === true,
        loopbackHostsOnly: true,
        allowIpv6Loopback: true,
        allowHttp: this.options.allowLoopback === true,
        dnsLookup: this.dns,
        signal,
      });
    } catch (error) {
      if (error instanceof EgressGuardError) {
        throw new DwnEndpointError(
          'Cloud workers cannot connect to private, local or reserved network addresses.',
          'DWN_NETWORK_ADDRESS_BLOCKED',
        );
      }
      if (signal.aborted) throw new Error('DWN address lookup timed out.');
      throw error;
    }
  }

  private async fetch(endpoint: string, init: RequestInit, timeoutMs = 30000, info = false): Promise<Response> {
    const normalized = normalizeDwnEndpoint(endpoint, this.options.allowLoopback);
    const url = new URL(normalized + (info ? '/info' : ''));
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), Math.min(Math.max(timeoutMs, 1000), 300000));
    timeout.unref?.();
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    let onAbort: (() => void) | undefined;
    const cleanup = () => {
      clearTimeout(timeout);
      this.controllers.delete(controller);
      if (onAbort) signal.removeEventListener('abort', onAbort);
      onAbort = undefined;
    };
    try {
      const address = await this.locate(url, signal);
      signal.throwIfAborted();
      const headers = new Headers(init.headers);
      const token = this.tokens.get(normalized);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const request = { ...init, headers, signal, redirect: 'error' as const };
      const response = this.options.transport
        ? await this.options.transport(url, address, request)
        : await pinnedHttpsRequest(url, address, {
            method: init.method ?? 'GET',
            headers,
            body: init.body,
            signal,
            maxUploadBytes: 64 * 1024 * 1024,
          });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new DwnEndpointError(
          'DWN redirects are not followed. Update the server address in your wallet.',
          'DWN_REDIRECT_BLOCKED',
        );
      }
      if (!response.body) {
        cleanup();
        return response;
      }
      const reader = response.body.getReader();
      let size = 0;
      const maxBytes = this.options.maxResponseBytes ?? 64 * 1024 * 1024;
      const release = () => {
        try {
          reader.releaseLock();
        } catch {}
      };
      const stop = async (reason?: unknown) => {
        cleanup();
        controller.abort();
        await reader.cancel(reason).catch(() => {});
        release();
      };
      onAbort = () => {
        cleanup();
        void reader
          .cancel()
          .catch(() => {})
          .finally(release);
      };
      if (signal.aborted) {
        onAbort();
        throw signal.reason ?? new Error('The request was cancelled.');
      }
      signal.addEventListener('abort', onAbort, { once: true });
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(stream) {
            try {
              signal.throwIfAborted();
              const next = await reader.read();
              if (next.done) {
                cleanup();
                release();
                stream.close();
                return;
              }
              size += next.value.byteLength;
              if (size > maxBytes) throw new Error('DWN response exceeds its size limit.');
              stream.enqueue(next.value);
            } catch (error) {
              await stop();
              stream.error(error);
            }
          },
          cancel: stop,
        }),
        { status: response.status, headers: response.headers },
      );
    } catch (error) {
      cleanup();
      controller.abort();
      throw error;
    }
  }

  /**
   * One request to a DWN, sent no faster than the DWN accepts and again when it could not be taken just then.
   *
   * See `dwn-pacing.ts` for the limits. A request the DWN refuses for rate waits, with everything else bound for
   * that account, for the time the DWN gave. One that meets a passing server or connection fault is sent again
   * after a short wait. Processing a DWN message is idempotent, so sending one again is safe; a body that can be
   * read only once (streams larger than MAX_REPLAYABLE_UPLOAD_BYTES or Node streams) is never re-sent, and an answer about the request itself is final.
   */
  private async rpc(request: DwnRpcRequest, method: string): Promise<{ reply?: DwnRpcResponse; [key: string]: any }> {
    const pacer = this.pacers.for(request.dwnUrl, request.targetDid);
    const prepared = await prepareReplayableData(request.data, request.signal);
    const effectiveRequest = prepared.data === request.data ? request : { ...request, data: prepared.data };
    const replayable = prepared.replayable;
    for (let attempt = 1; ; attempt++) {
      const release = await pacer.take(effectiveRequest.signal);
      let wait = 0;
      try {
        return await this.once(effectiveRequest, method);
      } catch (error) {
        if (!replayable || effectiveRequest.signal?.aborted) throw error;
        if (error instanceof RateLimitError) {
          if (attempt >= MAX_RATE_ATTEMPTS) throw error;
          // The DWN's number, in full. The next take waits it out, along with every other request to this account.
          pacer.refused(error.retryAfterSec * 1000);
        } else {
          const delay = attempt < MAX_FAULT_ATTEMPTS ? faultDelay(error, attempt) : undefined;
          if (delay === undefined) throw error;
          wait = delay;
        }
      } finally {
        release();
      }
      if (wait)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            request.signal?.removeEventListener('abort', stop);
            resolve();
          }, wait);
          const stop = () => {
            clearTimeout(timer);
            reject(request.signal!.reason ?? new Error('The request was cancelled.'));
          };
          request.signal?.addEventListener('abort', stop, { once: true });
        });
    }
  }

  private async once(request: DwnRpcRequest, method: string): Promise<{ reply?: DwnRpcResponse; [key: string]: any }> {
    if (request.subscription) throw new Error('Background DWN operations use HTTP polling.');
    const envelope = {
      jsonrpc: '2.0' as const,
      id: randomUUID(),
      method,
      params: {
        target: request.targetDid,
        message: request.message,
      },
    };
    const body = createHttpDwnRpcRequestBody(envelope, request.data);
    const response = await this.fetch(
      request.dwnUrl,
      { method: 'POST', headers: { 'content-type': HTTP_DWN_RPC_MEDIA_TYPE }, body, signal: request.signal },
      request.timeoutMs,
    );
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new RateLimitError(retryAfterSeconds(response.headers.get('retry-after')));
    }
    if (response.status === 413 || response.status === 507) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(
        new DwnRpcError(
          response.status as unknown as JsonRpcErrorCodes,
          response.status === 413 ? 'Payload too large for DWN.' : 'DWN storage quota exceeded.',
        ),
        { status: response.status },
      );
    }
    // A gateway in front of the DWN answering for it: the DWN itself never saw the request.
    if ([502, 503, 504].includes(response.status) && !response.headers.get('dwn-response')) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('The DWN is temporarily unavailable.'), { transient: true });
    }
    const header = response.headers.get('dwn-response');
    let parsed: any;
    try {
      parsed = parseJson(header ?? (await response.text()));
    } catch {
      await response.body?.cancel().catch(() => {});
      throw new Error('The DWN returned an invalid response.');
    }
    if (!parsed || parsed.id !== envelope.id || (!parsed.result && !parsed.error)) {
      await response.body?.cancel().catch(() => {});
      throw new Error('The DWN returned an invalid RPC response.');
    }
    if (parsed.error) {
      await response.body?.cancel().catch(() => {});
      if (parsed.error.code === JsonRpcErrorCodes.TooManyRequests)
        throw new RateLimitError(
          retryAfterSeconds(parsed.error.data?.retryAfterSec, response.headers.get('retry-after')),
        );
      throw new DwnRpcError(parsed.error.code, 'The DWN could not complete the request.');
    }
    if (header) {
      const entry = parsed.result.reply?.entry ?? parsed.result.reply?.record;
      if (!entry || !response.body || typeof parsed.result.reply?.status?.code !== 'number') {
        await response.body?.cancel().catch(() => {});
        throw new Error('The DWN returned an invalid record stream.');
      }
      entry.data = response.body;
    } else if (response.body && !response.bodyUsed) {
      await response.body.cancel().catch(() => {});
    }
    return parsed.result;
  }
  async sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
    const result = await this.rpc(request, 'dwn.processMessage');
    if (!result.reply?.status || typeof result.reply.status.code !== 'number')
      throw new Error('The DWN returned no reply status.');
    return result.reply;
  }
  async applyReplicatedMessage(_request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
    throw new Error('DWN replication is not supported.');
  }
  async getServerInfo(endpoint: string): Promise<ServerInfo> {
    const response = await this.fetch(endpoint, {}, 15000, true);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('The DWN server information is unavailable.');
    }
    const info = (await response.json().catch(async error => {
      await response.body?.cancel().catch(() => {});
      throw error;
    })) as ServerInfo;
    return { ...info, url: normalizeDwnEndpoint(endpoint, this.options.allowLoopback), webSocketSupport: false };
  }
}
