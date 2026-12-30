import { randomBytes } from 'node:crypto';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { decodeBase64Url } from '../../shared/src/confidential-channel.js';
import {
  deriveMcpTunnelSessionKey,
  importMcpTunnelAesKey,
  openMcpTunnelFrame,
  sealMcpTunnelFrame,
  type McpTunnelChallengeResponse,
  type McpTunnelEnvelope,
  type McpTunnelHandshakeResponse,
  type McpTunnelRequestPayload,
  type McpTunnelResponsePayload,
} from '../../shared/src/confidential-mcp.js';
import { isLoopbackHost, isPrivateIpv4 } from '../../shared/src/oauth-mcp.js';
import { McpIngressError, type McpIngressAttestationVerifier, type McpIngressRefereeClient } from './types.js';

const DEFAULT_WORKER_PORT = 9443;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_WAKE_WAIT_MS = 25_000;
const DEFAULT_BACKOFF_SCHEDULE_MS = [250, 500, 1_000] as const;
const MAX_CACHED_TUNNELS = 2_048;
const MAX_TUNNEL_TTL_MS = 30 * 60_000;
const RETRYABLE_RESOLVE_CODES = new Set(['WORKER_IP_UNAVAILABLE', 'WORKSPACE_STARTING']);

interface CachedWorkerTunnel {
  tunnelId: string;
  aesKey: CryptoKey;
  expiresAtMs: number;
}

export interface WorkerTunnelClientOptions {
  ingressNodeId: string;
  localPrivateKey: CryptoKey;
  localPublicKeyBase64Url: string;
  referee: Pick<McpIngressRefereeClient, 'resolveWorker'>;
  verifier: McpIngressAttestationVerifier;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  workerPort?: number;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  maxWakeWaitMs?: number;
  backoffScheduleMs?: readonly number[];
}

interface ResolvedTarget {
  status: 'active' | 'waking';
  sessionId: string;
  internalIp: string;
  instanceId: string;
  zone: string;
}

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

/**
 * Mutually TDX-attested VPC tunnel client (`mcp-ingress` -> `http://<workerInternalIp>:9443`).
 * - Stores non-extractable AES-GCM `CryptoKey`s (zeroing raw key material immediately on import).
 * - Frames every RPC with a fresh 128-bit `reqId` + `tsMs` bound in AAD (zero sequence-window state).
 * - Guards cache eviction by `expectedTunnelId` so concurrent RPC failures never evict a newer tunnel.
 * - Retries cold wakes (`waking`, `WORKER_IP_UNAVAILABLE`, `WORKSPACE_STARTING`, pre-RPC handshake failures)
 *   without ever re-transmitting an RPC already sent to an `'active'` worker.
 */
export class WorkerTunnelClient {
  private readonly workerPort: number;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxWakeWaitMs: number;
  private readonly backoffScheduleMs: readonly number[];
  private readonly tunnels = new Map<string, CachedWorkerTunnel>();
  private readonly handshakesInFlight = new Map<string, Promise<CachedWorkerTunnel>>();

