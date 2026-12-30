import { createHash } from 'node:crypto';
import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import {
  isPrivateOrReservedIp,
  OAUTH_MAX_URI_LENGTH,
  OAuthValidationError,
  validateOAuthRedirectUri,
  type OAuthErrorFactory,
} from './oauth-mcp.js';

const DEFAULT_CIMD_TIMEOUT_MS = 5_000;
const DEFAULT_CIMD_MAX_BYTES = 64 * 1024;
const DEFAULT_CIMD_MAX_REDIRECT_URIS = 10;

const defaultErr: OAuthErrorFactory = (message, code, status) => new OAuthValidationError(message, code, status);

export type CimdDnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export function computeEd25519JwkThumbprint(x: string): string {
  // RFC 7638 canonical lexicographic member order for OKP JWK: crv, kty, x
  return createHash('sha256')
    .update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x }), 'utf8')
    .digest('base64url');
}

export function computeS256CodeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function extractOAuthClientIdFromHeaders(authHeader: string | undefined, bodyClientId?: string): string {
  const fromBody = String(bodyClientId ?? '').trim();
  if (fromBody) return fromBody;
  if (typeof authHeader !== 'string') return '';
  const basicMatch = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authHeader.trim());
  if (!basicMatch) return '';
  const decoded = Buffer.from(basicMatch[1]!, 'base64').toString('utf8');
  const colonIdx = decoded.indexOf(':');
  const rawBasicId = colonIdx >= 0 ? decoded.slice(0, colonIdx) : decoded;
  try {
    return decodeURIComponent(rawBasicId).trim();
  } catch {
    return rawBasicId.trim();
  }
}

