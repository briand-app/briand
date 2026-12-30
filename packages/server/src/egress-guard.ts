import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable, Transform } from 'node:stream';
import { isPrivateOrReservedIp } from '@briand/shared/oauth-mcp';

/**
 * Outbound-request guard: refuses private, loopback, link-local and metadata
 * addresses so user-supplied URLs cannot reach internal services (SSRF).
 */

export interface DnsResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupAllFn = (hostname: string) => Promise<readonly DnsResolvedAddress[]>;

export type EgressErrorCode =
  'INVALID_URL' | 'INVALID_PROTOCOL' | 'DNS_UNRESOLVED' | 'EGRESS_BLOCKED' | 'REDIRECT_BLOCKED' | 'TIMEOUT';

export class EgressGuardError extends Error {
  constructor(
    public readonly code: EgressErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EgressGuardError';
  }
}

export async function defaultDnsLookupAll(hostname: string): Promise<readonly DnsResolvedAddress[]> {
  const rows = await nodeDnsLookup(hostname, { all: true, verbatim: true });
  return rows.map(row => ({ address: row.address, family: row.family === 6 ? 6 : 4 }));
}

/**
 * Blocks all private, loopback, link-local, CGNAT, cloud metadata, multicast,
 * reserved, and IPv4-mapped/NAT64/6to4/ULA IPv6 addresses to prevent SSRF and
 * DNS-rebinding attacks.
 */
export function isBlockedEgressIp(ip: string, allowLoopbackForTests = false): boolean {
  return isPrivateOrReservedIp(ip, allowLoopbackForTests);
}

export interface ResolveSafeAddressOptions {
  allowLoopback?: boolean;
  /** When true (and allowLoopback is true), only allow loopback if the hostname itself is localhost/127.0.0.1/::1. */
  loopbackHostsOnly?: boolean;
  /** When true (and allowLoopback is true), also permit IPv6 loopback `::1`. */
  allowIpv6Loopback?: boolean;
  /** Allow `http:` URLs (defaults to `allowLoopback ?? false`). */
  allowHttp?: boolean;
  dnsLookup?: DnsLookupAllFn;
  signal?: AbortSignal;
}

/**
 * Resolves a URL's target address once and rejects any private, loopback, link-local,
 * or reserved IP so callers can pin the connection against DNS rebinding.
 */
export async function resolveSafeAddress(
  target: URL | string,
  options: ResolveSafeAddressOptions = {},
): Promise<DnsResolvedAddress> {
  options.signal?.throwIfAborted();
  let parsed: URL;
  try {
    parsed = target instanceof URL ? target : new URL(target);
  } catch {
    throw new EgressGuardError('INVALID_URL', 'Invalid URL.');
  }
  const allowLoopback = options.allowLoopback === true;
  const allowHttp = options.allowHttp ?? allowLoopback;
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new EgressGuardError('INVALID_PROTOCOL', 'URL protocol is not allowed.');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new EgressGuardError('INVALID_URL', 'URL is missing a hostname.');
  }
  const literalFamily = isIP(hostname);
  const dnsLookup = options.dnsLookup ?? defaultDnsLookupAll;
  const addresses: readonly DnsResolvedAddress[] = literalFamily
    ? [{ address: hostname, family: literalFamily === 6 ? 6 : 4 }]
    : options.signal
      ? await Promise.race([
          dnsLookup(hostname),
          new Promise<never>((_, reject) =>
            options.signal!.addEventListener(
              'abort',
              () => reject(options.signal!.reason ?? new Error('DNS lookup aborted.')),
              {
                once: true,
              },
            ),
          ),
        ])
      : await dnsLookup(hostname);

  if (!addresses.length) {
    throw new EgressGuardError('DNS_UNRESOLVED', 'Could not resolve target host.');
  }
  const loopback =
    allowLoopback && (!options.loopbackHostsOnly || ['localhost', '127.0.0.1', '::1'].includes(hostname));
  if (
    addresses.some(
      entry =>
        isBlockedEgressIp(entry.address, loopback) &&
        !(options.allowIpv6Loopback && loopback && entry.address === '::1'),
    )
  ) {
    throw new EgressGuardError('EGRESS_BLOCKED', 'Target resolves to a private, local, or reserved network address.');
  }
  return addresses[0]!;
}

