import { createHash } from 'node:crypto';
import type { AttestationEvidenceBundle } from '../../shared/src/confidential-attestation.js';
import { isLoopbackHost } from './client.js';
import {
  KeyLockerError,
  type KeyLockerRefereeAcquireResult,
  type KeyLockerRefereeClient,
  type KeyLockerRefereeRenewResult,
  type KeyLockerRefereeStatusResult,
} from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;
/** Proactively refresh 12h Referee tokens 60 minutes early (with fallback to the still-valid token on transient failures). */
const TOKEN_REFRESH_MARGIN_MS = 60 * 60_000;

export interface HttpKeyLockerRefereeClientOptions {
  /** Base HTTPS origin of the external Referee (e.g. `https://private-api.briand.app`). */
  baseUrl: string;
  /** Unique per-boot opaque identifier (`kl_<hex>`) so a rebooted empty VM never matches its previous boot's lease. */
  nodeId: string;
  zone: string;
  instanceId: string;
  pkKL: string;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
}

export function validateRefereeBaseUrl(rawUrl: string, options?: { allowLoopback?: boolean }): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new KeyLockerError('Invalid Key Locker Referee URL.', 'INVALID_REFEREE_URL', 500);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' &&
    !(options?.allowLoopback && parsed.protocol === 'http:' && isLoopbackHost(host))
  ) {
    throw new KeyLockerError('Key Locker Referee URL must use HTTPS.', 'INVALID_REFEREE_URL', 500);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new KeyLockerError(
      'Key Locker Referee URL must not include credentials, query strings, or fragments.',
      'INVALID_REFEREE_URL',
      500,
    );
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

/**
 * TDX-attested client for the external Cloudflare `private-api` Referee Durable Object.
 * Authenticates each Key Locker VM boot with a live hardware TDX quote (`role: 'key-locker'`)
 * and acquires/renews/releases the exclusive cluster leader lease.
 */
export class HttpKeyLockerRefereeClient implements KeyLockerRefereeClient {
  readonly baseUrl: string;
  readonly nodeId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private cachedToken?: { token: string; expiresAtMs: number };
  private tokenRefreshInFlight?: Promise<string>;
  private zeroized = false;

  constructor(private readonly options: HttpKeyLockerRefereeClientOptions) {
    this.baseUrl = validateRefereeBaseUrl(options.baseUrl, { allowLoopback: options.allowLoopback });
    this.nodeId = options.nodeId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private async ensureToken(forceRefresh = false): Promise<string> {
    const now = this.nowMs();
    const current = this.cachedToken;
    if (!forceRefresh && current && now + TOKEN_REFRESH_MARGIN_MS < current.expiresAtMs) {
      return current.token;
    }
    if (!this.tokenRefreshInFlight) {
      this.tokenRefreshInFlight = this.fetchFreshToken().finally(() => {
        this.tokenRefreshInFlight = undefined;
      });
    }
    if (!forceRefresh && current && now < current.expiresAtMs) {
      // Proactive refresh must never block a lease renewal (e.g. during a hanging 30s Intel PCS call):
      // kick off background refresh and keep using the still-valid token immediately.
      this.tokenRefreshInFlight.catch(() => {});
      return current.token;
    }
    return await this.tokenRefreshInFlight;
  }

  private postJson(
    path: string,
    body: unknown,
    opts?: { bearerToken?: string; signal?: AbortSignal },
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(opts?.bearerToken ? { Authorization: `Bearer ${opts.bearerToken}` } : {}),
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal,
    });
  }

  private async fetchFreshToken(): Promise<string> {
    const chalRes = await this.postJson('/v1/key-locker/referee/challenge', { nodeId: this.nodeId });
    if (!chalRes.ok) {
      await chalRes.body?.cancel().catch(() => {});
      throw new KeyLockerError(`Referee challenge failed (${chalRes.status}).`, 'REFEREE_UNAVAILABLE', 503);
    }
    const chalParsed = (await chalRes.json().catch(() => undefined)) as
      | { challengeB?: unknown; relayPkB?: unknown }
      | undefined;
    if (
      typeof chalParsed?.challengeB !== 'string' ||
      chalParsed.challengeB.length === 0 ||
      typeof chalParsed?.relayPkB !== 'string' ||
      chalParsed.relayPkB.length === 0
    ) {
      throw new KeyLockerError('Malformed Referee challenge response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    const { challengeB, relayPkB } = chalParsed;
    const evidence = await this.options.generateSelfBundle({
      challengeB,
      pkB: relayPkB,
      sessionId: this.nodeId,
    });
    const quoteHash = createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex');
    const authRes = await this.postJson('/v1/key-locker/referee/auth', {
      challengeB,
      nodeId: this.nodeId,
      zone: this.options.zone,
      instanceId: this.options.instanceId,
      pkKL: this.options.pkKL,
      quoteHash,
      evidence,
    });
    if (!authRes.ok) {
      const errBody = (await authRes.json().catch(() => ({}))) as { code?: string; error?: string };
      throw new KeyLockerError(
        errBody.error ?? `Referee TDX auth failed (${authRes.status}).`,
        errBody.code ?? 'REFEREE_AUTH_FAILED',
        authRes.status,
      );
    }
    const authParsed = (await authRes.json().catch(() => undefined)) as
      | { refereeToken?: unknown; expiresAtMs?: unknown }
      | undefined;
    if (
      typeof authParsed?.refereeToken !== 'string' ||
      authParsed.refereeToken.length === 0 ||
      typeof authParsed?.expiresAtMs !== 'number' ||
      !Number.isFinite(authParsed.expiresAtMs)
    ) {
      throw new KeyLockerError('Malformed Referee auth response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    const { refereeToken, expiresAtMs } = authParsed;
    if (!this.zeroized) {
      this.cachedToken = { token: refereeToken, expiresAtMs };
    }
    return refereeToken;
  }

  private async postLease<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const attempt = async (forceRefresh: boolean): Promise<Response> => {
      const bearerToken = await this.ensureToken(forceRefresh);
      return this.postJson('/v1/key-locker/referee/lease', body, { bearerToken, signal });
    };
    let res = await attempt(false);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      this.cachedToken = undefined;
      res = await attempt(true);
    }
    const parsedRaw = await res.json().catch(() => undefined);
    const isObj = Boolean(parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw));
    if (!isObj && (res.ok || res.status === 409)) {
      throw new KeyLockerError('Malformed Referee lease response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    const parsed = (isObj ? parsedRaw : {}) as Record<string, unknown>;
    if (!res.ok && res.status !== 409) {
      throw new KeyLockerError(
        typeof parsed.error === 'string' ? parsed.error : `Referee lease request failed (${res.status}).`,
        typeof parsed.code === 'string' ? parsed.code : `HTTP_${res.status}`,
        res.status,
      );
    }
    const action = typeof body.action === 'string' ? body.action : '';
    if (
      res.status === 409 &&
      (action === 'status' || parsed.ok !== false || (action !== 'release' && typeof parsed.reason !== 'string'))
    ) {
      throw new KeyLockerError('Malformed Referee conflict response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    if (res.ok) {
      const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
      if (action === 'acquire' || action === 'renew') {
        if (
          parsed.ok !== true ||
          !isPosInt(parsed.term) ||
          (action === 'acquire' && !isPosInt(parsed.clusterEpoch)) ||
          !isNonNegInt(parsed.minSafeRevision) ||
          typeof parsed.leaseTtlMs !== 'number' ||
          !Number.isFinite(parsed.leaseTtlMs) ||
          parsed.leaseTtlMs <= 0
        ) {
          throw new KeyLockerError('Malformed Referee lease response.', 'INVALID_REFEREE_RESPONSE', 502);
        }
      } else if (action === 'status') {
        if (!isNonNegInt(parsed.term) || !isNonNegInt(parsed.clusterEpoch) || !isNonNegInt(parsed.minSafeRevision)) {
          throw new KeyLockerError('Malformed Referee status response.', 'INVALID_REFEREE_RESPONSE', 502);
        }
      } else if (action === 'release' && parsed.ok !== true) {
        throw new KeyLockerError('Malformed Referee release response.', 'INVALID_REFEREE_RESPONSE', 502);
      }
    }
    return parsed as T;
  }

  status(options?: { signal?: AbortSignal }): Promise<KeyLockerRefereeStatusResult> {
    return this.postLease<KeyLockerRefereeStatusResult>({ action: 'status' }, options?.signal);
  }

  acquire(input: {
    clusterEpoch: number;
    stateRevision: number;
    allowFreshEpoch?: boolean;
    signal?: AbortSignal;
  }): Promise<KeyLockerRefereeAcquireResult> {
    return this.postLease<KeyLockerRefereeAcquireResult>(
      {
        action: 'acquire',
        clusterEpoch: input.clusterEpoch,
        stateRevision: input.stateRevision,
        ...(input.allowFreshEpoch ? { allowFreshEpoch: true } : {}),
      },
      input.signal,
    );
  }

  renew(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<KeyLockerRefereeRenewResult> {
    return this.postLease<KeyLockerRefereeRenewResult>(
      {
        action: 'renew',
        term: input.term,
        minSafeRevision: input.minSafeRevision,
      },
      input.signal,
    );
  }

  release(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<{ ok: boolean }> {
    return this.postLease<{ ok: boolean }>(
      {
        action: 'release',
        term: input.term,
        minSafeRevision: input.minSafeRevision,
      },
      input.signal,
    );
  }

  zeroize(): void {
    this.zeroized = true;
    this.cachedToken = undefined;
    this.tokenRefreshInFlight = undefined;
  }
}
