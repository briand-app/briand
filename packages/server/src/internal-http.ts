import type { IncomingMessage, ServerResponse } from 'node:http';

export function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        rejectPromise(new Error(`Request body exceeded ${maxBytes} bytes.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', err => rejectPromise(err));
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
