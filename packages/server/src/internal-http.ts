import type { IncomingMessage, ServerResponse } from 'node:http';

const BLOCKED_COOKIE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** Parses an HTTP `Cookie` header into a decoded key/value map (first value wins per RFC 6265 order). */
export function parseCookieHeader(rawHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (typeof rawHeader !== 'string' || !rawHeader) return cookies;
  for (const part of rawHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || BLOCKED_COOKIE_NAMES.has(name) || Object.hasOwn(cookies, name)) continue;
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
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
      fn();
    };
    const onData = (chunk: Buffer | Uint8Array | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        finish(() => rejectPromise(new Error(`Request body exceeded ${maxBytes} bytes.`)));
        req.destroy();
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      ended = true;
      finish(() => resolvePromise(new Uint8Array(Buffer.concat(chunks, total))));
    };
    const onError = (err: Error) => {
      finish(() => rejectPromise(err));
    };
    const onAborted = () => {
      finish(() => rejectPromise(new Error('Request aborted before body completed.')));
    };
    const onClose = () => {
      if (!ended) {
        finish(() => rejectPromise(new Error('Request closed before body completed.')));
      }
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    if (req.aborted || req.destroyed) {
      onAborted();
    }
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
