import { randomBytes } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import type {
  AttestationEvidenceBundle,
  PinnedManifestPublicKey,
  ReleaseManifestPayload,
  TdxVerifierBackend,
} from '@briand/shared/confidential-attestation';
import { decodeBase64Url } from '@briand/shared/confidential-channel';
import {
  deriveMcpTunnelSessionKey,
  importMcpTunnelAesKey,
  MAX_MCP_TUNNEL_ENVELOPE_BYTES,
  MCP_TUNNEL_MAX_SKEW_MS,
  openMcpTunnelFrame,
  sealMcpTunnelFrame,
  type McpTunnelChallengeRequest,
  type McpTunnelEnvelope,
  type McpTunnelHandshakeRequest,
  type McpTunnelRequestPayload,
  type McpTunnelResponsePayload,
} from '@briand/shared/confidential-mcp';
import { closeHttpServerWithTimeout } from '@briand/shared/enclave-bootstrap';
import { readJsonBody, sendJson } from '@briand/shared/enclave-ha-http';
import { createEnclaveAttestationVerifier, type EnclaveAttestationVerifier } from '@briand/shared/enclave-verifier';
import { isRecord } from '@briand/shared/record-schema';
import type { PinnedRekorLogKey, PinnedRekorLoggingKey } from '@briand/shared/rekor-proof';
import type { ConfidentialDwnBackend } from '../confidential-worker-runtime.js';
import { executeMcpJsonRpcBody, formatMcpErrorPayload } from '../mcp/routes/mcp-dispatch.js';
import { MemoryMcpServer } from '../mcp/server/index.js';
import { MemoryMcpError } from '../mcp/server/types.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import type { SafetyChecker } from '../safety-classifier.js';
import type { BackgroundWorkspace } from '../workspace/index.js';
import { ConfidentialMcpRamStaging, pruneExpired, type ConfidentialConnectorStore } from './connector-store.js';
import { ConfidentialMcpDataStore } from './data-store.js';

const DEFAULT_SITE_ORIGIN = 'https://private.briand.app';
const DEFAULT_MCP_ORIGIN = 'https://private-mcp.briand.app';
const INGRESS_NODE_ID_RE = /^mi_[a-f0-9]{16,48}$/;
const CHALLENGE_TTL_MS = 30_000;
const MAX_PENDING_CHALLENGES = 128;
const TUNNEL_TTL_MS = 30 * 60_000;
const MAX_ACTIVE_TUNNELS = 32;
// Covers the full [-skew, +skew] acceptance window while keeping insertion-ordered `pruneExpired` FIFO.
const SEEN_REQ_ID_TTL_MS = 2 * MCP_TUNNEL_MAX_SKEW_MS + 5_000;
const MAX_SEEN_REQ_IDS = 10_000;
const MAX_HANDSHAKE_BODY_BYTES = 1024 * 1024;

export type IngressAttestationVerifierFn = (input: {
  bundle: AttestationEvidenceBundle;
  challengeW: string;
  ingressNodeId: string;
  pkIngress: string;
  workerPkW: string;
  referenceTimeSeconds: number;
}) => Promise<{ ok: true } | { ok: false; code: string; reason: string }>;

/**
 * Verifies `mcp-ingress` hardware TDX quote via shared `@briand/shared/enclave-verifier`
 * with strict 2-of-N cosigning and unconditional 48h Rekor cooling-off (unless overridden in dev/test).
 */