/** Node http(s).request `lookup` hook pinned to a single pre-validated IP address. */
export function pinnedLookup(address: DnsResolvedAddress) {
  return (
    _host: string,
    opts: unknown,
    callback: (err: NodeJS.ErrnoException | null, addr: string | DnsResolvedAddress[], family?: number) => void,
  ) => {
    const family: 4 | 6 = address.family === 6 ? 6 : 4;
    if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
      callback(null, [{ address: address.address, family }]);
    } else {
      callback(null, address.address, family);
    }
  };
}

export interface PinnedRequestInit {
  method?: string;
  headers?: Record<string, string> | Headers;
  body?: Buffer | Uint8Array | string | RequestInit['body'] | null;
  signal?: AbortSignal | null;
  timeoutMs?: number;
  rejectRedirects?: boolean;
  maxUploadBytes?: number;
}

function normalizeHeaders(headers?: Record<string, string> | Headers): Record<string, string> | undefined {
  if (!headers) return undefined;
  return headers instanceof Headers ? Object.fromEntries(headers) : headers;
}

/**
 * Opens an HTTP(S) request pinned to `address` (preserving SNI for hostnames) and invokes `onResponse`.
 * Used directly by streaming callers like `web-fetch` that inspect raw `IncomingMessage` streams.
 */
export function openPinnedHttpRequest(
  target: URL | string,
  address: DnsResolvedAddress,
  init: PinnedRequestInit,
  onResponse: (res: IncomingMessage, req: ClientRequest) => void,
): ClientRequest {
  const url = target instanceof URL ? target : new URL(target);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const isHttps = url.protocol === 'https:';
  const send = isHttps ? httpsRequest : httpRequest;
  const req = send(
    {
      hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: init.method ?? 'GET',
      headers: normalizeHeaders(init.headers),
      ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      lookup: pinnedLookup(address) as never,
    },
    res => onResponse(res, req),
  );
  if (init.timeoutMs && init.timeoutMs > 0) {
    req.setTimeout(init.timeoutMs, () => {
      req.destroy(new EgressGuardError('TIMEOUT', `Request timed out after ${init.timeoutMs} ms.`));
    });
  }
  return req;
}

/**
 * Executes an HTTP(S) request pinned to a pre-validated IP address and returns a Web `Response`.
 * Supports optional redirect blocking, timeouts, and upload byte limits.
 */
export function pinnedHttpsRequest(
  target: URL | string,
  address: DnsResolvedAddress,
  init: PinnedRequestInit = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = openPinnedHttpRequest(target, address, init, res => {
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      }
      const status = res.statusCode ?? 502;
      if (init.rejectRedirects && status >= 300 && status < 400) {
        res.resume();
        reject(new EgressGuardError('REDIRECT_BLOCKED', 'Redirects are not followed.'));
        return;
      }
      if ([204, 205, 304].includes(status)) {
        res.resume();
        resolve(new Response(null, { status, headers }));
        return;
      }
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
    });
    req.once('error', reject);

    const { body } = init;
    if (body == null) {
      req.end();
      return;
    }
    if (typeof body === 'string' || body instanceof Uint8Array) {
      req.end(body);
      return;
    }
    const maxUploadBytes = init.maxUploadBytes ?? 64 * 1024 * 1024;
    let uploaded = 0;
    const limit = new Transform({
      transform(chunk, _encoding, callback) {
        uploaded += chunk.length;
        callback(uploaded > maxUploadBytes ? new Error('Request upload exceeds its size limit.') : null, chunk);
      },
    });
    const streamBody = new Response(body).body!;
    const source = Readable.fromWeb(streamBody as never);
    source.on('error', err => req.destroy(err));
    limit.on('error', err => req.destroy(err));
    req.on('close', () => {
      source.destroy();
      limit.destroy();
    });
    source.pipe(limit).pipe(req);
  });
}
