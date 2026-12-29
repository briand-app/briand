import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { KeyLockerService } from './service.js';
import { KeyLockerError, type ChallengePurpose } from './types.js';

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
/** Bundle endpoint stays tightly bounded (canonical bundle is further capped at 768 KiB). */
const MAX_BUNDLE_BODY_BYTES = 1024 * 1024;
/** Wake and peer-handoff endpoints carry full TDX quotes, ~262 KiB CCEL logs, PCS collateral, and Rekor proofs. */
const MAX_ATTESTATION_BODY_BYTES = 1024 * 1024;
export const DEFAULT_KEY_LOCKER_BIND_HOST = '127.0.0.1';

export interface KeyLockerHttpServerOptions {
  /** Required caller bearer secret (>= 16 chars) protecting all `/kl/v1/*` endpoints. */
  authToken: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new KeyLockerError('Request body too large.', 'PAYLOAD_TOO_LARGE', 413);
    }
    chunks.push(buf);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new KeyLockerError('Malformed JSON request body.', 'INVALID_JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KeyLockerError('JSON request body must be an object.', 'INVALID_JSON', 400);
  }
  return parsed as T;
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.byteLength !== expected.byteLength || provided.byteLength === 0) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Ensures the Key Locker server binds strictly to loopback or an RFC1918 private VPC address
 * (never `0.0.0.0`, `::`, or a public IP).
 */
export function assertPrivateBindHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === '127.0.0.1' || h === '::1' || h === 'localhost') return h;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return h;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return h;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return h;
  }
  throw new KeyLockerError(
    `Key Locker must bind to a loopback or private RFC1918 address, got "${host}".`,
    'INVALID_BIND_HOST',
    500,
  );
}

/**
 * Minimal HTTP control plane for the GCP Intel TDX Key Locker VM.
 * - Fails closed (`401`/`503`) unless verified bearer caller auth is supplied.
 * - Logs zero plaintext credentials, owner DIDs, or request bodies.
 */
export function createKeyLockerHttpServer(service: KeyLockerService, options: KeyLockerHttpServerOptions): Server {
  const authToken = options?.authToken;
  if (typeof authToken !== 'string' || authToken.length < 16) {
    throw new KeyLockerError('Key Locker authToken must be at least 16 characters.', 'INVALID_AUTH_CONFIG', 500);
  }
  return createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          zone: service.zone,
          role: service.getRole(),
          activeKeyVersion: service.getActiveKeyVersion(),
        });
        return;
      }
      if (!isAuthorized(req, authToken)) {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized.' });
        return;
      }
      if (method === 'POST' && path === '/kl/v1/challenge') {
        const body = await readJsonBody<{ purpose: ChallengePurpose }>(req);
        if (body?.purpose !== 'wake' && body?.purpose !== 'peer_handoff') {
          throw new KeyLockerError('Invalid challenge purpose.', 'INVALID_REQUEST', 400);
        }
        sendJson(res, 200, service.issueChallenge(body.purpose));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/bundle') {
        const body = await readJsonBody<{
          bundle: Parameters<KeyLockerService['putBundle']>[0];
          interactiveDelegateDid: string;
        }>(req, MAX_BUNDLE_BODY_BYTES);
        if (typeof body.interactiveDelegateDid !== 'string' || !body.interactiveDelegateDid.trim().startsWith('did:')) {
          throw new KeyLockerError(
            'POST /kl/v1/bundle requires { bundle, interactiveDelegateDid } with a valid DID.',
            'INVALID_REQUEST',
            400,
          );
        }
        sendJson(
          res,
          200,
          await service.putBundle(body.bundle, { interactiveDelegateDid: body.interactiveDelegateDid }),
        );
        return;
      }
      if (method === 'POST' && path === '/kl/v1/opt-out') {
        const body = await readJsonBody<{ ownerDid: string; optOut: boolean }>(req);
        sendJson(res, 200, await service.setZeroStorageOptOut(body.ownerDid, Boolean(body.optOut)));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/wake') {
        const body = await readJsonBody<Parameters<KeyLockerService['wakeUnwrap']>[0]>(req, MAX_ATTESTATION_BODY_BYTES);
        sendJson(res, 200, await service.wakeUnwrap(body));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/lease/renew') {
        const body = await readJsonBody<Parameters<KeyLockerService['renewLease']>[0]>(req);
        sendJson(res, 200, await service.renewLease(body));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/lease/release') {
        const body = await readJsonBody<Parameters<KeyLockerService['releaseLease']>[0]>(req);
        sendJson(res, 200, await service.releaseLease(body));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/purge') {
        const body = await readJsonBody<{ ownerDid: string; shredNow?: boolean; grantGeneration?: number }>(req);
        sendJson(res, 200, await service.purgeOwner(body.ownerDid, body));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/rotate') {
        sendJson(res, 200, await service.rotateWrappingKey());
        return;
      }
      if (method === 'POST' && path === '/kl/v1/peer/handoff') {
        const body = await readJsonBody<{
          challengeB: string;
          replacementEvidence: Parameters<KeyLockerService['preparePeerHandoff']>[0];
        }>(req, MAX_ATTESTATION_BODY_BYTES);
        sendJson(res, 200, await service.preparePeerHandoff(body.replacementEvidence, body.challengeB));
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      if (err instanceof KeyLockerError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
        return;
      }
      sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: 'Key Locker request failed.' });
    }
  });
}

export async function listenKeyLockerServer(
  server: Server,
  options: { host?: string; port?: number } = {},
): Promise<{ host: string; port: number }> {
  const host = assertPrivateBindHost(options.host ?? DEFAULT_KEY_LOCKER_BIND_HOST);
  const port = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new KeyLockerError('Unexpected Key Locker listen address.', 'INTERNAL_ERROR', 500);
  }
  return { host, port: addr.port };
}
