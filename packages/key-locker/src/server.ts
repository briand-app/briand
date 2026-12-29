import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  type ConfidentialChannelBinding,
  type SealedWorkerCredentialsEnvelope,
  decodeBase64Url,
  verifyEnvelopeSenderAuth,
} from '../../shared/src/confidential-channel.js';
import { isLoopbackHost, isPrivateIpv4 } from './client.js';
import type { KeyLockerService } from './service.js';
import {
  KeyLockerError,
  deriveConfidentialWorkspaceId,
  type AttestationEvidence,
  type AttestationVerifier,
  type ChallengePurpose,
} from './types.js';

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
/** Bundle and browser-sealed action endpoints stay tightly bounded (canonical bundle <= 768 KiB + HPKE/base64url overhead). */
const MAX_BUNDLE_BODY_BYTES = 2 * 1024 * 1024;
/** Wake, worker-auth, and peer-handoff endpoints carry full TDX quotes, ~262 KiB CCEL logs, PCS collateral, and Rekor proofs. */
const MAX_ATTESTATION_BODY_BYTES = 1024 * 1024;
export const DEFAULT_KEY_LOCKER_BIND_HOST = '127.0.0.1';

const DEFAULT_WORKER_TOKEN_TTL_MS = 15 * 60_000;
const DEFAULT_BROWSER_ATTESTATION_TTL_MS = 120_000;
const MAX_WORKER_TOKENS = 4_096;
const MAX_BROWSER_ATTESTATIONS = 2_048;

export interface KeyLockerTdxAuthOptions {
  /** Opaque session/instance identifier committed into Key Locker's self-attestation quotes. */
  keyLockerSessionId: string;
  /** Key Locker's ephemeral RAM-only X25519 private key (unseals browser-to-KL HPKE actions). */
  keyLockerPrivateKey: CryptoKey;
  /** Key Locker's base64url raw 32-byte X25519 public key (`pkKL`). */
  keyLockerPublicKeyBase64Url: string;
  /** Generates a live Key Locker hardware TDX attestation evidence bundle bound to browser's `(challengeB, pkB)`. */
  generateSelfEvidence: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  /**
   * Verifies interactive worker TDX quotes for `/kl/v1/worker-auth` (2-of-3 cosigned + Rekor proof,
   * no 48h cooling-off wait). Never used for `/kl/v1/wake` or `/kl/v1/peer/*`.
   */
  verifyWorkerAuth: AttestationVerifier;
  nowMs?: () => number;
  workerTokenTtlMs?: number;
  browserAttestationTtlMs?: number;
}

export interface KeyLockerHttpServerOptions {
  /** Zero-static-secret TDX-attested control plane options. */
  tdxAuth: KeyLockerTdxAuthOptions;
}

export interface KeyLockerPeerServerOptions {
  /** Key Locker's ephemeral RAM-only X25519 private key (authenticates peer handoff packets). */
  keyLockerPrivateKey: CryptoKey;
  /** Key Locker's base64url raw 32-byte X25519 public key (`pkKL`). */
  keyLockerPublicKeyBase64Url: string;
  /** Generates this node's own `'key-locker'` TDX evidence bound to the peer's `(challengeB, pkB)`. */
  generateSelfPeerEvidence: (input: { challengeB: string; pkB: string }) => Promise<AttestationEvidence>;
  /** Optional backup wakeup/sync hook invoked on `POST /kl/v1/peer/notify`. */
  onPeerNotify?: (options?: {
    mode?: 'sync' | 'takeover';
    expectedEpoch?: number;
    expectedRevision?: number;
  }) => Promise<boolean | void>;
}

function handleRouteError(res: ServerResponse, err: unknown, fallbackMessage: string): void {
  if (err instanceof KeyLockerError) {
    sendJson(
      res,
      err.status,
      { ok: false, code: err.code, error: err.message },
      { closeConnection: err.status === 503 && err.code === 'NOT_ACTIVE_LEADER' },
    );
    return;
  }
  sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', error: fallbackMessage });
}