export function createWorkerIngressAttestationVerifier(config: {
  pinnedManifestKeys: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys: readonly PinnedRekorLoggingKey[];
  expectedTrustRootsSha256: string;
  verifierBackend: TdxVerifierBackend;
  expectedChannel?: ReleaseManifestPayload['channel'];
  requireCcel?: boolean;
  requireRekorCoolingOff?: boolean;
}): IngressAttestationVerifierFn {
  const requireCoolingOff = config.requireRekorCoolingOff ?? true;
  let cached: { pkB: string; verifier: EnclaveAttestationVerifier<'mcp-ingress'> } | undefined;

  const getVerifier = (workerPkW: string): EnclaveAttestationVerifier<'mcp-ingress'> => {
    if (cached?.pkB === workerPkW) return cached.verifier;
    const verifier = createEnclaveAttestationVerifier<'mcp-ingress'>({
      localPkB: workerPkW,
      localRole: 'worker',
      pinnedManifestKeys: config.pinnedManifestKeys,
      pinnedRekorLogs: config.pinnedRekorLogs,
      pinnedRekorLoggingKeys: config.pinnedRekorLoggingKeys,
      expectedTrustRootsSha256: config.expectedTrustRootsSha256,
      verifierBackend: config.verifierBackend,
      expectedChannel: config.expectedChannel ?? 'private-experimental',
      requireCcel: config.requireCcel ?? true,
      defaultRequireRekorCoolingOff: requireCoolingOff,
    });
    cached = { pkB: workerPkW, verifier };
    return verifier;
  };

  return async ({ bundle, challengeW, ingressNodeId, pkIngress, workerPkW, referenceTimeSeconds }) => {
    if (!bundle || typeof bundle !== 'object') {
      return { ok: false, code: 'INVALID_EVIDENCE', reason: 'Missing ingress attestation evidence.' };
    }
    if (bundle.pkW !== pkIngress) {
      return { ok: false, code: 'CHANNEL_MISMATCH', reason: 'Ingress evidence pkIngress mismatch.' };
    }
    const result = await getVerifier(workerPkW).verify({
      bundle,
      expectedRole: 'mcp-ingress',
      expectedChallengeB: challengeW,
      expectedSessionId: ingressNodeId,
      referenceTimeSeconds,
      requireRekorCoolingOff: requireCoolingOff,
    });
    if (!result.ok) {
      return {
        ok: false,
        code: result.code ?? 'ATTESTATION_FAILED',
        reason: result.reason ?? 'Ingress attestation verification failed.',
      };
    }
    return { ok: true };
  };
}

export interface ConfidentialMcpTunnelListenerOptions {
  host: string;
  port: number;
  sessionId: string;
  siteOrigin?: string;
  mcpOrigin?: string;
  production?: boolean;
  getOwnerDid: () => string | undefined;
  getWorkerPublicKey: () => string | undefined;
  getWorkerPrivateKey: () => CryptoKey | undefined;
  buildWorkerEvidence: (challengeB: string, pkB: string) => Promise<{ evidence: AttestationEvidenceBundle }>;
  getConnectorStore: () => ConfidentialConnectorStore | undefined;
  ensureConnectorsReady?: () => Promise<boolean>;
  isUnattendedWake?: () => boolean;
  getDwnBackend: () => ConfidentialDwnBackend | undefined;
  getWorkspace: () => BackgroundWorkspace | undefined;
  getVersionSecret?: () => string | undefined;
  getHandleSecret?: () => Uint8Array | undefined;
  safety?: Pick<SafetyChecker, 'check'>;
  semanticIndex?: MemorySemanticIndex;
  verifyIngressAttestation: IngressAttestationVerifierFn;
  onMcpRequestStart?: () => void;
  onMcpAuthenticatedActivity?: () => void;
  onMcpRequestEnd?: () => void;
  nowMs?: () => number;
}

interface ActiveMcpTunnel {
  tunnelId: string;
  ingressNodeId: string;
  aesKey: CryptoKey;
  expiresAtMs: number;
  seenReqIds: Map<string, { expiresAtMs: number }>;
}

function safeSendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  sendJson(res, status, body);
}

/** Mutually TDX-attested VPC `:9443` listener terminating encrypted MCP Front Door tunnels. */
export class ConfidentialMcpTunnelListener {
  private readonly siteOrigin: string;
  private readonly mcpOrigin: string;
  private readonly production: boolean;
  private readonly nowMs: () => number;
  private readonly challenges = new Map<string, { ingressNodeId: string; expiresAtMs: number }>();
  private readonly tunnels = new Map<string, ActiveMcpTunnel>();
  private readonly servers = new Map<string, MemoryMcpServer>();
  private readonly inFlightRpcControllers = new Set<AbortController>();
  private readonly inFlightRpcPromises = new Set<Promise<void>>();
  private readonly staging: ConfidentialMcpRamStaging;
  private server?: HttpServer;
  private closed = false;

