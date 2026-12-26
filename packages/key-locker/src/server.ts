import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { KeyLockerService } from './service.js';
import { KeyLockerError } from './types.js';

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new KeyLockerError('Request body too large.', 'PAYLOAD_TOO_LARGE', 413);
    }
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

/**
 * Minimal HTTP control plane for the GCP Intel TDX Key Locker VM.
 * Logs zero plaintext credentials, owner DIDs, or request bodies.
 */
export function createKeyLockerHttpServer(service: KeyLockerService): Server {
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
      if (method === 'POST' && path === '/kl/v1/bundle') {
        const body = await readJsonBody<Parameters<KeyLockerService['putBundle']>[0]>(req);
        sendJson(res, 200, await service.putBundle(body));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/opt-out') {
        const body = await readJsonBody<{ ownerDid: string; optOut: boolean }>(req);
        sendJson(res, 200, await service.setZeroStorageOptOut(body.ownerDid, Boolean(body.optOut)));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/wake') {
        const body = await readJsonBody<Parameters<KeyLockerService['wakeUnwrap']>[0]>(req);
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
        const body = await readJsonBody<{ replacementEvidence: Parameters<KeyLockerService['preparePeerHandoff']>[0] }>(
          req,
        );
        sendJson(res, 200, await service.preparePeerHandoff(body.replacementEvidence));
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
