import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AppDataSource, AppDataSourceResult } from '@briand/shared/app-data-sources';
import { detectCredentialLeak } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import {
  EgressGuardError,
  openPinnedHttpRequest,
  resolveSafeAddress,
  type DnsLookupAllFn,
  type DnsResolvedAddress,
} from './egress-guard.js';

export class AppSourceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
const credentialNames =
  /^(?:api[_-]?(?:key|token)|key|token|access[_-]?token|refresh[_-]?token|password|secret|authorization|x[_-]?(?:api[_-]?key|auth[_-]?token|rapidapi[_-]?key))$/i;
export function expandAppSource(source: AppDataSource, params: Record<string, unknown>): URL {
  if (
    !source ||
    !/^[a-z][a-z0-9_-]{0,39}$/.test(source.id) ||
    typeof source.url !== 'string' ||
    source.url.length > 2048 ||
    !['json', 'text'].includes(source.format)
  )
    throw new AppSourceError('Invalid app data source.');
  if (detectCredentialLeak(source.url).leaked)
    throw new AppSourceError('Credentials cannot be embedded in a public app data source.');
  if (!source.url.startsWith('https://') || source.url.split('/').slice(0, 3).join('/').includes('{'))
    throw new AppSourceError('Data sources must have a fixed HTTPS host.');
  const parameters = source.parameters ?? {};
  if (Object.keys(parameters).length > 8 || Object.keys(params).some(key => !Object.hasOwn(parameters, key)))
    throw new AppSourceError('Unexpected data-source parameters.');
  for (const [name, binding] of Object.entries(parameters)) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(name) ||
      !source.url.includes(`{${name}}`) ||
      !binding ||
      typeof binding.sample !== 'string' ||
      binding.sample.length > 256
    )
      throw new AppSourceError('Invalid data-source parameter definition.');
  }
  const url = new URL(
    source.url.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => {
      if (
        !Object.hasOwn(parameters, name) ||
        !['string', 'number'].includes(typeof params[name]) ||
        String(params[name]).length > 256
      )
        throw new AppSourceError('A required lookup parameter is missing or too large.');
      const value = String(params[name]);
      if (value === '.' || value === '..' || /[\u0000-\u001f]/.test(value))
        throw new AppSourceError('Invalid lookup value.');
      return encodeURIComponent(value);
    }),
  );
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    url.hash ||
    /[{}]/.test(url.href)
  )
    throw new AppSourceError('Data sources must use public HTTPS without credentials or custom ports.');
  for (const key of url.searchParams.keys())
    if (credentialNames.test(key))
      throw new AppSourceError(
        'This source requires authenticated access. Ask the app user to connect it instead of publishing a credential.',
      );
  return url;
}
interface AppDataSourcesOptions {
  secret: string | Uint8Array;
  dnsLookup?: DnsLookupAllFn;
  /** Test seam: returns the response after the same URL and DNS validation. */
  transport?: (url: URL, signal?: AbortSignal) => Promise<{ body: string; contentType: string; corsDirect?: boolean }>;
  now?: () => number;
}

export type CoalescedEntry<T> = { promise: Promise<T>; controller: AbortController; callers: number };

export async function coalesceAbortable<T>(
  pending: Map<string, CoalescedEntry<T>>,
  key: string,
  start: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
  makeAbortError: (reason: unknown) => unknown = r => r ?? new DOMException('The operation was aborted.', 'AbortError'),
): Promise<T> {
  if (callerSignal?.aborted) throw makeAbortError(callerSignal.reason);
  let entry = pending.get(key);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const created: CoalescedEntry<T> = { controller, callers: 0, promise: undefined! };
    created.promise = start(controller.signal).finally(() => {
      if (pending.get(key) === created) pending.delete(key);
    });
    created.promise.catch(() => {});
    pending.set(key, (entry = created));
  }
  entry.callers += 1;
  let released = false;
  const release = (aborted: boolean) => {
    if (released) return;
    released = true;
    if (--entry.callers === 0 && aborted) {
      if (pending.get(key) === entry) pending.delete(key);
      entry.controller.abort(callerSignal?.reason);
    }
  };
  let onAbort: (() => void) | undefined;
  try {
    if (!callerSignal) return await entry.promise;
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => {
        release(true);
        reject(makeAbortError(callerSignal.reason));
      };
      callerSignal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(resolve, reject);
    });
  } finally {
    if (onAbort) callerSignal?.removeEventListener('abort', onAbort);
    release(false);
  }
}
/** General public-data capability, not a finance integration. The agent chooses
 * sources, probes them, and binds explicit public lookup fields. Browser apps
 * receive a signed capability for those exact sources, never arbitrary URLs. */