  constructor(private readonly options: ConfidentialMcpTunnelListenerOptions) {
    this.siteOrigin = (options.siteOrigin || DEFAULT_SITE_ORIGIN).replace(/\/+$/, '');
    this.mcpOrigin = (options.mcpOrigin || DEFAULT_MCP_ORIGIN).replace(/\/+$/, '');
    this.production = options.production ?? true;
    this.nowMs = options.nowMs ?? Date.now;
    this.staging = new ConfidentialMcpRamStaging({ handleSecret: options.getHandleSecret?.(), now: this.nowMs });
  }

  evictConnector(entryId: string): void {
    for (const key of [...this.servers.keys()]) if (key.startsWith(`${entryId}:`)) this.servers.delete(key);
  }

  private getOrCreateServer(entry: ConnectorRegistrationEntry): MemoryMcpServer {
    const cacheKey = `${entry.entryId}:${entry.grantGeneration}`;
    const cached = this.servers.get(cacheKey);
    if (cached) return cached;
    this.evictConnector(entry.entryId);
    const dwnBackend = this.options.getDwnBackend();
    const connectorStore = this.options.getConnectorStore();
    if (!dwnBackend || !connectorStore) {
      throw new MemoryMcpError('Worker MCP backend not initialized.', 503, 'NOT_READY');
    }
    const server = new MemoryMcpServer({
      siteOrigin: this.siteOrigin,
      production: this.production,
      ownerDid: entry.ownerDid,
      connectorEntry: () => connectorStore.getByEntryId(entry.entryId),
      store: new ConfidentialMcpDataStore({
        ownerDid: entry.ownerDid,
        getConnectorEntry: () => connectorStore.getByEntryId(entry.entryId),
        dwnBackend,
        staging: this.staging,
      }),
      background: this.options.getWorkspace(),
      isUnattendedWake: this.options.isUnattendedWake,
      safety: this.options.safety,
      semanticIndex: this.options.semanticIndex,
      versionSecret: this.options.getVersionSecret?.(),
      now: this.nowMs,
    });
    this.servers.set(cacheKey, server);
    return server;
  }

  private isConnectorRevokedOrRotated(
    payload: Pick<McpTunnelRequestPayload, 'entryId' | 'clientId' | 'grantGeneration'>,
  ): {
    revoked: boolean;
    entry?: ConnectorRegistrationEntry;
  } {
    const entry = this.options.getConnectorStore()?.getByEntryId(payload.entryId);
    if (
      !entry ||
      entry.revokedAt ||
      entry.clientId !== payload.clientId ||
      entry.grantGeneration !== payload.grantGeneration
    ) {
      return { revoked: true };
    }
    return { revoked: false, entry };
  }

  private async handleChallenge(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.options.onMcpRequestStart?.();
    try {
      const workerPkW = this.options.getWorkerPublicKey();
      if (this.closed || !workerPkW || !this.options.getOwnerDid() || !this.options.getWorkspace()) {
        return safeSendJson(res, 503, { error: 'Worker not ready for MCP traffic.', code: 'WORKER_WAKING' });
      }
      const body = await readJsonBody<Partial<McpTunnelChallengeRequest>>(req, 16_384);
      const ingressNodeId = typeof body.ingressNodeId === 'string' ? body.ingressNodeId.trim() : '';
      if (!INGRESS_NODE_ID_RE.test(ingressNodeId)) {
        return safeSendJson(res, 400, { error: 'Invalid ingressNodeId.', code: 'INVALID_REQUEST' });
      }
      const now = this.nowMs();
      pruneExpired(this.challenges, now);
      if (this.challenges.size >= MAX_PENDING_CHALLENGES) {
        return safeSendJson(res, 429, { error: 'Too many pending challenges.', code: 'RATE_LIMITED' });
      }
      const challengeW = randomBytes(32).toString('base64url');
      const expiresAtMs = now + CHALLENGE_TTL_MS;
      this.challenges.set(challengeW, { ingressNodeId, expiresAtMs });
      return safeSendJson(res, 200, { challengeW, workerPkW, expiresAtMs });
    } finally {
      this.options.onMcpRequestEnd?.();
    }
  }

