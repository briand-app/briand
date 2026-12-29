import { isIP } from 'node:net';
import type { SealedWorkerCredentialsEnvelope } from '../../shared/src/confidential-channel.js';
import {
  KeyLockerError,
  type AttestationEvidence,
  type KeyLockerAttestationResponse,
  type KeyLockerOwnerStatus,
  type SealedWorkerWakeBundle,
  type WakeReason,
} from './types.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const WORKER_TOKEN_REFRESH_MARGIN_MS = 60_000;

export function isPrivateIpv4(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const octets = host.split('.').map(Number);
  if (octets[0] === 10) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  if (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) return true;
  return false;
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost';
}

/**
 * Validates that a Key Locker base URL targets an RFC1918 private VPC IP (or loopback when explicitly
 * enabled for tests) over plain VPC HTTP with no credentials, query string, or fragment.
 */
export function validateKeyLockerBaseUrl(rawUrl: string, options: { allowLoopback?: boolean } = {}): string {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new KeyLockerError('Invalid Key Locker base URL.', 'INVALID_KEY_LOCKER_URL', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new KeyLockerError('Key Locker URL must use http:// or https://.', 'INVALID_KEY_LOCKER_URL', 400);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new KeyLockerError(
      'Key Locker URL must not contain credentials, query parameters, or fragments.',
      'INVALID_KEY_LOCKER_URL',
      400,
    );
  }
  const host = url.hostname.toLowerCase();
  const allowed = isPrivateIpv4(host) || (options.allowLoopback === true && isLoopbackHost(host));
  if (!allowed) {
    throw new KeyLockerError(
      `Key Locker URL host "${host}" must be a private RFC1918 VPC address.`,
      'INVALID_KEY_LOCKER_URL',
      400,
    );
  }
  return url.origin;
}

export interface KeyLockerClientOptions {
  baseUrl: string;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: () => number;
}

/**
 * Worker-side HTTP client for the VPC Key Locker control plane (`:8443`).
 * Implements `LeaseRenewalClient` directly while supporting zero-static-secret TDX worker authentication,
 * browser-to-Key-Locker attestation/sealed-action proxying, and unattended wake unwrap.
 */