  constructor(private readonly options: WorkerTunnelClientOptions) {
    this.workerPort = options.workerPort ?? DEFAULT_WORKER_PORT;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.handshakeTimeoutMs = Math.max(1_000, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.maxWakeWaitMs = Math.max(0, options.maxWakeWaitMs ?? DEFAULT_MAX_WAKE_WAIT_MS);
    this.backoffScheduleMs = options.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS;
  }

  private workerUrl(ip: string, path: string): string {
    const clean = ip.trim().toLowerCase();
    if (!isPrivateIpv4(clean) && !(this.options.allowLoopback && isLoopbackHost(clean))) {
      throw new McpIngressError(
        `Worker internalIp "${ip}" is not a private RFC1918 IPv4 address.`,
        'INVALID_WORKER_IP',
        502,
      );
    }
    const host = clean.includes(':') && !clean.startsWith('[') ? `[${clean}]` : clean;
    return `http://${host}:${this.workerPort}${path}`;
  }

  private evictTunnel(cacheKey: string, expectedTunnelId?: string): void {
    const existing = this.tunnels.get(cacheKey);
    if (!existing) return;
    if (expectedTunnelId !== undefined && existing.tunnelId !== expectedTunnelId) return;
    this.tunnels.delete(cacheKey);
  }

  private async establishTunnel(target: ResolvedTarget): Promise<CachedWorkerTunnel> {
    const cacheKey = `${target.sessionId}\0${target.internalIp}`;
    const cached = this.tunnels.get(cacheKey);
    if (cached && this.nowMs() + 5_000 < cached.expiresAtMs) {
      return cached;
    }
    if (cached) this.evictTunnel(cacheKey, cached.tunnelId);
    const inFlight = this.handshakesInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<CachedWorkerTunnel> => {
      const chalUrl = this.workerUrl(target.internalIp, '/internal/mcp/challenge');
      let chalRes: Response;
      try {
        chalRes = await this.fetchImpl(chalUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ ingressNodeId: this.options.ingressNodeId }),
          redirect: 'manual',
          signal: AbortSignal.timeout(this.handshakeTimeoutMs),
        });
      } catch {
        throw new McpIngressError('Worker tunnel listener unreachable during wake.', 'WORKER_WAKING', 503);
      }
      if (chalRes.status === 503) {
        await chalRes.body?.cancel().catch(() => {});
        throw new McpIngressError('Worker tunnel listener is still starting.', 'WORKER_WAKING', 503);
      }
      if (!chalRes.ok) {
        await chalRes.body?.cancel().catch(() => {});
        throw new McpIngressError(`Worker tunnel challenge failed (${chalRes.status}).`, 'WORKER_TUNNEL_ERROR', 502);
      }
      const chal = (await chalRes.json().catch(() => undefined)) as Partial<McpTunnelChallengeResponse> | undefined;
      if (!chal || typeof chal.challengeW !== 'string' || typeof chal.workerPkW !== 'string') {
        throw new McpIngressError('Malformed worker challenge response.', 'INVALID_WORKER_RESPONSE', 502);
      }
      try {
        decodeBase64Url(chal.challengeW, 32);
        decodeBase64Url(chal.workerPkW, 32);
      } catch {
        throw new McpIngressError('Malformed worker challenge keys.', 'INVALID_WORKER_RESPONSE', 502);
      }

      const ingressChallenge = randomBytes(32).toString('base64url');
      const ingressEvidence = await this.options.generateSelfBundle({
        challengeB: chal.challengeW,
        pkB: chal.workerPkW,
        sessionId: this.options.ingressNodeId,
      });