  private async handleHandshake(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.options.onMcpRequestStart?.();
    try {
      const workerPkW = this.options.getWorkerPublicKey();
      const workerPriv = this.options.getWorkerPrivateKey();
      if (this.closed || !workerPkW || !workerPriv || !this.options.getOwnerDid() || !this.options.getWorkspace()) {
        return safeSendJson(res, 503, { error: 'Worker not ready for MCP handshake.', code: 'WORKER_WAKING' });
      }
      const body = await readJsonBody<Partial<McpTunnelHandshakeRequest>>(req, MAX_HANDSHAKE_BODY_BYTES);
      const challengeW = typeof body.challengeW === 'string' ? body.challengeW : '';
      const ingressNodeId = typeof body.ingressNodeId === 'string' ? body.ingressNodeId.trim() : '';
      const ingressChallenge = typeof body.ingressChallenge === 'string' ? body.ingressChallenge : '';
      const pkIngress = typeof body.pkIngress === 'string' ? body.pkIngress : '';
      if (!INGRESS_NODE_ID_RE.test(ingressNodeId) || !isRecord(body.ingressEvidence)) {
        return safeSendJson(res, 400, { error: 'Malformed MCP handshake payload.', code: 'INVALID_REQUEST' });
      }
      try {
        decodeBase64Url(challengeW, 32);
        decodeBase64Url(ingressChallenge, 32);
        decodeBase64Url(pkIngress, 32);
      } catch {
        return safeSendJson(res, 400, { error: 'Invalid base64url challenge or pkIngress.', code: 'INVALID_REQUEST' });
      }
      const pending = this.challenges.get(challengeW);
      this.challenges.delete(challengeW);
      const now = this.nowMs();
      if (!pending || pending.ingressNodeId !== ingressNodeId || now >= pending.expiresAtMs) {
        return safeSendJson(res, 403, {
          error: 'Tunnel challenge missing, expired, or reused.',
          code: 'CHALLENGE_INVALID',
        });
      }
      const attCheck = await this.options.verifyIngressAttestation({
        bundle: body.ingressEvidence as unknown as AttestationEvidenceBundle,
        challengeW,
        ingressNodeId,
        pkIngress,
        workerPkW,
        referenceTimeSeconds: Math.floor(now / 1000),
      });
      if (!attCheck.ok) return safeSendJson(res, 403, { error: attCheck.reason, code: attCheck.code });

      this.options.onMcpAuthenticatedActivity?.();

      const { evidence: workerEvidence } = await this.options.buildWorkerEvidence(ingressChallenge, pkIngress);
      const tunnelId = `tun_${randomBytes(16).toString('base64url')}`;
      const rawKey = await deriveMcpTunnelSessionKey({
        localPrivateKey: workerPriv,
        peerPublicKey: pkIngress,
        ingressChallenge,
        challengeW,
        tunnelId,
        workerSessionId: this.options.sessionId,
        ingressNodeId,
      });
      const aesKey = await importMcpTunnelAesKey(rawKey);
      if (this.closed) {
        return safeSendJson(res, 503, { error: 'Worker shutting down.', code: 'WORKER_WAKING' });
      }
      for (const [id, t] of this.tunnels) {
        if (now >= t.expiresAtMs) this.tunnels.delete(id);
      }
      if (this.tunnels.size >= MAX_ACTIVE_TUNNELS) {
        const lruId = this.tunnels.keys().next().value;
        if (lruId) this.tunnels.delete(lruId);
      }
      const expiresAtMs = now + TUNNEL_TTL_MS;
      this.tunnels.set(tunnelId, {
        tunnelId,
        ingressNodeId,
        aesKey,
        expiresAtMs,
        seenReqIds: new Map(),
      });
      return safeSendJson(res, 200, { tunnelId, expiresAtMs, workerEvidence });
    } finally {
      this.options.onMcpRequestEnd?.();
    }
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);
    this.inFlightRpcControllers.add(controller);
    this.options.onMcpRequestStart?.();