export function validateCimdClientId(
  metadataUrl: string,
  options?: { maxLength?: number; createError?: OAuthErrorFactory },
): URL {
  const err = options?.createError ?? defaultErr;
  const maxLength = options?.maxLength ?? OAUTH_MAX_URI_LENGTH;
  const trimmed = metadataUrl.trim();
  if (trimmed.length > maxLength) {
    throw err(`CIMD metadata_url exceeds ${maxLength} chars.`, 'invalid_client_metadata', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw err('Invalid CIMD metadata_url.', 'invalid_client_metadata', 400);
  }
  if (parsed.href.length > maxLength) {
    throw err(`CIMD metadata_url exceeds ${maxLength} chars.`, 'invalid_client_metadata', 400);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw err(
      'CIMD metadata_url must use https:// without embedded credentials or fragment.',
      'invalid_client_metadata',
      400,
    );
  }
  return parsed;
}

async function resolveCimdPinnedAddress(
  parsed: URL,
  options: { lookupImpl?: CimdDnsLookupFn; signal: AbortSignal; createError: OAuthErrorFactory },
): Promise<{ address: string; family: 4 | 6 }> {
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw options.createError('CIMD metadata_url is missing a hostname.', 'invalid_client_metadata', 400);
  }
  const literalFamily = isIP(hostname);
  let rows: ReadonlyArray<{ address: string; family: number }>;
  try {
    if (literalFamily) {
      rows = [{ address: hostname, family: literalFamily === 6 ? 6 : 4 }];
    } else {
      const lookupPromise = options.lookupImpl
        ? options.lookupImpl(hostname)
        : nodeDnsLookup(hostname, { all: true, verbatim: true });
      rows = await Promise.race([
        lookupPromise,
        new Promise<never>((_, reject) => {
          if (options.signal.aborted) reject(options.signal.reason ?? new Error('DNS lookup aborted.'));
          else {
            options.signal.addEventListener(
              'abort',
              () => reject(options.signal.reason ?? new Error('DNS timed out.')),
              {
                once: true,
              },
            );
          }
        }),
      ]);
    }
  } catch (err) {
    throw options.createError(
      `CIMD host resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      'invalid_client_metadata',
      400,
    );
  }
  if (!rows.length) {
    throw options.createError('Could not resolve CIMD metadata host.', 'invalid_client_metadata', 400);
  }
  if (rows.some(entry => isPrivateOrReservedIp(entry.address, false))) {
    throw options.createError(
      'CIMD metadata_url resolved to a disallowed private, loopback, or reserved IP address.',
      'invalid_client_metadata',
      400,
    );
  }
  const first = rows[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

function pinnedHttpsGet(
  parsed: URL,
  pinned: { address: string; family: 4 | 6 },
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', Host: parsed.host },
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        signal,
        lookup: ((
          _host: string,
          opts: unknown,
          cb: (
            err: NodeJS.ErrnoException | null,
            addr: string | Array<{ address: string; family: 4 | 6 }>,
            fam?: number,
          ) => void,
        ) => {
          if (typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        }) as never,
      },
      res => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        }
        const status = res.statusCode ?? 502;
        if ((status >= 300 && status < 400) || [204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`CIMD metadata fetch timed out after ${timeoutMs} ms.`)));
    req.once('error', reject);
    req.end();
  });
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  createError: OAuthErrorFactory,
): Promise<string> {
  const tooLarge = () =>
    createError(
      `CIMD metadata document exceeds ${Math.round(maxBytes / 1024)} KiB limit.`,
      'invalid_client_metadata',
      400,
    );
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export interface ValidatedCimdDocument {
  metadataUrl: string;
  verifiedOrigin: string;
  clientName: string;
  clientUri?: string;
  redirectUris: string[];
  raw: Record<string, unknown>;
}

/**
 * SSRF-safe OAuth Client ID Metadata Document (CIMD) fetcher & validator:
 * - Enforces HTTPS without credentials or fragment
 * - Resolves DNS once, rejects all IPv4/IPv6 private/reserved/loopback/metadata answers, and pins TCP/TLS connection
 * - Disables HTTP redirects (`redirect: 'manual'`), rejects 3xx and non-200 BEFORE reading the body
 * - Bounds response size (default 64 KiB) and total wall-clock timeout (default 5s)
 */
export async function fetchCimdDocument(
  metadataUrl: string,
  options?: {
    maxLength?: number;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirectUris?: number;
    requireNoneAuthMethod?: boolean;
    fetchImpl?: typeof fetch;
    lookupImpl?: CimdDnsLookupFn;
    createError?: OAuthErrorFactory;
  },
): Promise<ValidatedCimdDocument> {
  const err = options?.createError ?? defaultErr;
  const timeoutMs = Math.max(500, options?.timeoutMs ?? DEFAULT_CIMD_TIMEOUT_MS);
  const maxBytes = Math.max(1024, options?.maxBytes ?? DEFAULT_CIMD_MAX_BYTES);
  const maxRedirectUris = Math.max(1, options?.maxRedirectUris ?? DEFAULT_CIMD_MAX_REDIRECT_URIS);

  const parsed = validateCimdClientId(metadataUrl, { maxLength: options?.maxLength, createError: err });
  const signal = AbortSignal.timeout(timeoutMs);
  const pinned = await resolveCimdPinnedAddress(parsed, {
    lookupImpl: options?.lookupImpl,
    signal,
    createError: err,
  });

  let res: Response;
  try {
    res = options?.fetchImpl
      ? await options.fetchImpl(parsed.href, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { Accept: 'application/json', 'X-Enbox-Pinned-Ip': pinned.address },
        })
      : await pinnedHttpsGet(parsed, pinned, signal, timeoutMs);
  } catch (fetchErr) {
    throw err(
      `CIMD metadata fetch failed: ${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)}`,
      'invalid_client_metadata',
      400,
    );
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    throw err('CIMD metadata fetch rejected redirect response.', 'invalid_client_metadata', 400);
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw err(`CIMD metadata fetch failed with HTTP ${res.status}.`, 'invalid_client_metadata', 400);
  }

  const bodyText = await readBoundedResponseText(res, maxBytes, err);
  let doc: Record<string, unknown>;
  try {
    const parsedJson = JSON.parse(bodyText);
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      throw new Error('Metadata must be a JSON object');
    }
    doc = parsedJson as Record<string, unknown>;
  } catch {
    throw err('CIMD metadata response was not valid JSON.', 'invalid_client_metadata', 400);
  }

  if (doc.client_id !== parsed.href) {
    throw err('CIMD document client_id must exactly match metadata_url.', 'invalid_client_metadata', 400);
  }
  if (
    options?.requireNoneAuthMethod &&
    doc.token_endpoint_auth_method !== undefined &&
    doc.token_endpoint_auth_method !== 'none'
  ) {
    throw err('CIMD token_endpoint_auth_method must be "none".', 'invalid_client_metadata', 400);
  }
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
    throw err('CIMD document must include redirect_uris.', 'invalid_client_metadata', 400);
  }
  if (doc.redirect_uris.length > maxRedirectUris) {
    throw err(`CIMD redirect_uris must contain 1–${maxRedirectUris} same-origin URIs.`, 'invalid_redirect_uri', 400);
  }
  const redirectUris = doc.redirect_uris.map(u =>
    validateOAuthRedirectUri(String(u), { cimdOrigin: parsed.origin, createError: err }),
  );
  const clientName =
    String(doc.client_name || parsed.hostname)
      .trim()
      .slice(0, 120) || parsed.hostname;
  let clientUri: string | undefined;
  if (
    typeof doc.client_uri === 'string' &&
    doc.client_uri.trim() &&
    doc.client_uri.trim().length <= OAUTH_MAX_URI_LENGTH
  ) {
    try {
      const cu = new URL(doc.client_uri.trim());
      if (cu.protocol === 'https:') clientUri = cu.href;
    } catch {
      // ignore optional malformed client_uri
    }
  }
  return {
    metadataUrl: parsed.href,
    verifiedOrigin: parsed.origin,
    clientName,
    ...(clientUri ? { clientUri } : {}),
    redirectUris,
    raw: doc,
  };
}
