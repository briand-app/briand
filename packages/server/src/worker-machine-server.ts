import { errorOrigin, transportReasons } from './error-origin.js';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  BoundedJtiReplayCache,
  sha256BodyHex,
  verifySplitPlaneAssertion,
  type GatewayToMachineClaims,
} from '@briand/shared/split-plane-auth';
import type { SealedMachineDelegatedSessionEnvelope } from '@briand/shared/capability-contract';
import type { MachineDelegatedReadOperation } from './mcp/delegated-dwn-store.js';
import { MemoryMcpError } from './mcp/mcp-server.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BackgroundDwnError } from './background-dwn-store.js';
import { MicroAppBuildError } from './microapp-artifacts.js';
import { MAX_APP_BUILD_BYTES, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { MachineJevViolationError, WorkerMachineRuntime } from './worker-machine-runtime.js';
import { WorkerSandboxSecurityError } from './worker-sandbox.js';

const MAX_MACHINE_REQ_BYTES = 524_288; // 512 KiB
const MAX_BACKGROUND_DATA_REQ_BYTES = 18 * 1024 * 1024; // 18 MiB (supports base64 binary attachments)

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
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

function sendJsonResponse(res: ServerResponse, status: number, bodyObj: unknown): void {
  const payload = JSON.stringify(bodyObj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
  });
  res.end(payload);
}

export interface WorkerMachineServerOptions {
  machineId: string;
  ownerDid: string;
  gatewayPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  runtime: WorkerMachineRuntime;
  host?: string;
  port?: number;
}

/**
 * Internal HTTP server running inside a single-tenant Per-User Isolated Worker Machine.
 * Authenticates EVERY `/internal/worker/*` request via Ed25519 `GatewayToMachineClaims`
 * (`expectedOwnerDid`, `expectedAud: machineId`, `expectedMethod`, `expectedPath`,
 * `expectedBodySha256`, and `BoundedJtiReplayCache`).
 */
export class WorkerMachineServer {
  readonly machineId: string;
  readonly ownerDid: string;
  readonly runtime: WorkerMachineRuntime;
  private readonly gatewayPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  private readonly replayCache = new BoundedJtiReplayCache(10_000);
  private readonly host: string;
  private readonly port: number;
  private server?: HttpServer;
  private boundBaseUrl?: string;

  constructor(options: WorkerMachineServerOptions) {
    this.machineId = options.machineId;
    this.ownerDid = options.ownerDid;
    this.gatewayPublicKeyJwk = options.gatewayPublicKeyJwk;
    this.runtime = options.runtime;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
  }