export class KeyLockerClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;
  private readonly cachedWorkerTokens = new Map<string, { token: string; expiresAtMs: number }>();
  private readonly leaseTokens = new Map<string, string>(); // `${sessionId}\0${leaseId}` -> leaseToken

  constructor(options: KeyLockerClientOptions) {
    this.baseUrl = validateKeyLockerBaseUrl(options.baseUrl, { allowLoopback: options.allowLoopback });
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private evictCachedWorkerToken(token: string | undefined): void {
    if (!token) return;
    for (const [owner, entry] of this.cachedWorkerTokens) {
      if (entry.token === token) this.cachedWorkerTokens.delete(owner);
    }
  }

  private async requestJson<T>(method: 'GET' | 'POST', path: string, body?: unknown, bearerToken?: string): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> | undefined;
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // handled below
      }
    }
    if (!res.ok) {
      if (res.status === 401 && bearerToken) {
        this.evictCachedWorkerToken(bearerToken);
      }
      const code = typeof parsed?.code === 'string' ? parsed.code : `HTTP_${res.status}`;
      const message =
        typeof parsed?.error === 'string' ? parsed.error : `Key Locker request ${path} failed (${res.status}).`;
      throw new KeyLockerError(message, code, res.status);
    }
    if (!parsed) {
      throw new KeyLockerError(`Key Locker response for ${path} was not valid JSON.`, 'INVALID_RESPONSE', 502);
    }
    return parsed as T;
  }

  private async buildAttestedChallenge(
    purpose: 'worker_auth' | 'wake',
    buildWorkerEvidence: (challengeB: string, keyLockerPkB: string) => Promise<AttestationEvidence>,
  ): Promise<{ challengeB: string; keyLockerPkB: string; workerEvidence: AttestationEvidence }> {
    const health = await this.getHealth();
    if (!health.pkKL) {
      throw new KeyLockerError('Key Locker /healthz did not advertise pkKL.', 'INVALID_RESPONSE', 502);
    }
    const { challengeB } = await this.requestJson<{ challengeB: string; expiresAtMs: number }>(
      'POST',
      '/kl/v1/challenge',
      { purpose },
    );
    const workerEvidence = await buildWorkerEvidence(challengeB, health.pkKL);
    return { challengeB, keyLockerPkB: health.pkKL, workerEvidence };
  }

  getHealth(): Promise<{ ok: boolean; zone: string; role: string; activeKeyVersion: number; pkKL?: string }> {
    return this.requestJson<{ ok: boolean; zone: string; role: string; activeKeyVersion: number; pkKL?: string }>(
      'GET',
      '/healthz',
    );
  }

  /** Requests a live Key Locker hardware TDX attestation quote bound to browser's `(challengeB, pkB)`. */
  fetchBrowserAttestation(input: {
    challengeB: string;
    pkB: string;
    workerToken?: string;
  }): Promise<KeyLockerAttestationResponse> {
    return this.requestJson<KeyLockerAttestationResponse>(
      'POST',
      '/kl/v1/attestation',
      { challengeB: input.challengeB, pkB: input.pkB },
      input.workerToken,
    );
  }

  /** Authenticates this worker VM to Key Locker via live TDX attestation and caches an owner-bound `workerToken`. */
  async ensureWorkerToken(
    ownerDid: string,
    buildWorkerEvidence: (challengeB: string, keyLockerPkB: string) => Promise<AttestationEvidence>,
  ): Promise<string> {
    const now = this.nowMs();
    const cached = this.cachedWorkerTokens.get(ownerDid);
    if (cached && now + WORKER_TOKEN_REFRESH_MARGIN_MS < cached.expiresAtMs) {
      return cached.token;
    }
    const { challengeB, workerEvidence } = await this.buildAttestedChallenge('worker_auth', buildWorkerEvidence);
    const authRes = await this.requestJson<{ workerToken: string; expiresAtMs: number }>('POST', '/kl/v1/worker-auth', {
      challengeB,
      workerEvidence,
      ownerDid,
    });
    this.cachedWorkerTokens.set(ownerDid, { token: authRes.workerToken, expiresAtMs: authRes.expiresAtMs });
    return authRes.workerToken;
  }

  /**
   * Executes the unattended wake attestation + unwrap handshake against Key Locker and remembers the
   * returned ephemeral `leaseToken` for subsequent `renewLease` / `releaseLease` calls.
   */
  async requestWakeUnwrap(input: {
    ownerDid?: string;
    workspaceId?: string;
    wakeReason: WakeReason;
    buildWorkerEvidence: (challengeB: string, keyLockerPkB: string) => Promise<AttestationEvidence>;
  }): Promise<{
    leaseId: string;
    leaseExpiresAtMs: number;
    sealedBundle: SealedWorkerWakeBundle;
    leaseToken: string;
    sessionId: string;
    challengeB: string;
    keyLockerPkB: string;
    workerQuoteBase64Url: string;
  }> {
    const { challengeB, keyLockerPkB, workerEvidence } = await this.buildAttestedChallenge(
      'wake',
      input.buildWorkerEvidence,
    );
    const unwrapped = await this.requestJson<{
      leaseId: string;
      leaseExpiresAtMs: number;
      sealedBundle: SealedWorkerWakeBundle;
      leaseToken: string;
    }>('POST', '/kl/v1/wake', {
      ownerDid: input.ownerDid,
      workspaceId: input.workspaceId,
      wakeReason: input.wakeReason,
      challengeB,
      workerEvidence,
    });
    this.leaseTokens.set(`${workerEvidence.sessionId}\0${unwrapped.leaseId}`, unwrapped.leaseToken);
    return {
      ...unwrapped,
      sessionId: workerEvidence.sessionId,
      challengeB,
      keyLockerPkB,
      workerQuoteBase64Url: workerEvidence.quote,
    };
  }

  /** Forwards an opaque browser-to-Key-Locker HPKE-sealed action (`put_bundle` / `set_opt_out` / `purge`). */
  forwardBrowserAction(input: {
    challengeB: string;
    sealedAction: SealedWorkerCredentialsEnvelope;
    senderAuth?: string;
    workerToken: string;
  }): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      'POST',
      '/kl/v1/browser-action',
      {
        challengeB: input.challengeB,
        sealedAction: input.sealedAction,
        senderAuth: input.senderAuth,
      },
      input.workerToken,
    );
  }

  /** Queries non-secret enrollment metadata for an owner DID or opaque workspace ID. */
  getOwnerStatus(input: {
    ownerDid?: string;
    workspaceId?: string;
    workerToken: string;
  }): Promise<KeyLockerOwnerStatus> {
    return this.requestJson<KeyLockerOwnerStatus>(
      'POST',
      '/kl/v1/owner-status',
      { ownerDid: input.ownerDid, workspaceId: input.workspaceId },
      input.workerToken,
    );
  }

  /** Renews an active unattended wake lease (implements `LeaseRenewalClient.renewLease`). */
  async renewLease(input: {
    sessionId: string;
    leaseId: string;
    ownerDid: string;
  }): Promise<{ ok: boolean; leaseExpiresAtMs?: number; reason?: string }> {
    const token = this.leaseTokens.get(`${input.sessionId}\0${input.leaseId}`);
    try {
      return await this.requestJson<{ ok: boolean; leaseExpiresAtMs?: number; reason?: string }>(
        'POST',
        '/kl/v1/lease/renew',
        input,
        token,
      );
    } catch (err) {
      if (err instanceof KeyLockerError && (err.status === 401 || err.status === 403)) {
        return { ok: false, reason: err.code.toLowerCase() };
      }
      throw err;
    }
  }

  /** Releases an active unattended wake lease cleanly (implements `LeaseRenewalClient.releaseLease`). */
  async releaseLease(input: {
    sessionId: string;
    leaseId: string;
    ownerDid?: string;
    workspaceId?: string;
  }): Promise<void> {
    const key = `${input.sessionId}\0${input.leaseId}`;
    const token = this.leaseTokens.get(key);
    try {
      await this.requestJson<{ ok: boolean }>(
        'POST',
        '/kl/v1/lease/release',
        {
          sessionId: input.sessionId,
          leaseId: input.leaseId,
          ownerDid: input.ownerDid,
          workspaceId: input.workspaceId,
        },
        token,
      );
      this.leaseTokens.delete(key);
    } catch (err) {
      // Only discard the lease token on permanent auth/missing errors so transient 503s don't strand renewal.
      if (err instanceof KeyLockerError && (err.status === 401 || err.status === 403 || err.status === 404)) {
        this.leaseTokens.delete(key);
      }
      throw err;
    }
  }

  zeroize(): void {
    this.cachedWorkerTokens.clear();
    this.leaseTokens.clear();
  }
}