export class AppDataSources {
  private readonly secret: Buffer;
  private readonly now: () => number;
  private readonly cache = new Map<string, { result: AppDataSourceResult; expiresAt: number }>();
  private readonly pending = new Map<string, CoalescedEntry<AppDataSourceResult>>();
  private readonly queue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private active = 0;
  private windowStart = 0;
  private windowRequests = 0;
  constructor(private readonly options: AppDataSourcesOptions) {
    this.secret = Buffer.from(options.secret);
    if (this.secret.length < 32) throw new Error('App source capabilities require a stable secret.');
    this.now = options.now ?? Date.now;
  }
  private acquireSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new AppSourceError('The source request was cancelled.', 499));
    if (this.active < 8) {
      this.active++;
      return Promise.resolve();
    }
    if (this.queue.length >= 64) {
      return Promise.reject(new AppSourceError('External data is busy. Retry shortly.', 503));
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new AppSourceError('The source request was cancelled.', 499));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }
  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) next.resolve();
    else this.active--;
  }
  issue(appId: string, sources: AppDataSource[]): string {
    if (sources.length > 6) throw new AppSourceError('Apps support at most six external data sources.');
    const clean = sources.map(({ sampleData: _sample, ...source }) => source);
    for (const source of clean)
      expandAppSource(
        source,
        Object.fromEntries(Object.entries(source.parameters ?? {}).map(([key, binding]) => [key, binding.sample])),
      );
    const body = Buffer.from(JSON.stringify({ version: 1, appId, sources: clean })).toString('base64url');
    if (body.length > 32_000) throw new AppSourceError('Data-source capability is too large.');
    return `${body}.${createHmac('sha256', this.secret).update(body).digest('base64url')}`;
  }
  async readCapability(
    token: string,
    sourceId: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AppDataSourceResult> {
    if (typeof token !== 'string' || token.length > 33_000)
      throw new AppSourceError('Invalid data-source capability.', 403);
    const [body, signature, extra] = token.split('.');
    const expected = createHmac('sha256', this.secret)
      .update(body ?? '')
      .digest();
    const actual = Buffer.from(signature ?? '', 'base64url');
    if (extra || actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new AppSourceError('Invalid data-source capability.', 403);
    let payload: any;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      throw new AppSourceError('Invalid data-source capability.', 403);
    }
    if (payload.version !== 1 || !Array.isArray(payload.sources))
      throw new AppSourceError('Invalid data-source capability.', 403);
    const source = payload.sources.find((item: AppDataSource) => item.id === sourceId);
    if (!source) throw new AppSourceError('This data source is not authorized for the app.', 403);
    return this.read(source, parameters, signal);
  }
  async probe(url: string, format: 'json' | 'text', signal?: AbortSignal): Promise<AppDataSourceResult> {
    return this.read({ id: 'probe', label: 'Public source probe', url, format }, {}, signal);
  }
  async read(
    source: AppDataSource,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AppDataSourceResult> {
    if (!isRecord(parameters)) throw new AppSourceError('Invalid lookup parameters.');
    const url = expandAppSource(source, parameters);
    if (signal?.aborted) throw new AppSourceError('The source request was cancelled.', 499);
    const key = createHash('sha256').update(`${source.format}\0${url.href}`).digest('hex');
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.result;

    return coalesceAbortable(
      this.pending,
      key,
      async sharedSignal => {
        await this.acquireSlot(sharedSignal);
        try {
          if (this.now() - this.windowStart > 60_000) {
            this.windowStart = this.now();
            this.windowRequests = 0;
          }
          if (++this.windowRequests > 300)
            throw new AppSourceError('The external data request allowance is temporarily exhausted.', 429);
          let address: DnsResolvedAddress;
          try {
            address = await resolveSafeAddress(url, { dnsLookup: this.options.dnsLookup, signal: sharedSignal });
          } catch (error) {
            if (sharedSignal.aborted) throw new AppSourceError('The source request was cancelled.', 499);
            if (
              error instanceof EgressGuardError &&
              (error.code === 'EGRESS_BLOCKED' || error.code === 'DNS_UNRESOLVED')
            )
              throw new AppSourceError('Private and local network destinations are not allowed.', 403);
            throw error;
          }
          const response = this.options.transport
            ? await this.options.transport(url, sharedSignal)
            : await this.fetchPinned(url, address, sharedSignal);
          if (Buffer.byteLength(response.body) > 262_144)
            throw new AppSourceError('The public data response is too large.', 502);
          let data: unknown = response.body;
          if (source.format === 'json') {
            try {
              data = JSON.parse(response.body);
            } catch {
              throw new AppSourceError('The source did not return valid JSON.', 502);
            }
          }
          const result: AppDataSourceResult = {
            data,
            fetchedAt: new Date(this.now()).toISOString(),
            sourceUrl: url.href,
            ...(response.corsDirect !== undefined ? { corsDirect: response.corsDirect } : {}),
          };
          if (this.cache.size >= 500) this.cache.delete(this.cache.keys().next().value!);
          this.cache.set(key, { result, expiresAt: this.now() + 15 * 60_000 });
          return result;
        } finally {
          this.releaseSlot();
        }
      },
      signal,
      () => new AppSourceError('The source request was cancelled.', 499),
    );
  }
  private fetchPinned(
    url: URL,
    address: DnsResolvedAddress,
    signal?: AbortSignal,
  ): Promise<{ body: string; contentType: string; corsDirect: boolean }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AppSourceError('The source request was cancelled.', 499));
        return;
      }
      const request = openPinnedHttpRequest(
        url,
        address,
        {
          method: 'GET',
          timeoutMs: 15_000,
          headers: {
            Accept: 'application/json, text/plain, text/csv, application/rss+xml, application/xml;q=0.8',
            'User-Agent': 'briand-app-data/1.0',
            Origin: 'https://briand-probe.invalid',
          },
        },
        response => {
          if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
            response.resume();
            request.destroy(
              new AppSourceError(
                `The source returned HTTP ${response.statusCode}. Redirects and authentication are not followed.`,
                502,
              ),
            );
            return;
          }
          const acao = Array.isArray(response.headers['access-control-allow-origin'])
            ? response.headers['access-control-allow-origin'][0]
            : response.headers['access-control-allow-origin'];
          const corsDirect = typeof acao === 'string' && acao.trim() === '*';
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 262_144) request.destroy(new AppSourceError('The public data response is too large.', 502));
            else chunks.push(chunk);
          });
          response.on('end', () => {
            cleanup();
            resolve({
              body: Buffer.concat(chunks).toString('utf8'),
              contentType: String(response.headers['content-type'] ?? ''),
              corsDirect,
            });
          });
          response.on('error', error => {
            cleanup();
            reject(error);
          });
        },
      );
      const abort = () => request.destroy(new AppSourceError('The source request was cancelled.', 499));
      const cleanup = () => signal?.removeEventListener('abort', abort);
      signal?.addEventListener('abort', abort, { once: true });
      request.on('error', error => {
        cleanup();
        if (error instanceof AppSourceError) {
          reject(error);
        } else if (error instanceof EgressGuardError && error.code === 'TIMEOUT') {
          reject(new AppSourceError('The public data source timed out.', 504));
        } else {
          reject(new AppSourceError('The public data source could not be reached.', 502));
        }
      });
      request.end();
    });
  }
}