  async start(): Promise<string> {
    if (this.boundBaseUrl && this.server) return this.boundBaseUrl;
    const srv = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      srv.once('error', rejectListen);
      srv.listen(this.port, this.host, () => {
        srv.off('error', rejectListen);
        resolveListen();
      });
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind WorkerMachineServer TCP address.');
    }
    const connectHost = this.host === '0.0.0.0' || this.host === '::' ? '127.0.0.1' : this.host;
    this.server = srv;
    this.boundBaseUrl = `http://${connectHost}:${addr.port}`;
    return this.boundBaseUrl;
  }

  getBaseUrl(): string | undefined {
    return this.boundBaseUrl;
  }

  isListening(): boolean {
    return Boolean(this.server && this.server.listening);
  }

  async close(): Promise<void> {
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      this.boundBaseUrl = undefined;
      srv.closeAllConnections?.();
      await new Promise<void>(res => srv.close(() => res()));
    }
    await this.runtime.close();
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const reqPath = rawUrl.split('?')[0];
    const method = (req.method ?? 'GET').toUpperCase();

    if (!reqPath.startsWith('/internal/worker/')) {
      sendJsonResponse(res, 404, { ok: false, error: 'Not found.' });
      return;
    }

    let rawBytes: Uint8Array;
    try {
      const isAppBuild = method === 'POST' && reqPath === '/internal/worker/background/apps/build';
      const isBackgroundData = method === 'POST' && reqPath === '/internal/worker/background/data';
      rawBytes = await readRawBody(
        req,
        isAppBuild ? MAX_APP_BUILD_BYTES : isBackgroundData ? MAX_BACKGROUND_DATA_REQ_BYTES : MAX_MACHINE_REQ_BYTES,
      );
    } catch (err) {
      sendJsonResponse(res, 413, { ok: false, error: err instanceof Error ? err.message : 'Payload too large.' });
      return;
    }

    const bodySha256 = await sha256BodyHex(rawBytes);
    const authHeader = req.headers.authorization ?? '';
    const altHeader = req.headers['x-enbox-split-plane-assertion'];
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : Array.isArray(altHeader)
        ? altHeader[0]
        : (altHeader ?? '');

    const verification = await verifySplitPlaneAssertion<GatewayToMachineClaims>(token, {
      purpose: 'enbox-gateway-to-machine-v1',
      trustedPublicKeyJwk: this.gatewayPublicKeyJwk,
      expectedIss: 'enbox-gateway',
      expectedAud: this.machineId,
      expectedOwnerDid: this.ownerDid,
      expectedMethod: method,
      expectedPath: reqPath,
      expectedBodySha256: bodySha256,
      replayCache: this.replayCache,
    });

    if (!verification.valid) {
      sendJsonResponse(res, 403, {
        ok: false,
        error: `Split-plane machine authentication rejected: ${verification.reason}`,
        code: 'SPLIT_PLANE_FORBIDDEN',
      });
      return;
    }

    const parseBody = <T = Record<string, unknown>>(): T => {
      if (rawBytes.byteLength === 0) return {} as T;
      return JSON.parse(new TextDecoder().decode(rawBytes)) as T;
    };

    try {
      // GET /internal/worker/healthz
      if (method === 'GET' && reqPath === '/internal/worker/healthz') {
        const parsedQuery = new URL(rawUrl, 'http://127.0.0.1');
        const nonce = parsedQuery.searchParams.get('nonce') ?? undefined;
        const [pubKeys, enclaveAttestation] = await Promise.all([
          this.runtime.getPublicKeys(),
          this.runtime.getEnclaveAttestation({ nonce }),
        ]);
        sendJsonResponse(res, 200, {
          ok: true,
          machineId: this.machineId,
          ownerDid: this.ownerDid,
          enclavePublicKeyJwk: pubKeys.enclavePublicKeyJwk,
          coordinatorPublicKeyJwk: pubKeys.coordinatorPublicKeyJwk,
          enclaveAttestation,
        });
        return;
      }

      // GET /internal/worker/slots
      if (method === 'GET' && reqPath === '/internal/worker/slots') {
        sendJsonResponse(res, 200, {
          ok: true,
          slots: this.runtime.listSlots(),
        });
        return;
      }

      // GET /internal/worker/slots/:slotIndex
      const slotGetMatch = /^\/internal\/worker\/slots\/(\d+)$/.exec(reqPath);
      if (method === 'GET' && slotGetMatch) {
        const slotIndex = Number(slotGetMatch[1]);
        const node = this.runtime.getSlot(slotIndex);
        sendJsonResponse(res, 200, { ok: true, node });
        return;
      }

      // POST /internal/worker/dwn/delegated-session
      if (method === 'POST' && reqPath === '/internal/worker/dwn/delegated-session') {
        const body = parseBody<{
          contextId: string;
          grantGeneration: number;
          allowedProtocols: string[];
          envelope: SealedMachineDelegatedSessionEnvelope;
        }>();
        const stored = await this.runtime.storeDelegatedReadSession(body);
        sendJsonResponse(res, 200, stored);
        return;
      }

      // DELETE /internal/worker/dwn/delegated-session
      if (method === 'DELETE' && reqPath === '/internal/worker/dwn/delegated-session') {
        const body = parseBody<{ contextId: string }>();
        const evicted = await this.runtime.evictDelegatedReadSession(body.contextId);
        sendJsonResponse(res, 200, evicted);
        return;
      }

      // POST /internal/worker/dwn/delegated-read
      if (method === 'POST' && reqPath === '/internal/worker/background/data') {
        const body = parseBody<{ request: BackgroundDataOperation; expiresAt: number }>();
        // Durations only, so the gateway can say where a slow operation spent its time.
        const timing: { sessionMs?: number } = {},
          received = Date.now();
        const result = await this.runtime.executeBackgroundData(body.request, body.expiresAt, timing);
        sendJsonResponse(res, 200, {
          ok: true,
          result,
          timing: { workerMs: Date.now() - received, sessionMs: timing.sessionMs },
        });
        return;
      }
      if (method === 'POST' && reqPath === '/internal/worker/background/apps/build') {
        const abort = new AbortController();
        res.once('close', () => {
          if (!res.writableEnded) abort.abort();
        });
        const artifact = await this.runtime.appArtifacts.build(parseBody<AppBuildPackage>(), { signal: abort.signal });
        sendJsonResponse(res, 200, { ok: true, artifact });
        return;
      }
      if (method === 'POST' && reqPath === '/internal/worker/background/apps/read') {
        const body = parseBody<{ appId: string; versionId: string }>();
        const artifact = await this.runtime.appArtifacts.read(body.appId, body.versionId);
        sendJsonResponse(res, 200, { ok: true, artifact });
        return;
      }
      if (method === 'POST' && reqPath === '/internal/worker/background/apps/delete') {
        const body = parseBody<{ appId: string }>();
        await this.runtime.appArtifacts.deleteApp(body.appId);
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && reqPath === '/internal/worker/dwn/delegated-read') {
        const body = parseBody<{
          contextId: string;
          grantGeneration: number;
          request: MachineDelegatedReadOperation;
        }>();
        const result = await this.runtime.executeDelegatedRead(body);
        sendJsonResponse(res, 200, { ok: true, result });
        return;
      }

      // POST /internal/worker/proposals/:proposalId/verdict
      const verdictMatch = /^\/internal\/worker\/proposals\/([^/]+)\/verdict$/.exec(reqPath);
      if (method === 'POST' && verdictMatch) {
        const proposalId = decodeURIComponent(verdictMatch[1]);
        const body = parseBody<{
          slotIndex: number;
          verdict: 'accepted' | 'rejected';
          committedRecordId?: string;
          verifiedWorkerSignature?: boolean;
        }>();
        const verdictOut = await this.runtime.recordProposalVerdict({
          slotIndex: body.slotIndex,
          proposalId,
          verdict: body.verdict,
          committedRecordId: body.committedRecordId,
          verifiedWorkerSignature: body.verifiedWorkerSignature,
        });
        sendJsonResponse(res, 200, {
          ok: true,
          proposal: verdictOut.proposal,
          node: verdictOut.node,
        });
        return;
      }

      // POST /internal/worker/purge
      if (method === 'POST' && reqPath === '/internal/worker/purge') {
        const body = parseBody<{ recordIds: string[]; conversationIds?: string[] }>();
        const purgeOut = this.runtime.purgeForgetSet(body);
        sendJsonResponse(res, 200, {
          ok: true,
          ...purgeOut,
        });
        return;
      }

      // POST /internal/worker/prepare-suspend
      if (method === 'POST' && reqPath === '/internal/worker/prepare-suspend') {
        const prepared = await this.runtime.prepareSuspend();
        sendJsonResponse(res, 200, prepared);
        return;
      }

      sendJsonResponse(res, 404, { ok: false, error: `Unknown worker machine route: ${method} ${reqPath}` });
    } catch (error) {
      const node = (error as { node?: unknown })?.node;
      if (error instanceof MachineJevViolationError) {
        sendJsonResponse(res, error.status, {
          ok: false,
          error: error.message,
          errorType: 'JevPolicyViolationError',
          stage: error.stage,
          categories: error.categories,
          ...(node ? { node } : {}),
        });
        return;
      }
      if (
        error instanceof WorkerSandboxSecurityError ||
        error instanceof MemoryMcpError ||
        error instanceof BackgroundDwnError ||
        error instanceof MicroAppBuildError
      ) {
        sendJsonResponse(res, error.status, {
          ok: false,
          error: error.message,
          code: error.code,
          ...(error instanceof MicroAppBuildError && error.verification ? { verification: error.verification } : {}),
          ...(node ? { node } : {}),
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'Worker machine request failed.';
      const status = /not found|No worker is registered/.test(message)
        ? 404
        : ((error as { status?: number })?.status ?? 500);
      const at = errorOrigin(error),
        transport = transportReasons(error);
      sendJsonResponse(res, status >= 400 && status <= 599 ? status : 500, {
        ok: false,
        error: message,
        ...(at ? { at } : {}),
        ...(transport ? { transport } : {}),
        ...(node ? { node } : {}),
      });
    }
  }
}

export { pathToFileURL };