function sendJson(res: ServerResponse, status: number, body: unknown, options?: { closeConnection?: boolean }): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
    ...(options?.closeConnection ? { Connection: 'close' } : {}),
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

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined;
  const token = header.slice('Bearer '.length).trim();
  return token.length > 0 ? token : undefined;
}

/**
 * Ensures the Key Locker server binds strictly to loopback or an RFC1918 private VPC address
 * (never `0.0.0.0`, `::`, or a public IP).
 */
export function assertPrivateBindHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (isLoopbackHost(h) || isPrivateIpv4(h)) return h;
  throw new KeyLockerError(
    `Key Locker must bind to a loopback or private RFC1918 address, got "${host}".`,
    'INVALID_BIND_HOST',
    500,
  );
}

/**
 * Zero-static-secret HTTP control plane for the GCP Intel TDX Key Locker VM (`:8443`).
 *
 * - `/kl/v1/wake`: authenticated strictly by worker TDX quote + 2-of-3 + 48h Rekor timelock.
 * - `/kl/v1/lease/{renew,release}`: authenticated by ephemeral `leaseToken` issued on wake.
 * - `/kl/v1/worker-auth`: verifies interactive worker TDX quote + 2-of-3 + Rekor; issues ephemeral `workerToken`.
 * - `/kl/v1/attestation` + `/kl/v1/browser-action`: browser attests Key Locker offline in WASM and
 *   HPKE-seals `put_bundle`/`set_opt_out`/`purge` directly to Key Locker's attested key with `skB` sender auth.
 * - `/kl/v1/owner-status`: non-secret enrollment metadata gated on `workerToken`.
 */
