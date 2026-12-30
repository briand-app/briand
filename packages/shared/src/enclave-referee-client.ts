import { createHash } from 'node:crypto';
import type { AttestationEvidenceBundle } from './confidential-attestation.js';
import { isLoopbackHost } from './oauth-mcp.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_MARGIN_MS = 60 * 60_000;

export interface EnclaveRefereeStatusResult {
  leaderNodeId: string | null;
  term: number;
  clusterEpoch: number;
  minSafeRevision: number;
  expiresAtMs: number;
  remainingMs: number;
}

export interface EnclaveRefereeLeaseGrant {
  ok: true;
  term: number;
  clusterEpoch: number;
  minSafeRevision: number;
  leaseTtlMs: number;
  expiresAtMs: number;
}

export type EnclaveRefereeAcquireResult =
  | EnclaveRefereeLeaseGrant
  | {
      ok: false;
      reason: 'lease_held' | 'stale_state';
      leaderNodeId?: string | null;
      term: number;
      clusterEpoch: number;
      minSafeRevision: number;
      retryAfterMs?: number;
    };

export type EnclaveRefereeRenewResult = EnclaveRefereeLeaseGrant | { ok: false; reason: 'lease_lost' };

export interface EnclaveRefereeLeaseClient {
  readonly nodeId: string;
  status(options?: { signal?: AbortSignal }): Promise<EnclaveRefereeStatusResult>;
  acquire(input: {
    clusterEpoch: number;
    stateRevision: number;
    allowFreshEpoch?: boolean;
    signal?: AbortSignal;
  }): Promise<EnclaveRefereeAcquireResult>;
  renew(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<EnclaveRefereeRenewResult>;
  release(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<{ ok: boolean }>;
  zeroize?(): void;
}

export type EnclaveErrorFactory = (message: string, code: string, status: number) => Error;

export const defaultEnclaveErrorFactory: EnclaveErrorFactory = (message, code, status) =>
  Object.assign(new Error(message), { code, status });

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

export function validateEnclaveRefereeBaseUrl(
  rawUrl: string,
  options?: { allowLoopback?: boolean; label?: string; createError?: EnclaveErrorFactory },
): string {
  const err = options?.createError ?? defaultEnclaveErrorFactory;
  const label = options?.label ?? 'Referee URL';
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw err(`Invalid ${label}.`, 'INVALID_REFEREE_URL', 500);
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' &&
    !(options?.allowLoopback && parsed.protocol === 'http:' && isLoopbackHost(host))
  ) {
    throw err(`${label} must use HTTPS.`, 'INVALID_REFEREE_URL', 500);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw err(`${label} must not include credentials, query strings, or fragments.`, 'INVALID_REFEREE_URL', 500);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export interface HttpEnclaveRefereeClientOptions {
  baseUrl: string;
  nodeId: string;
  nodeIdPattern?: RegExp;
  zone: string;
  instanceId: string;
  pkFieldName: 'pkKL' | 'pkIngress';
  pkValue: string;
  challengePath: string;
  authPath: string;
  leasePath: string;
  label?: string;
  generateSelfBundle: (input: {
    challengeB: string;
    pkB: string;
    sessionId: string;
  }) => Promise<AttestationEvidenceBundle>;
  allowLoopback?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  createError?: EnclaveErrorFactory;
}

/**
 * Shared TDX-attested client for Cloudflare `private-api` Referee Durable Objects
 * (reused by both `@briand/key-locker` and `@briand/mcp-ingress`).
 */
export class HttpEnclaveRefereeClient implements EnclaveRefereeLeaseClient {
  readonly baseUrl: string;
  readonly nodeId: string;
  protected readonly createError: EnclaveErrorFactory;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private cachedToken?: { token: string; expiresAtMs: number };
  private tokenRefreshInFlight?: Promise<string>;
  private zeroized = false;

  constructor(private readonly options: HttpEnclaveRefereeClientOptions) {
    this.createError = options.createError ?? defaultEnclaveErrorFactory;
    if (options.nodeIdPattern && !options.nodeIdPattern.test(options.nodeId)) {
      throw this.createError(`Invalid nodeId "${options.nodeId}".`, 'INVALID_NODE_ID', 500);
    }
    this.baseUrl = validateEnclaveRefereeBaseUrl(options.baseUrl, {
      allowLoopback: options.allowLoopback,
      label: options.label,
      createError: this.createError,
    });
    this.nodeId = options.nodeId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  private requestJson(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    opts?: { bearerToken?: string; signal?: AbortSignal },
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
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
      this.tokenRefreshInFlight.catch(() => {});
      return current.token;
    }
    return this.tokenRefreshInFlight;
  }

  private async fetchFreshToken(): Promise<string> {
    const chalRes = await this.requestJson('POST', this.options.challengePath, { nodeId: this.nodeId });
    if (!chalRes.ok) {
      await chalRes.body?.cancel().catch(() => {});
      throw this.createError(`Referee challenge failed (${chalRes.status}).`, 'REFEREE_UNAVAILABLE', 503);
    }
    const chal = (await chalRes.json().catch(() => undefined)) as
      | { challengeB?: unknown; relayPkB?: unknown }
      | undefined;
    if (
      typeof chal?.challengeB !== 'string' ||
      !chal.challengeB ||
      typeof chal.relayPkB !== 'string' ||
      !chal.relayPkB
    ) {
      throw this.createError('Malformed Referee challenge response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    const evidence = await this.options.generateSelfBundle({
      challengeB: chal.challengeB,
      pkB: chal.relayPkB,
      sessionId: this.nodeId,
    });
    const quoteHash = createHash('sha256').update(Buffer.from(evidence.quote, 'base64url')).digest('hex');
    const authRes = await this.requestJson('POST', this.options.authPath, {
      challengeB: chal.challengeB,
      nodeId: this.nodeId,
      zone: this.options.zone,
      instanceId: this.options.instanceId,
      [this.options.pkFieldName]: this.options.pkValue,
      quoteHash,
      evidence,
    });
    if (!authRes.ok) {
      const errBody = (await authRes.json().catch(() => ({}))) as { code?: string; error?: string };
      throw this.createError(
        errBody.error ?? `Referee TDX auth failed (${authRes.status}).`,
        errBody.code ?? 'REFEREE_AUTH_FAILED',
        authRes.status,
      );
    }
    const auth = (await authRes.json().catch(() => undefined)) as
      | { refereeToken?: unknown; expiresAtMs?: unknown }
      | undefined;
    if (
      typeof auth?.refereeToken !== 'string' ||
      !auth.refereeToken ||
      typeof auth.expiresAtMs !== 'number' ||
      !Number.isFinite(auth.expiresAtMs)
    ) {
      throw this.createError('Malformed Referee auth response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    if (!this.zeroized) {
      this.cachedToken = { token: auth.refereeToken, expiresAtMs: auth.expiresAtMs };
    }
    return auth.refereeToken;
  }

  protected async authedJsonRequest(
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ res: Response; parsed: Record<string, unknown>; isObject: boolean }> {
    const attempt = async (forceRefresh: boolean) =>
      this.requestJson(method, path, body, { bearerToken: await this.ensureToken(forceRefresh), signal });
    let res = await attempt(false);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      this.cachedToken = undefined;
      res = await attempt(true);
    }
    const raw = await res.json().catch(() => undefined);
    const isObject = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
    return { res, parsed: (isObject ? raw : {}) as Record<string, unknown>, isObject };
  }

  private async postLease<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const { res, parsed, isObject } = await this.authedJsonRequest('POST', this.options.leasePath, body, signal);
    if (!isObject && (res.ok || res.status === 409)) {
      throw this.createError('Malformed Referee lease response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    if (!res.ok && res.status !== 409) {
      throw this.createError(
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
      throw this.createError('Malformed Referee conflict response.', 'INVALID_REFEREE_RESPONSE', 502);
    }
    if (res.ok) {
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
          throw this.createError('Malformed Referee lease response.', 'INVALID_REFEREE_RESPONSE', 502);
        }
      } else if (action === 'status') {
        if (!isNonNegInt(parsed.term) || !isNonNegInt(parsed.clusterEpoch) || !isNonNegInt(parsed.minSafeRevision)) {
          throw this.createError('Malformed Referee status response.', 'INVALID_REFEREE_RESPONSE', 502);
        }
      } else if (action === 'release' && parsed.ok !== true) {
        throw this.createError('Malformed Referee release response.', 'INVALID_REFEREE_RESPONSE', 502);
      }
    }
    return parsed as T;
  }

  status(options?: { signal?: AbortSignal }): Promise<EnclaveRefereeStatusResult> {
    return this.postLease<EnclaveRefereeStatusResult>({ action: 'status' }, options?.signal);
  }

  acquire(input: {
    clusterEpoch: number;
    stateRevision: number;
    allowFreshEpoch?: boolean;
    signal?: AbortSignal;
  }): Promise<EnclaveRefereeAcquireResult> {
    return this.postLease<EnclaveRefereeAcquireResult>(
      {
        action: 'acquire',
        clusterEpoch: input.clusterEpoch,
        stateRevision: input.stateRevision,
        ...(input.allowFreshEpoch ? { allowFreshEpoch: true } : {}),
      },
      input.signal,
    );
  }

  renew(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<EnclaveRefereeRenewResult> {
    return this.postLease<EnclaveRefereeRenewResult>(
      { action: 'renew', term: input.term, minSafeRevision: input.minSafeRevision },
      input.signal,
    );
  }

  release(input: { term: number; minSafeRevision: number; signal?: AbortSignal }): Promise<{ ok: boolean }> {
    return this.postLease<{ ok: boolean }>(
      { action: 'release', term: input.term, minSafeRevision: input.minSafeRevision },
      input.signal,
    );
  }

  zeroize(): void {
    this.zeroized = true;
    this.cachedToken = undefined;
    this.tokenRefreshInFlight = undefined;
  }
}
