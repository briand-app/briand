import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { decodeBase64Url } from './confidential-channel.js';
import type { EnclavePeerNotifyRequest } from './enclave-ha.js';
import { defaultEnclaveErrorFactory, type EnclaveErrorFactory } from './enclave-referee-client.js';
import { isLoopbackHost, isLoopbackIpv4, isPrivateIpv4, isRoutableIpv4 } from './oauth-mcp.js';

const DEFAULT_MAX_NOTIFY_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_ATTESTATION_BODY_BYTES = 1024 * 1024;

export function setPublicSecurityHeaders(res: ServerResponse, cacheControl = 'no-store'): void {
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', cacheControl);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  options?: {
    cacheControl?: string;
    closeConnection?: boolean;
    securityHeaders?: boolean;
    contentType?: string;
  },
): void {
  if (options?.securityHeaders) setPublicSecurityHeaders(res, options.cacheControl ?? 'no-store');
  else res.setHeader('Cache-Control', options?.cacheControl ?? 'no-store');
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    'Content-Length': Buffer.byteLength(payload),
    ...(options?.closeConnection ? { Connection: 'close' } : {}),
  };
  if (options?.contentType) {
    headers['Content-Type'] = options.contentType;
  } else if (!res.hasHeader('content-type')) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

/**
 * Reads an HTTP request body up to `maxBytes`.
 * Rejects oversized declared `Content-Length` headers upfront with `413` before buffering chunks.
 */
