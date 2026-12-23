import type { IncomingMessage, ServerResponse } from 'node:http';

const BLOCKED_COOKIE = /^(?:__proto__|constructor|prototype)$/;

/** Parses an HTTP `Cookie` header into a decoded key/value map (first value wins per RFC 6265 order). */
export function parseCookieHeader(rawHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (typeof rawHeader !== 'string' || !rawHeader) return cookies;
  for (const part of rawHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || BLOCKED_COOKIE.test(name) || Object.hasOwn(cookies, name)) continue;
    const rawValue = part.slice(idx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let ended = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      req.off('data', onData).off('end', onEnd).off('error', finish).off('aborted', onAbort).off('close', onClose);
      err ? rejectPromise(err) : resolvePromise(new Uint8Array(Buffer.concat(chunks, total)));
    };
    const onData = (chunk: Buffer | Uint8Array | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((total += buf.byteLength) > maxBytes) {
        finish(new Error(`Request body exceeded ${maxBytes} bytes.`));
        req.destroy();
      } else chunks.push(buf);
    };
    const onEnd = () => {
      ended = true;
      finish();
    };
    const onAbort = () => finish(new Error('Request aborted before body completed.'));
    const onClose = () => !ended && finish(new Error('Request closed before body completed.'));
    req.on('data', onData).on('end', onEnd).on('error', finish).on('aborted', onAbort).on('close', onClose);
    if (req.aborted || req.destroyed) onAbort();
  });
}

export function sendJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
  });
  res.end(payload);
}