    const run = (async () => {
      if (this.closed || !this.options.getOwnerDid() || !this.options.getWorkspace()) {
        return safeSendJson(res, 503, { error: 'Worker shutting down or not ready.', code: 'WORKER_WAKING' });
      }
      const envelope = await readJsonBody<McpTunnelEnvelope>(req, MAX_MCP_TUNNEL_ENVELOPE_BYTES);
      const now = this.nowMs();
      const tunnelId = typeof envelope.tunnelId === 'string' ? envelope.tunnelId : '';
      const tunnel = this.tunnels.get(tunnelId);
      if (!tunnel || now >= tunnel.expiresAtMs) {
        if (tunnel) this.tunnels.delete(tunnelId);
        return safeSendJson(res, 404, { error: 'MCP tunnel session not found or expired.', code: 'TUNNEL_NOT_FOUND' });
      }
      const { reqId, tsMs } = envelope;
      if (
        typeof reqId !== 'string' ||
        reqId.length < 8 ||
        reqId.length > 128 ||
        reqId.includes('|') ||
        typeof tsMs !== 'number' ||
        !Number.isFinite(tsMs) ||
        Math.abs(now - tsMs) > MCP_TUNNEL_MAX_SKEW_MS
      ) {
        return safeSendJson(res, 403, {
          error: 'Invalid or stale tunnel request frame.',
          code: 'TUNNEL_REPLAY_REJECTED',
        });
      }
      pruneExpired(tunnel.seenReqIds, now);
      if (tunnel.seenReqIds.has(reqId)) {
        return safeSendJson(res, 403, { error: 'Replayed tunnel request ID.', code: 'TUNNEL_REPLAY_REJECTED' });
      }
      let payload: McpTunnelRequestPayload;
      try {
        payload = await openMcpTunnelFrame<McpTunnelRequestPayload>(tunnel.aesKey, envelope, {
          tunnelId,
          reqId,
          tsMs,
          direction: 'req',
        });
      } catch {
        return safeSendJson(res, 403, { error: 'Tunnel frame authentication failed.', code: 'TUNNEL_AUTH_FAILED' });
      }
      const postNow = this.nowMs();
      pruneExpired(tunnel.seenReqIds, postNow);
      if (tunnel.seenReqIds.has(reqId)) {
        return safeSendJson(res, 403, { error: 'Replayed tunnel request ID.', code: 'TUNNEL_REPLAY_REJECTED' });
      }
      if (tunnel.seenReqIds.size >= MAX_SEEN_REQ_IDS) {
        this.tunnels.delete(tunnelId);
        return safeSendJson(res, 404, { error: 'MCP tunnel session rotated.', code: 'TUNNEL_NOT_FOUND' });
      }
      tunnel.seenReqIds.set(reqId, { expiresAtMs: postNow + SEEN_REQ_ID_TTL_MS });

      this.options.onMcpAuthenticatedActivity?.();

      if (this.options.ensureConnectorsReady && !(await this.options.ensureConnectorsReady())) {
        return safeSendJson(res, 503, {
          error: 'Worker connector registry is not hydrated yet.',
          code: 'WORKER_WAKING',
        });
      }

      if (this.tunnels.get(tunnelId) === tunnel) {
        this.tunnels.delete(tunnelId);
        this.tunnels.set(tunnelId, tunnel);
      }

      const sealAndSend = async (responsePayload: McpTunnelResponsePayload) => {
        if (res.writableEnded || res.destroyed) return;
        return safeSendJson(
          res,
          200,
          await sealMcpTunnelFrame(tunnel.aesKey, {
            tunnelId,
            reqId,
            tsMs,
            direction: 'res',
            payload: responsePayload,
          }),
        );
      };

      const check = this.isConnectorRevokedOrRotated(payload);
      if (check.revoked || !check.entry) {
        return await sealAndSend({
          requestId: payload.requestId,
          status: 401,
          connectorRevoked: true,
          body: { error: 'invalid_token', error_description: 'Connector access has been revoked or rotated.' },
        });
      }
      if (payload.method === 'DELETE') return await sealAndSend({ requestId: payload.requestId, status: 204 });
      if (payload.method !== 'POST') {
        return await sealAndSend({
          requestId: payload.requestId,
          status: 405,
          body: { error: 'method_not_allowed', error_description: 'Unsupported MCP method.' },
        });
      }
      try {
        const result = await executeMcpJsonRpcBody({
          mcpServer: this.getOrCreateServer(check.entry),
          body: payload.body,
          protocolVersionHeader: payload.mcpProtocolVersion,
          connectorEntry: check.entry,
          expectedGrantGeneration: payload.grantGeneration,
          grantedScopes: String(payload.scope || '')
            .split(/\s+/)
            .filter(Boolean),
          baseUrl: this.mcpOrigin,
          signal: controller.signal,
        });
        return await sealAndSend({
          requestId: payload.requestId,
          status: result.status,
          ...(result.headers ? { headers: result.headers } : {}),
          ...(result.body !== undefined ? { body: result.body } : {}),
        });
      } catch (err) {
        if (err instanceof MemoryMcpError && err.status === 401) {
          if (this.isConnectorRevokedOrRotated(payload).revoked) {
            return await sealAndSend({
              requestId: payload.requestId,
              status: 401,
              connectorRevoked: true,
              body: { error: 'invalid_token', error_description: err.message },
            });
          }
          return await sealAndSend({
            requestId: payload.requestId,
            status: 503,
            body: {
              error: 'temporarily_unavailable',
              error_description: 'Workspace session temporarily unavailable; please retry.',
            },
          });
        }
        const formatted = formatMcpErrorPayload(err, this.mcpOrigin);
        const safeBody =
          formatted.status >= 500 && !(err instanceof MemoryMcpError)
            ? { error: 'mcp_error', error_description: 'Internal worker MCP error.' }
            : formatted.body;
        return await sealAndSend({
          requestId: payload.requestId,
          status: formatted.status,
          ...(formatted.headers ? { headers: formatted.headers } : {}),
          body: safeBody,
        });
      }
    })();