export function createKeyLockerRequestHandler(
  service: KeyLockerService,
  options: KeyLockerHttpServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const tdxAuth = options?.tdxAuth;
  if (!tdxAuth) {
    throw new KeyLockerError('Key Locker HTTP server requires tdxAuth configuration.', 'INVALID_AUTH_CONFIG', 500);
  }

  const nowMs = tdxAuth.nowMs ?? (() => Date.now());
  const workerTokenTtlMs = Math.max(10_000, tdxAuth.workerTokenTtlMs ?? DEFAULT_WORKER_TOKEN_TTL_MS);
  const browserAttestationTtlMs = Math.max(
    5_000,
    tdxAuth.browserAttestationTtlMs ?? DEFAULT_BROWSER_ATTESTATION_TTL_MS,
  );

  const workerTokens = new Map<string, { sessionId: string; ownerDid: string; expiresAtMs: number }>();
  const pendingBrowserAttestations = new Map<
    string,
    { sessionId: string; ownerDid: string; quoteHash: string; pkB: string; expiresAtMs: number; ready: boolean }
  >();

  const pruneCaches = (now: number): void => {
    for (const [tok, entry] of workerTokens) {
      if (now >= entry.expiresAtMs) workerTokens.delete(tok);
    }
    for (const [chal, entry] of pendingBrowserAttestations) {
      if (now >= entry.expiresAtMs) pendingBrowserAttestations.delete(chal);
    }
  };

  const requireWorkerToken = (req: IncomingMessage): { sessionId: string; ownerDid: string; expiresAtMs: number } => {
    const token = extractBearerToken(req);
    const entry = token ? workerTokens.get(token) : undefined;
    if (!entry || nowMs() >= entry.expiresAtMs) {
      if (token && entry) workerTokens.delete(token);
      throw new KeyLockerError('Unauthorized.', 'UNAUTHORIZED', 401);
    }
    return entry;
  };

  const assertActiveLeader = (): void => {
    if (!service.isAcceptingControlRequests()) {
      throw new KeyLockerError('Backup Key Locker replica rejects mutating/unwrap requests.', 'NOT_ACTIVE_LEADER', 503);
    }
  };

  const readActiveJsonBody = async <T>(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<T> => {
    assertActiveLeader();
    const body = await readJsonBody<T>(req, maxBytes);
    assertActiveLeader();
    return body;
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (method === 'GET' && path === '/healthz') {
        // Control plane (:8443) returns 200 ONLY when active, not draining, AND within the local Referee lease fence.
        const healthy = service.isAcceptingControlRequests();
        const role = service.getRole();
        sendJson(
          res,
          healthy ? 200 : 503,
          {
            ok: healthy,
            zone: service.zone,
            role,
            clusterEpoch: service.getClusterEpoch(),
            activeKeyVersion: service.getActiveKeyVersion(),
            ...(healthy ? { pkKL: tdxAuth.keyLockerPublicKeyBase64Url } : { code: 'NOT_ACTIVE_LEADER' }),
          },
          { closeConnection: !healthy },
        );
        return;
      }

      if (method === 'POST' && path === '/kl/v1/challenge') {
        const body = await readJsonBody<{ purpose: ChallengePurpose }>(req);
        if (body?.purpose !== 'wake' && body?.purpose !== 'worker_auth') {
          throw new KeyLockerError('Invalid challenge purpose.', 'INVALID_REQUEST', 400);
        }
        sendJson(res, 200, service.issueChallenge(body.purpose));
        return;
      }

      if (method === 'POST' && path === '/kl/v1/attestation') {
        assertActiveLeader();
        const workerTokenEntry = requireWorkerToken(req);
        const body = await readActiveJsonBody<{ challengeB: string; pkB: string }>(req);
        try {
          decodeBase64Url(body.challengeB, 32);
          decodeBase64Url(body.pkB, 32);
        } catch {
          throw new KeyLockerError(
            'POST /kl/v1/attestation requires 32-byte base64url challengeB and pkB.',
            'INVALID_REQUEST',
            400,
          );
        }
        const now = nowMs();
        pruneCaches(now);
        if (pendingBrowserAttestations.has(body.challengeB)) {
          throw new KeyLockerError('Browser attestation challenge already issued.', 'CHALLENGE_INVALID', 409);
        }
        if (pendingBrowserAttestations.size >= MAX_BROWSER_ATTESTATIONS) {
          throw new KeyLockerError('Browser attestation capacity reached.', 'CHALLENGE_CAPACITY_REACHED', 429);
        }
        // Reserve the challenge slot synchronously before awaiting quote generation to prevent concurrent overflow.
        pendingBrowserAttestations.set(body.challengeB, {
          sessionId: tdxAuth.keyLockerSessionId,
          ownerDid: workerTokenEntry.ownerDid,
          quoteHash: '',
          pkB: body.pkB,
          expiresAtMs: now + browserAttestationTtlMs,
          ready: false,
        });
        let evidence: AttestationEvidenceBundle;
        try {
          evidence = await tdxAuth.generateSelfEvidence({
            challengeB: body.challengeB,
            pkB: body.pkB,
            sessionId: tdxAuth.keyLockerSessionId,
          });
          const quoteBytes = decodeBase64Url(evidence.quote);
          const quoteHash = createHash('sha256').update(quoteBytes).digest('hex');
          pendingBrowserAttestations.set(body.challengeB, {
            sessionId: tdxAuth.keyLockerSessionId,
            ownerDid: workerTokenEntry.ownerDid,
            quoteHash,
            pkB: body.pkB,
            expiresAtMs: now + browserAttestationTtlMs,
            ready: true,
          });
        } catch (err) {
          pendingBrowserAttestations.delete(body.challengeB);
          throw err;
        }
        sendJson(res, 200, {
          sessionId: tdxAuth.keyLockerSessionId,
          challengeB: body.challengeB,
          pkKL: tdxAuth.keyLockerPublicKeyBase64Url,
          evidence,
        });
        return;
      }

      if (method === 'POST' && path === '/kl/v1/worker-auth') {
        const body = await readActiveJsonBody<{
          challengeB: string;
          workerEvidence: AttestationEvidence;
          ownerDid: string;
        }>(req, MAX_ATTESTATION_BODY_BYTES);
        const ownerDid = typeof body.ownerDid === 'string' ? body.ownerDid.trim() : '';
        if (!ownerDid.startsWith('did:')) {
          throw new KeyLockerError('POST /kl/v1/worker-auth requires a valid bound ownerDid.', 'INVALID_REQUEST', 400);
        }
        service.consumeChallenge(body.challengeB, 'worker_auth');
        if (!body.workerEvidence || body.workerEvidence.challengeB !== body.challengeB) {
          throw new KeyLockerError('Worker evidence challenge mismatch.', 'CHALLENGE_INVALID', 403);
        }
        const now = nowMs();
        const check = await tdxAuth.verifyWorkerAuth.verify({
          evidence: body.workerEvidence,
          expectedRole: 'worker',
          expectedChallengeB: body.challengeB,
          referenceTimeSeconds: Math.floor(now / 1000),
        });
        if (!check.ok || !check.quoteHash) {
          throw new KeyLockerError(
            check.reason ?? 'Worker TDX attestation failed.',
            check.code ?? 'ATTESTATION_FAILED',
            403,
          );
        }
        if (check.verifiedRole !== 'worker') {
          throw new KeyLockerError('Verified worker role mismatch.', 'ROLE_MISMATCH', 403);
        }
        pruneCaches(now);
        if (workerTokens.size >= MAX_WORKER_TOKENS) {
          const oldest = workerTokens.keys().next().value;
          if (oldest) workerTokens.delete(oldest);
        }
        const workerToken = randomBytes(32).toString('base64url');
        const expiresAtMs = now + workerTokenTtlMs;
        workerTokens.set(workerToken, { sessionId: body.workerEvidence.sessionId, ownerDid, expiresAtMs });
        sendJson(res, 200, { workerToken, expiresAtMs });
        return;
      }

      if (method === 'POST' && path === '/kl/v1/wake') {
        const body = await readJsonBody<Parameters<KeyLockerService['wakeUnwrap']>[0]>(req, MAX_ATTESTATION_BODY_BYTES);
        sendJson(res, 200, await service.wakeUnwrap(body));
        return;
      }

      if (method === 'POST' && (path === '/kl/v1/lease/renew' || path === '/kl/v1/lease/release')) {
        const body = await readActiveJsonBody<{
          ownerDid?: string;
          workspaceId?: string;
          sessionId: string;
          leaseId: string;
        }>(req);
        const bearer = extractBearerToken(req);
        const verified = bearer
          ? service.verifyLeaseToken({
              ownerDid: body.ownerDid,
              workspaceId: body.workspaceId,
              sessionId: body.sessionId,
              leaseId: body.leaseId,
              leaseToken: bearer,
            })
          : { ok: false as const };
        if (!verified.ok) {
          throw new KeyLockerError('Unauthorized.', 'UNAUTHORIZED', 401);
        }
        const payload = {
          ownerDid: verified.ownerDid,
          workspaceId: body.workspaceId,
          sessionId: body.sessionId,
          leaseId: body.leaseId,
        };
        sendJson(
          res,
          200,
          path === '/kl/v1/lease/renew' ? await service.renewLease(payload) : await service.releaseLease(payload),
        );
        return;
      }

      if (method === 'POST' && path === '/kl/v1/browser-action') {
        assertActiveLeader();
        const workerTokenEntry = requireWorkerToken(req);
        const body = await readActiveJsonBody<{
          challengeB: string;
          sealedAction: SealedWorkerCredentialsEnvelope;
          senderAuth?: string;
        }>(req, MAX_BUNDLE_BODY_BYTES);
        const now = nowMs();
        const pending =
          typeof body.challengeB === 'string' ? pendingBrowserAttestations.get(body.challengeB) : undefined;
        if (
          !pending ||
          !pending.ready ||
          now >= pending.expiresAtMs ||
          pending.ownerDid !== workerTokenEntry.ownerDid
        ) {
          if (typeof body.challengeB === 'string' && pending && now >= pending.expiresAtMs) {
            pendingBrowserAttestations.delete(body.challengeB);
          }
          throw new KeyLockerError(
            'Browser attestation challenge is missing, expired, or already used.',
            'CHALLENGE_INVALID',
            403,
          );
        }
        pendingBrowserAttestations.delete(body.challengeB);
        const expectedBinding: ConfidentialChannelBinding = {
          version: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: pending.sessionId,
          quoteHash: pending.quoteHash,
          challengeB: body.challengeB,
          pkB: pending.pkB,
          pkW: tdxAuth.keyLockerPublicKeyBase64Url,
          role: 'browser',
          peerRole: 'key-locker',
        };
        const senderAuthValid = await verifyEnvelopeSenderAuth(
          tdxAuth.keyLockerPrivateKey,
          pending.pkB,
          expectedBinding,
          body.sealedAction,
          body.senderAuth ?? '',
        );
        if (!senderAuthValid) {
          throw new KeyLockerError('Browser action sender authentication failed.', 'BROWSER_ACTION_AUTH_FAILED', 403);
        }
        const result = await service.applyBrowserSealedAction({
          sealedAction: body.sealedAction,
          expectedBinding,
          keyLockerPrivateKey: tdxAuth.keyLockerPrivateKey,
          // Strictly bind browser-sealed actions to the attested worker session's verified ownerDid.
          expectedOwnerDid: workerTokenEntry.ownerDid,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'POST' && path === '/kl/v1/owner-status') {
        assertActiveLeader();
        const workerTokenEntry = requireWorkerToken(req);
        const body = await readActiveJsonBody<{ ownerDid?: string; workspaceId?: string }>(req);
        const expectedWorkspaceId = deriveConfidentialWorkspaceId(workerTokenEntry.ownerDid);
        if (
          (typeof body.ownerDid === 'string' &&
            body.ownerDid.length > 0 &&
            body.ownerDid !== workerTokenEntry.ownerDid) ||
          (typeof body.workspaceId === 'string' &&
            body.workspaceId.length > 0 &&
            body.workspaceId !== expectedWorkspaceId)
        ) {
          throw new KeyLockerError(
            'Requested owner status does not match authenticated worker session owner.',
            'OWNER_MISMATCH',
            403,
          );
        }
        sendJson(res, 200, service.getOwnerStatus({ ownerDid: workerTokenEntry.ownerDid }));
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      handleRouteError(res, err, 'Key Locker request failed.');
    }
  };
}

export function createKeyLockerHttpServer(service: KeyLockerService, options: KeyLockerHttpServerOptions): Server {
  return createServer(createKeyLockerRequestHandler(service, options));
}

/**
 * VPC-only peer-to-peer HTTP server (`:8444`) for RAM-to-RAM state replication and failover
 * between active and backup Key Locker VMs.
 *
 * Uses ONE pull-based mutually TDX-attested `/kl/v1/peer/handoff` protocol (enforcing
 * `role: 'key-locker'`, 2-of-3 cosigning, and 48h Rekor timelock on both sides). Active nodes
 * can never have their RAM state overwritten by a peer push; `POST /kl/v1/peer/notify` is a
 * stateless wakeup hint that asks a backup node to immediately pull via `/kl/v1/peer/handoff`.
 */
export function createKeyLockerPeerServer(service: KeyLockerService, options: KeyLockerPeerServerOptions): Server {
  return createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const path = (req.url ?? '/').split('?')[0];
    try {
      if (method === 'GET' && path === '/healthz') {
        const role = service.isServingActive() ? 'active' : 'backup';
        sendJson(res, 200, {
          ok: true,
          zone: service.zone,
          role,
          clusterEpoch: service.getClusterEpoch(),
          activeKeyVersion: service.getActiveKeyVersion(),
          stateRevision: service.getStateRevision(),
          pkKL: options.keyLockerPublicKeyBase64Url,
        });
        return;
      }
      if (method === 'POST' && path === '/kl/v1/peer/challenge') {
        sendJson(res, 200, service.issueChallenge('peer_handoff'));
        return;
      }
      if (method === 'POST' && path === '/kl/v1/peer/handoff') {
        const body = await readJsonBody<{
          challengeB: string;
          replacementEvidence: AttestationEvidence;
          senderChallengeB: string;
        }>(req, MAX_ATTESTATION_BODY_BYTES);
        try {
          decodeBase64Url(body.senderChallengeB ?? '', 32);
        } catch {
          throw new KeyLockerError(
            'POST /kl/v1/peer/handoff requires a 32-byte base64url senderChallengeB for mutual peer attestation.',
            'INVALID_REQUEST',
            400,
          );
        }
        let senderEvidence: AttestationEvidence | undefined;
        const packet = await service.preparePeerHandoff(body.replacementEvidence, body.challengeB, async () => {
          senderEvidence = await options.generateSelfPeerEvidence({
            challengeB: body.senderChallengeB,
            pkB: body.replacementEvidence.pkW,
          });
          const senderQuoteB64 = senderEvidence.bundle?.quote ?? senderEvidence.quote;
          const senderQuoteHash = createHash('sha256').update(Buffer.from(senderQuoteB64, 'base64url')).digest('hex');
          return {
            senderPrivateKey: options.keyLockerPrivateKey,
            senderPublicKeyBase64Url: options.keyLockerPublicKeyBase64Url,
            senderQuoteHash,
            senderChallengeB: body.senderChallengeB,
          };
        });
        sendJson(res, 200, { packet, senderEvidence });
        return;
      }
      if (method === 'POST' && path === '/kl/v1/peer/notify') {
        if (service.isServingActive()) {
          sendJson(res, 409, {
            ok: false,
            code: 'PEER_ALREADY_ACTIVE',
            clusterEpoch: service.getClusterEpoch(),
            stateRevision: service.getStateRevision(),
            error: 'Active Key Locker leader ignores incoming peer wakeup hints.',
          });
          return;
        }
        let mode: 'sync' | 'takeover' | undefined;
        let expectedEpoch: number | undefined;
        let expectedRevision: number | undefined;
        try {
          const body = await readJsonBody<{
            mode?: unknown;
            expectedEpoch?: unknown;
            expectedRevision?: unknown;
          }>(req);
          if (body.mode === 'sync' || body.mode === 'takeover') {
            mode = body.mode;
          }
          if (typeof body.expectedEpoch === 'number' && Number.isFinite(body.expectedEpoch)) {
            expectedEpoch = body.expectedEpoch;
          }
          if (typeof body.expectedRevision === 'number' && Number.isFinite(body.expectedRevision)) {
            expectedRevision = body.expectedRevision;
          }
        } catch {
          // Empty body is valid for standard sync hints.
        }
        const ok = options.onPeerNotify ? await options.onPeerNotify({ mode, expectedEpoch, expectedRevision }) : true;
        if (ok === false) {
          sendJson(res, 503, {
            ok: false,
            code: 'PEER_HANDOFF_INCOMPLETE',
            role: service.getRole(),
            clusterEpoch: service.getClusterEpoch(),
            stateRevision: service.getStateRevision(),
            error: 'Backup Key Locker could not complete peer sync/handoff.',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          role: service.getRole(),
          clusterEpoch: service.getClusterEpoch(),
          stateRevision: service.getStateRevision(),
        });
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not found.' });
    } catch (err) {
      handleRouteError(res, err, 'Key Locker peer request failed.');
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