      const hsUrl = this.workerUrl(target.internalIp, '/internal/mcp/handshake');
      let hsRes: Response;
      try {
        hsRes = await this.fetchImpl(hsUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            challengeW: chal.challengeW,
            ingressNodeId: this.options.ingressNodeId,
            ingressChallenge,
            ingressEvidence,
            pkIngress: this.options.localPublicKeyBase64Url,
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(this.handshakeTimeoutMs),
        });
      } catch {
        throw new McpIngressError('Worker handshake unreachable during wake.', 'WORKER_WAKING', 503);
      }
      if (hsRes.status === 503) {
        await hsRes.body?.cancel().catch(() => {});
        throw new McpIngressError('Worker handshake still activating.', 'WORKER_WAKING', 503);
      }
      if (!hsRes.ok) {
        await hsRes.body?.cancel().catch(() => {});
        throw new McpIngressError(`Worker tunnel handshake failed (${hsRes.status}).`, 'WORKER_TUNNEL_ERROR', 502);
      }
      const hs = (await hsRes.json().catch(() => undefined)) as Partial<McpTunnelHandshakeResponse> | undefined;
      const now = this.nowMs();
      if (
        !hs ||
        typeof hs.tunnelId !== 'string' ||
        !hs.tunnelId ||
        typeof hs.expiresAtMs !== 'number' ||
        !Number.isFinite(hs.expiresAtMs) ||
        hs.expiresAtMs <= now ||
        !hs.workerEvidence ||
        hs.workerEvidence.pkW !== chal.workerPkW
      ) {
        throw new McpIngressError('Malformed worker handshake response.', 'INVALID_WORKER_RESPONSE', 502);
      }

      const check = await this.options.verifier.verify({
        bundle: hs.workerEvidence,
        expectedRole: 'worker',
        expectedChallengeB: ingressChallenge,
        expectedSessionId: target.sessionId,
        expectedInstanceId: target.instanceId,
        expectedZone: target.zone,
        referenceTimeSeconds: Math.floor(now / 1000),
        requireRekorCoolingOff: false,
      });
      if (!check.ok) {
        throw new McpIngressError(
          check.reason ?? 'Worker TDX attestation failed during :9443 tunnel handshake.',
          check.code ?? 'WORKER_ATTESTATION_FAILED',
          502,
        );
      }

      let aesKey: CryptoKey;
      try {
        const rawKey = await deriveMcpTunnelSessionKey({
          localPrivateKey: this.options.localPrivateKey,
          peerPublicKey: chal.workerPkW,
          ingressChallenge,
          challengeW: chal.challengeW,
          tunnelId: hs.tunnelId,
          workerSessionId: target.sessionId,
          ingressNodeId: this.options.ingressNodeId,
        });
        aesKey = await importMcpTunnelAesKey(rawKey);
      } catch {
        throw new McpIngressError('Failed to derive worker tunnel session key.', 'INVALID_WORKER_RESPONSE', 502);
      }
      if (this.tunnels.size >= MAX_CACHED_TUNNELS) {
        const oldest = this.tunnels.keys().next().value;
        if (oldest) this.tunnels.delete(oldest);
      }
      const entry: CachedWorkerTunnel = {
        tunnelId: hs.tunnelId,
        aesKey,
        expiresAtMs: Math.min(hs.expiresAtMs, now + MAX_TUNNEL_TTL_MS),
      };
      this.tunnels.set(cacheKey, entry);
      return entry;
    })().finally(() => {
      this.handshakesInFlight.delete(cacheKey);
    });

    this.handshakesInFlight.set(cacheKey, promise);
    return promise;
  }

  private async invokeRpcOnce(
    target: ResolvedTarget,
    payload: McpTunnelRequestPayload,
  ): Promise<McpTunnelResponsePayload> {
    const cacheKey = `${target.sessionId}\0${target.internalIp}`;
    for (let rehandshake = 0; rehandshake < 2; rehandshake += 1) {
      const tunnel = await this.establishTunnel(target);
      const reqId = randomBytes(16).toString('base64url');
      const tsMs = this.nowMs();
      const reqEnv = await sealMcpTunnelFrame(tunnel.aesKey, {
        tunnelId: tunnel.tunnelId,
        reqId,
        tsMs,
        direction: 'req',
        payload,
      });
      const rpcUrl = this.workerUrl(target.internalIp, '/internal/mcp/rpc');
      let res: Response;
      try {
        res = await this.fetchImpl(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(reqEnv),
          redirect: 'manual',
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch {
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        // Never retry an already-transmitted RPC (an unready worker returns explicit HTTP 503).
        throw new McpIngressError('Worker RPC transport failed.', 'WORKER_RPC_TRANSPORT_FAILED', 502);
      }
      if ((res.status === 401 || res.status === 404 || res.status === 410) && rehandshake === 0) {
        await res.body?.cancel().catch(() => {});
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        continue;
      }
      if (res.status === 413) {
        await res.body?.cancel().catch(() => {});
        throw new McpIngressError('MCP request payload exceeds maximum size.', 'PAYLOAD_TOO_LARGE', 413);
      }
      if (res.status === 503) {
        await res.body?.cancel().catch(() => {});
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        throw new McpIngressError('Worker is waking or temporarily unavailable.', 'WORKER_WAKING', 503);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        throw new McpIngressError(`Worker MCP RPC failed (${res.status}).`, 'WORKER_RPC_FAILED', 502);
      }
      const resEnv = (await res.json().catch(() => undefined)) as McpTunnelEnvelope | undefined;
      if (!resEnv || typeof resEnv !== 'object') {
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        throw new McpIngressError('Malformed worker MCP RPC response.', 'INVALID_WORKER_RESPONSE', 502);
      }
      let opened: McpTunnelResponsePayload;
      try {
        opened = await openMcpTunnelFrame<McpTunnelResponsePayload>(tunnel.aesKey, resEnv, {
          tunnelId: tunnel.tunnelId,
          reqId,
          tsMs,
          direction: 'res',
        });
      } catch {
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        throw new McpIngressError('Worker tunnel response authentication failed.', 'WORKER_TUNNEL_AUTH_FAILED', 502);
      }
      if (opened.requestId !== payload.requestId) {
        this.evictTunnel(cacheKey, tunnel.tunnelId);
        throw new McpIngressError('Worker tunnel response requestId mismatch.', 'WORKER_TUNNEL_MISMATCH', 502);
      }
      return opened;
    }
    throw new McpIngressError('Worker tunnel session could not be re-established.', 'WORKER_TUNNEL_ERROR', 502);
  }

  /** Resolves the workspace worker via `private-api` and executes an encrypted MCP RPC over `:9443`. */
  async sendMcpRpc(input: {
    workspaceId: string;
    accountId: string;
    payload: McpTunnelRequestPayload;
  }): Promise<McpTunnelResponsePayload> {
    const startMs = this.nowMs();
    let attempt = 0;
    const canRetry = () => this.nowMs() - startMs < this.maxWakeWaitMs;
    const waitBackoff = async () => {
      const delay = this.backoffScheduleMs[Math.min(attempt, this.backoffScheduleMs.length - 1)] ?? 1_000;
      attempt += 1;
      if (delay > 0) await sleep(delay);
    };

    let lockedTarget: ResolvedTarget | undefined;
    for (;;) {
      let target = lockedTarget;
      if (!target) {
        const resolved = await this.options.referee.resolveWorker({
          workspaceId: input.workspaceId,
          accountId: input.accountId,
        });
        if (!resolved.ok) {
          if (resolved.httpStatus === 503 && RETRYABLE_RESOLVE_CODES.has(resolved.code) && canRetry()) {
            await waitBackoff();
            continue;
          }
          throw new McpIngressError(resolved.error, resolved.code, resolved.httpStatus);
        }
        target = {
          status: resolved.status,
          sessionId: resolved.sessionId,
          internalIp: resolved.internalIp,
          instanceId: resolved.instanceId,
          zone: resolved.zone,
        };
        if (resolved.status === 'waking' && !target.internalIp) {
          if (!canRetry())
            throw new McpIngressError('Workspace worker did not wake in time.', 'WORKER_WAKING_TIMEOUT', 503);
          await waitBackoff();
          continue;
        }
        // Once a waking VM has an IP, keep retrying that same worker within the deadline instead of
        // re-calling resolve-worker (which would allocate another VM if the waking worker drains early).
        if (resolved.status === 'waking') {
          lockedTarget = target;
        }
      }
      try {
        return await this.invokeRpcOnce(target, input.payload);
      } catch (err) {
        if (err instanceof McpIngressError && err.code === 'WORKER_WAKING') {
          if (canRetry()) {
            await waitBackoff();
            continue;
          }
          throw new McpIngressError('Workspace worker is still waking; retry shortly.', 'WORKER_WAKING_TIMEOUT', 503);
        }
        throw err;
      }
    }
  }

  zeroize(): void {
    this.tunnels.clear();
    this.handshakesInFlight.clear();
  }
}