    this.inFlightRpcPromises.add(run);
    try {
      await run;
    } finally {
      this.inFlightRpcPromises.delete(run);
      this.inFlightRpcControllers.delete(controller);
      res.off('close', onClose);
      this.options.onMcpRequestEnd?.();
    }
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address();
      if (addr && typeof addr !== 'string') return { host: this.options.host, port: addr.port };
    }
    this.closed = false;
    const srv = createHttpServer(async (req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      const path = (req.url ?? '/').split('?')[0];
      try {
        if (method === 'POST' && path === '/internal/mcp/challenge') return await this.handleChallenge(req, res);
        if (method === 'POST' && path === '/internal/mcp/handshake') return await this.handleHandshake(req, res);
        if (method === 'POST' && path === '/internal/mcp/rpc') return await this.handleRpc(req, res);
        return safeSendJson(res, 404, { error: 'Not found.', code: 'NOT_FOUND' });
      } catch (err) {
        const status =
          typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
        const code =
          typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'INTERNAL_ERROR';
        return safeSendJson(res, status, {
          error: err instanceof Error && status < 500 ? err.message : 'Internal worker MCP error.',
          code,
        });
      }
    });
    srv.headersTimeout = 10_000;
    srv.requestTimeout = 60_000;
    srv.keepAliveTimeout = 5_000;
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.options.port, this.options.host, () => resolve());
    });
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind confidential MCP tunnel listener.');
    }
    this.server = srv;
    return { host: this.options.host, port: addr.port };
  }

  async close(options?: { drainTimeoutMs?: number }): Promise<void> {
    this.closed = true;
    const drainTimeoutMs = Math.max(0, options?.drainTimeoutMs ?? 5_000);
    if (this.inFlightRpcPromises.size > 0 && drainTimeoutMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.inFlightRpcPromises]),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, drainTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    for (const controller of this.inFlightRpcControllers) controller.abort();
    const srv = this.server;
    this.server = undefined;
    if (srv) {
      srv.closeAllConnections?.();
      await closeHttpServerWithTimeout(srv, 1_000);
    }
    this.tunnels.clear();
    this.challenges.clear();
    this.servers.clear();
    this.staging.zeroize();
  }
}