export async function readRawBody(
  req: IncomingMessage,
  maxBytes: number,
  createError: EnclaveErrorFactory = defaultEnclaveErrorFactory,
): Promise<Buffer> {
  const rawLen = req.headers['content-length'];
  const declaredStr = Array.isArray(rawLen) ? rawLen[0] : rawLen;
  if (typeof declaredStr === 'string' && declaredStr.trim() !== '') {
    const declared = Number(declaredStr.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw createError(`Body exceeds ${maxBytes} bytes.`, 'PAYLOAD_TOO_LARGE', 413);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw createError(`Body exceeds ${maxBytes} bytes.`, 'PAYLOAD_TOO_LARGE', 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes: number,
  createError: EnclaveErrorFactory = defaultEnclaveErrorFactory,
): Promise<T> {
  const raw = await readRawBody(req, maxBytes, createError);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw createError('Malformed JSON request body.', 'INVALID_JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createError('JSON request body must be an object.', 'INVALID_JSON', 400);
  }
  return parsed as T;
}

export function assertPrivateBindHost(
  host: string,
  createError: EnclaveErrorFactory = defaultEnclaveErrorFactory,
): string {
  const h = host.trim().toLowerCase();
  if (isLoopbackHost(h) || isPrivateIpv4(h)) return h;
  throw createError(`Private bind host must be loopback or RFC1918 IPv4, got "${host}".`, 'INVALID_BIND_HOST', 500);
}

export function assertValidBindHost(
  host: string,
  options?: { allowLoopback?: boolean; createError?: EnclaveErrorFactory },
): string {
  const err = options?.createError ?? defaultEnclaveErrorFactory;
  const h = host.trim().toLowerCase();
  if (isRoutableIpv4(h)) return h;
  if (options?.allowLoopback && (isLoopbackHost(h) || isLoopbackIpv4(h))) return h;
  throw err(`Invalid bind host "${host}".`, 'INVALID_BIND_HOST', 500);
}

export function validatePrivatePeerUrl(
  rawUrl: string,
  options?: {
    allowLoopback?: boolean;
    label?: string;
    code?: string;
    status?: number;
    createError?: EnclaveErrorFactory;
  },
): string {
  const err = options?.createError ?? defaultEnclaveErrorFactory;
  const label = options?.label ?? 'Peer URL';
  const code = options?.code ?? 'INVALID_PEER_URL';
  const status = options?.status ?? 500;
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw err(`Invalid ${label}.`, code, status);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw err(`${label} must use http:// or https://.`, code, status);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw err(`${label} must not contain credentials, query parameters, or fragments.`, code, status);
  }
  const host = url.hostname.toLowerCase();
  if (!isPrivateIpv4(host) && !(options?.allowLoopback === true && isLoopbackHost(host))) {
    throw err(`${label} host "${host}" must be a private RFC1918 IPv4 address.`, code, status);
  }
  return url.origin;
}

export async function listenEnclaveServer(
  server: HttpServer | HttpsServer,
  opts: {
    host: string;
    port: number;
    privateOnly?: boolean;
    allowLoopback?: boolean;
    createError?: EnclaveErrorFactory;
  },
): Promise<{ host: string; port: number }> {
  const err = opts.createError ?? defaultEnclaveErrorFactory;
  const host = opts.privateOnly
    ? assertPrivateBindHost(opts.host, err)
    : assertValidBindHost(opts.host, { allowLoopback: opts.allowLoopback, createError: err });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw err('Unexpected enclave listen address.', 'INTERNAL_ERROR', 500);
  }
  return { host, port: addr.port };
}

export async function postEnclavePeerJson<T>(
  fetchImpl: typeof fetch,
  peerUrl: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<T | undefined> {
  const res = await fetchImpl(`${peerUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  return (await res.json()) as T;
}

export interface CreateEnclavePeerHttpServerOptions<TReplacementEvidence, TPacket, TSenderEvidence> {
  /** Route prefix for peer endpoints, e.g. `'/kl/v1/peer'` or `'/mi/v1/peer'`. */
  pathPrefix: string;
  /** Returns health snapshot served by `GET /healthz`. */
  getHealth: () => Record<string, unknown>;
  /** Returns whether this node is currently serving as active leader. */
  isServingActive: () => boolean;
  /** Returns current role / epoch / revision metadata for `/notify` responses. */
  getNotifyState: () => { role: string; clusterEpoch: number; stateRevision: number };
  /** Issues a fresh peer handoff challenge (`POST <prefix>/challenge`). */
  issueChallenge: () => Record<string, unknown>;
  /** Verifies replacement evidence and seals peer state (`POST <prefix>/handoff`). */
  handleHandoff: (body: {
    challengeB: string;
    replacementEvidence: TReplacementEvidence;
    senderChallengeB: string;
  }) => Promise<{ packet: TPacket; senderEvidence?: TSenderEvidence }>;
  /** Optional backup wakeup/sync hook invoked on `POST <prefix>/notify`. */
  onPeerNotify?: (options?: EnclavePeerNotifyRequest) => Promise<boolean | void>;
  /** Recognizes domain error instances (with `status` and `code`) for structured HTTP error replies. */
  isDomainError: (err: unknown) => err is Error & { status: number; code: string };
  createError: EnclaveErrorFactory;
  fallbackErrorMessage?: string;
  maxAttestationBodyBytes?: number;
}

/**
 * Shared VPC-only peer-to-peer HA HTTP server (`/healthz`, `/challenge`, `/handoff`, `/notify`)
 * used by both Key Locker (`:8444`) and MCP Front Door (`:9444`).
 */
export function createEnclavePeerHttpServer<TReplacementEvidence, TPacket, TSenderEvidence>(
  options: CreateEnclavePeerHttpServerOptions<TReplacementEvidence, TPacket, TSenderEvidence>,
): HttpServer {
  const maxAttestationBytes = options.maxAttestationBodyBytes ?? DEFAULT_MAX_ATTESTATION_BODY_BYTES;
  const challengePath = `${options.pathPrefix}/challenge`;
  const handoffPath = `${options.pathPrefix}/handoff`;
  const notifyPath = `${options.pathPrefix}/notify`;

  const server = createHttpServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, options.getHealth());
        return;
      }
      if (method === 'POST' && path === challengePath) {
        sendJson(res, 200, options.issueChallenge());
        return;
      }
      if (method === 'POST' && path === handoffPath) {
        const body = await readJsonBody<{
          challengeB: string;
          replacementEvidence: TReplacementEvidence;
          senderChallengeB: string;
        }>(req, maxAttestationBytes, options.createError);
        try {
          decodeBase64Url(body.senderChallengeB ?? '', 32);
        } catch {
          throw options.createError(
            `POST ${handoffPath} requires a 32-byte base64url senderChallengeB for mutual peer attestation.`,
            'INVALID_REQUEST',
            400,
          );
        }
        const result = await options.handleHandoff(body);
        sendJson(res, 200, result);
        return;
      }
      if (method === 'POST' && path === notifyPath) {
        const state = options.getNotifyState();
        if (options.isServingActive()) {
          sendJson(res, 409, {
            ok: false,
            code: 'PEER_ALREADY_ACTIVE',
            clusterEpoch: state.clusterEpoch,
            stateRevision: state.stateRevision,
            error: 'Active leader ignores incoming peer wakeup hints.',
          });
          return;
        }
        let notifyOpts: EnclavePeerNotifyRequest | undefined;
        try {
          const body = await readJsonBody<Record<string, unknown>>(
            req,
            DEFAULT_MAX_NOTIFY_BODY_BYTES,
            options.createError,
          );
          notifyOpts = {
            ...(body.mode === 'sync' || body.mode === 'takeover' ? { mode: body.mode } : {}),
            ...(typeof body.expectedEpoch === 'number' && Number.isFinite(body.expectedEpoch)
              ? { expectedEpoch: body.expectedEpoch }
              : {}),
            ...(typeof body.expectedRevision === 'number' && Number.isFinite(body.expectedRevision)
              ? { expectedRevision: body.expectedRevision }
              : {}),
          };
        } catch {
          // Empty body is valid for standard sync hints.
        }
        const ok = options.onPeerNotify ? await options.onPeerNotify(notifyOpts) : true;
        const postState = options.getNotifyState();
        if (ok === false) {
          sendJson(res, 503, {
            ok: false,
            code: 'PEER_HANDOFF_INCOMPLETE',
            role: postState.role,
            clusterEpoch: postState.clusterEpoch,
            stateRevision: postState.stateRevision,
            error: 'Backup replica could not complete peer sync/handoff.',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          role: postState.role,
          clusterEpoch: postState.clusterEpoch,
          stateRevision: postState.stateRevision,
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (options.isDomainError(err)) {
        sendJson(
          res,
          err.status,
          { ok: false, code: err.code, error: err.message },
          { closeConnection: err.status === 503 && err.code === 'NOT_ACTIVE_LEADER' },
        );
        return;
      }
      sendJson(res, 500, {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: options.fallbackErrorMessage ?? 'Peer request failed.',
      });
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 35_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
