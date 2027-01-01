import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { bytesToHex, deriveResponseKeys, encryptChunk, hexToBytes, Identity, PROTOCOL } from 'ehbp';
import {
  AttestationError,
  NetworkError,
  TinfoilError,
  type Fetch,
  type VerificationAttempt,
  type VerificationReport,
  type VerifiedFacts,
} from 'tinfoil';
import type { TinfoilUnderlyingClient } from './tinfoil-ehbp.js';

export interface DecryptedMockRequest {
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly contentType: string;
  readonly bodyBytes: Uint8Array;
  readonly bodyText: string;
  readonly json?: Record<string, unknown>;
}

export interface ObservedProxyHop {
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly rawBodyBytes: Uint8Array;
  readonly rawBodyText: string;
}

export interface ObservedMeteringSettle {
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export interface ObservedMeteringTaskRelease {
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export interface MockEnclaveBehavior {
  /** Override response status/headers/body (return plaintext — harness seals with EHBP). */
  handle: (req: DecryptedMockRequest) => Promise<{
    status?: number;
    contentType?: string;
    body?: string | Uint8Array;
    streamChunks?: readonly (string | Uint8Array)[];
    /** Optional `X-Briand-Meter-Id` header emitted by the simulated blind proxy on 2xx responses. */
    meterId?: string;
    /** Optional delay (ms) between sending 2xx response headers and streaming/ending body (for mid-body abort tests). */
    bodyDelayMs?: number;
    /** Fault injection hooks for negative security tests. */
    redirectTo?: string;
    omitResponseNonce?: boolean;
    corruptResponseNonce?: boolean;
    corruptCiphertextChunkIndex?: number;
    rawUnencryptedErrorBody?: string;
    rawStatusWithoutNonce?: number;
    truncateAfterChunks?: number;
  }>;
  /** Optional custom handler for `POST /v1/metering/settle` (default: 200 `{ ok: true }`). */
  handleSettle?: (req: ObservedMeteringSettle) => Promise<{ status?: number; body?: unknown }>;
  /** Optional custom handler for `POST /v1/metering/task-release` (default: 200 `{ ok: true }`). */
  handleTaskRelease?: (req: ObservedMeteringTaskRelease) => Promise<{ status?: number; body?: unknown }>;
}

/**
 * Local real-EHBP mock enclave + blind proxy HTTP server on `127.0.0.1:0`.
 * Uses genuine `ehbp@0.8.0` HPKE (`X25519` or `MLKEM768-X25519`) so tests prove:
 *   1. The blind proxy hop sees ONLY ciphertext and allowlisted headers.
 *   2. The mock enclave decrypts genuine HPKE frames and seals genuine responses.
 *   3. Fault injection exercises tampered nonce, bad AEAD tag, 302 redirect, and stream cuts.
 */
export class LocalEhbpMockServer {
  readonly server: Server;
  readonly observedProxyHops: ObservedProxyHop[] = [];
  readonly decryptedRequests: DecryptedMockRequest[] = [];
  readonly observedSettles: ObservedMeteringSettle[] = [];
  readonly observedTaskReleases: ObservedMeteringTaskRelease[] = [];
  private identity!: Identity;
  private publicKeyHex = '';
  private kemId = 0x0020;
  private baseUrl = '';
  private behavior: MockEnclaveBehavior;

  private constructor(
    behavior: MockEnclaveBehavior,
    private readonly expectedProxyToken: string,
    private readonly enclaveHost: string,
  ) {
    this.behavior = behavior;
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
  }

  static async start(options: {
    behavior: MockEnclaveBehavior;
    expectedProxyToken?: string;
    enclaveHost?: string;
    kemId?: number;
  }): Promise<LocalEhbpMockServer> {
    const instance = new LocalEhbpMockServer(
      options.behavior,
      options.expectedProxyToken ?? 'worker-proxy-test-token',
      options.enclaveHost ?? 'inference.tinfoil.sh',
    );
    instance.kemId = options.kemId ?? 0x0020;
    instance.identity = await Identity.generate(instance.kemId);
    instance.publicKeyHex = await instance.identity.getPublicKeyHex();
    await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    const addr = instance.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind local EHBP mock server.');
    instance.baseUrl = `http://127.0.0.1:${addr.port}/tinfoil/`;
    return instance;
  }

  get proxyURL(): string {
    return this.baseUrl;
  }

  get host(): string {
    return this.enclaveHost;
  }

  get hpkePublicKeyHex(): string {
    return this.publicKeyHex;
  }

  setBehavior(behavior: MockEnclaveBehavior): void {
    this.behavior = behavior;
  }

  resetObservations(): void {
    this.observedProxyHops.length = 0;
    this.decryptedRequests.length = 0;
    this.observedSettles.length = 0;
    this.observedTaskReleases.length = 0;
  }

  /** Rotates the mock enclave's HPKE keypair (simulating an enclave key rotation). */
  async rotateKey(): Promise<void> {
    this.identity = await Identity.generate(this.kemId);
    this.publicKeyHex = await this.identity.getPublicKeyHex();
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  /** Creates a `TinfoilUnderlyingClient` backed by real `ehbp` `Identity.fromPublicKeyHex`. */
  async createUnderlyingClient(options: {
    guardedFetch: Fetch;
    proxyHref: string;
    freshnessExpiresAt?: () => Date;
    codeDigest?: string;
    enclaveHostOverride?: string;
    verificationCheck?: (facts: VerifiedFacts) => Promise<void>;
    failVerificationWith?: Error;
    onClosed?: () => void;
  }): Promise<TinfoilUnderlyingClient> {
    let clientIdentity = await Identity.fromPublicKeyHex(this.publicKeyHex);
    const enclave = options.enclaveHostOverride ?? this.enclaveHost;
    let closed = false;
    let lastAttempt: VerificationAttempt | undefined;
    let currentReport: VerificationReport | undefined;

    const makeReport = (): VerificationReport => {
      const expiresAt = options.freshnessExpiresAt ? options.freshnessExpiresAt() : new Date(Date.now() + 3600_000);
      const facts = {
        codeDigest: options.codeDigest ?? 'sha256:0123456789abcdef',
        freshnessExpiresAt: expiresAt,
        hpkePublicKey: this.publicKeyHex,
      } as unknown as VerifiedFacts;
      return {
        verifiedFacts: facts,
        steps: [],
        metadata: { host: enclave },
      } as unknown as VerificationReport;
    };

    const verifyAndMaybeRefresh = async (forceRefresh = false) => {
      if (closed) throw new AttestationError('client closed');
      if (options.failVerificationWith) {
        const err =
          options.failVerificationWith instanceof AttestationError
            ? options.failVerificationWith
            : new AttestationError(options.failVerificationWith.message, { cause: options.failVerificationWith });
        lastAttempt = { error: err };
        currentReport = undefined;
        throw err;
      }
      const report = makeReport();
      if (options.verificationCheck && report.verifiedFacts) {
        await options.verificationCheck(report.verifiedFacts);
      }
      if (forceRefresh) {
        clientIdentity = await Identity.fromPublicKeyHex(this.publicKeyHex);
      }
      currentReport = report;
      lastAttempt = { report };
      return report;
    };

    const sendOnce = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, { ...init, duplex: 'half' } as RequestInit);
      const headers = new Headers(request.headers);
      headers.set('X-Tinfoil-Enclave-Url', `https://${enclave}`);
      const reqWithEnclave = new Request(request.url, {
        method: request.method,
        headers,
        body: request.body,
        redirect: 'manual',
        signal: request.signal,
        duplex: 'half',
      } as RequestInit);
      const sealed = await clientIdentity.encryptRequestWithContext(reqWithEnclave, undefined, { memoryOnly: true });
      const deliver = async (req: Request): Promise<Response> => {
        try {
          return await options.guardedFetch(req);
        } catch (err) {
          if (err instanceof TinfoilError || reqWithEnclave.signal.aborted) throw err;
          throw new NetworkError(err instanceof Error ? err.message : String(err), { cause: err });
        }
      };
      if (!sealed.context) {
        return deliver(sealed.request);
      }
      const response = await deliver(sealed.request);
      if (
        response.status === 422 &&
        (response.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ===
          PROTOCOL.PROBLEM_JSON_MEDIA_TYPE
      ) {
        const parsed = (await response
          .clone()
          .json()
          .catch(() => null)) as { type?: unknown } | null;
        if (parsed?.type === PROTOCOL.KEY_CONFIG_PROBLEM_TYPE) {
          await response.body?.cancel().catch(() => {});
          throw Object.assign(new AttestationError('key configuration mismatch'), { keyConfigMismatch: true });
        }
      }
      if (response.status >= 400 && !response.headers.has(PROTOCOL.RESPONSE_NONCE_HEADER)) {
        return response;
      }
      if (!response.headers.has(PROTOCOL.RESPONSE_NONCE_HEADER)) {
        await response.body?.cancel().catch(() => {});
        throw new AttestationError(`sealed exchange answered without the ${PROTOCOL.RESPONSE_NONCE_HEADER} header`);
      }
      try {
        return await clientIdentity.decryptResponseWithContext(response, sealed.context);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw new AttestationError('failed to open sealed response', { cause: error });
      }
    };

    const sealedFetch: Fetch = async (input, init) => {
      await verifyAndMaybeRefresh(false);
      try {
        return await sendOnce(input, init);
      } catch (err) {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (err instanceof AttestationError && (err as { keyConfigMismatch?: boolean }).keyConfigMismatch) {
          if (signal?.aborted) throw signal.reason;
          await verifyAndMaybeRefresh(true);
          return sendOnce(input, init);
        }
        throw err;
      }
    };

    return {
      fetch: sealedFetch,
      baseURL: options.proxyHref,
      enclave,
      ensureVerified: () => verifyAndMaybeRefresh(false),
      currentVerification: () => currentReport,
      lastVerificationAttempt: () => lastAttempt,
      close: async () => {
        closed = true;
        currentReport = undefined;
        options.onClosed?.();
      },
    };
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawChunks: Buffer[] = [];
    for await (const chunk of req) {
      rawChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBodyBytes = new Uint8Array(Buffer.concat(rawChunks));
    const observedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) observedHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
    }
    const urlPath = (req.url ?? '/').replace(/^\/tinfoil/, '');

    // Plain JSON metering control endpoints (`POST /v1/metering/settle` & `POST /v1/metering/task-release`).
    if (urlPath === '/v1/metering/settle' || urlPath === '/v1/metering/task-release') {
      if (observedHeaders.authorization !== `Bearer ${this.expectedProxyToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let parsedBody: Record<string, unknown> = {};
      try {
        parsedBody = JSON.parse(Buffer.from(rawBodyBytes).toString('utf8')) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
      const entry = { headers: observedHeaders, body: parsedBody };
      if (urlPath === '/v1/metering/settle') {
        this.observedSettles.push(entry);
        const custom = this.behavior.handleSettle ? await this.behavior.handleSettle(entry) : undefined;
        res.writeHead(custom?.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(custom?.body ?? { ok: true }));
      } else {
        this.observedTaskReleases.push(entry);
        const custom = this.behavior.handleTaskRelease ? await this.behavior.handleTaskRelease(entry) : undefined;
        res.writeHead(custom?.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(custom?.body ?? { ok: true }));
      }
      return;
    }

    this.observedProxyHops.push({
      path: urlPath,
      method: req.method ?? 'GET',
      headers: observedHeaders,
      rawBodyBytes,
      rawBodyText: Buffer.from(rawBodyBytes).toString('utf8'),
    });

    // Blind proxy token check (rejects unauthenticated requests before reaching enclave).
    if (observedHeaders.authorization !== `Bearer ${this.expectedProxyToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const encHex = observedHeaders[PROTOCOL.ENCAPSULATED_KEY_HEADER.toLowerCase()];
    if (!encHex) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing Ehbp-Encapsulated-Key' }));
      return;
    }

    // Real HPKE decrypt inside the simulated enclave. A rotated key fails to open the old
    // encapsulation and responds with RFC 9457 422 `urn:ietf:params:ehbp:error:key-config`.
    const requestEnc = hexToBytes(encHex);
    const suite = (this.identity as unknown as { suite: any }).suite;
    let recipientCtx: any;
    let plaintextBytes: Uint8Array;
    try {
      recipientCtx = await suite.SetupRecipient(this.identity.getPrivateKey(), requestEnc, {
        info: new TextEncoder().encode('ehbp request'),
      });
      plaintextBytes = await decryptFramedRequest(recipientCtx, rawBodyBytes);
    } catch {
      res.writeHead(422, { 'Content-Type': PROTOCOL.PROBLEM_JSON_MEDIA_TYPE });
      res.end(
        JSON.stringify({
          type: PROTOCOL.KEY_CONFIG_PROBLEM_TYPE,
          title: 'Key configuration mismatch',
          status: 422,
        }),
      );
      return;
    }
    const plaintextText = new TextDecoder().decode(plaintextBytes);
    let parsedJson: Record<string, unknown> | undefined;
    const contentType = observedHeaders['content-type'] ?? '';
    if (contentType.includes('application/json')) {
      try {
        parsedJson = JSON.parse(plaintextText) as Record<string, unknown>;
      } catch {
        parsedJson = undefined;
      }
    }

    const decryptedReq: DecryptedMockRequest = {
      path: urlPath,
      method: req.method ?? 'POST',
      headers: req.headers,
      contentType,
      bodyBytes: plaintextBytes,
      bodyText: plaintextText,
      ...(parsedJson ? { json: parsedJson } : {}),
    };
    this.decryptedRequests.push(decryptedReq);

    const reply = await this.behavior.handle(decryptedReq);
    if (reply.redirectTo) {
      res.writeHead(302, { Location: reply.redirectTo });
      res.end();
      return;
    }
    if (reply.rawStatusWithoutNonce !== undefined) {
      res.writeHead(reply.rawStatusWithoutNonce, { 'Content-Type': reply.contentType ?? 'application/json' });
      res.end(reply.rawUnencryptedErrorBody ?? '{}');
      return;
    }

    const status = reply.status ?? 200;
    const exportedSecret = new Uint8Array(await recipientCtx.Export(new TextEncoder().encode('ehbp response'), 32));
    const responseNonce = randomBytes(32);
    const km = await deriveResponseKeys(exportedSecret, requestEnc, responseNonce);

    const headers: Record<string, string> = {
      'Content-Type': reply.contentType ?? (reply.streamChunks ? 'text/event-stream' : 'application/json'),
    };
    if (!reply.omitResponseNonce) {
      headers[PROTOCOL.RESPONSE_NONCE_HEADER] = reply.corruptResponseNonce
        ? bytesToHex(randomBytes(32))
        : bytesToHex(responseNonce);
    }
    if (reply.meterId && status >= 200 && status < 300) {
      headers['X-Briand-Meter-Id'] = reply.meterId;
    }
    res.writeHead(status, headers);
    if (reply.bodyDelayMs && reply.bodyDelayMs > 0) {
      res.flushHeaders();
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, reply.bodyDelayMs);
        t.unref?.();
        req.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (req.destroyed || res.destroyed) return;
    }

    const chunks: Uint8Array[] = reply.streamChunks
      ? reply.streamChunks.map(c => (typeof c === 'string' ? new TextEncoder().encode(c) : c))
      : [
          reply.body === undefined
            ? new Uint8Array(0)
            : typeof reply.body === 'string'
              ? new TextEncoder().encode(reply.body)
              : reply.body,
        ];

    const limit = reply.truncateAfterChunks ?? chunks.length;
    for (let i = 0; i < Math.min(chunks.length, limit); i += 1) {
      const ct = await encryptChunk(km, i, chunks[i]!);
      if (reply.corruptCiphertextChunkIndex === i) {
        ct[ct.length - 1]! ^= 0xff;
      }
      const frame = new Uint8Array(4 + ct.length);
      new DataView(frame.buffer).setUint32(0, ct.length, false);
      frame.set(ct, 4);
      res.write(frame);
    }
    res.end();
  }
}

async function decryptFramedRequest(recipientCtx: any, framed: Uint8Array): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const view = new DataView(framed.buffer, framed.byteOffset, framed.byteLength);
  let offset = 0;
  while (offset < framed.byteLength) {
    const len = view.getUint32(offset, false);
    offset += 4;
    const ct = framed.subarray(offset, offset + len);
    offset += len;
    const pt = new Uint8Array(await recipientCtx.Open(ct));
    parts.push(pt);
  }
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}
