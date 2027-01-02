import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import type { MeteringUsageCategory } from '@briand/shared/account-overview';
import { computeTinfoilMicroUsd, type TinfoilTokenUsageInput } from '@briand/shared/tinfoil-pricing';
import {
  AttestationError,
  ConfigurationError,
  NetworkError,
  RouterHTTPClient,
  SDK_VERSION,
  findTinfoilError,
  type AttestationFetcher,
  type Fetch,
  type OnVerificationAttempt,
  type Policy,
  type RouterAttestationFetcher,
  type VerificationAttempt,
  type VerificationReport,
  type VerifiedFacts,
} from 'tinfoil';
import {
  EntitlementError,
  getMeteringContext,
  parseEntitlementErrorResponse,
  sanitizeMeteringTaskId,
} from './metering.js';
import {
  BRIAND_METER_ID_HEADER,
  BRIAND_TASK_ID_HEADER,
  BRIAND_USAGE_CATEGORY_HEADER,
  DEFAULT_ALLOWED_ENCLAVE_HOSTS,
  DEFAULT_MAX_FRESHNESS_AGE_MS,
  DEFAULT_TINFOIL_MODELS,
  ENCLAVE_URL_HEADER,
  OUTBOUND_PROXY_ALLOWED_HEADER_SET,
  PINNED_TINFOIL_SDK_VERSION,
  TINFOIL_REALTIME_WS_GATE,
  approvedModelSet,
  buildTrustDisclosure,
  canonicalTinfoilRouterOrigin,
  isAllowedDefaultTinfoilRouterHost,
  isCanonicalEnclaveHost,
  isOpenRouterHost,
  normalizeProxyUrl,
  resolveApprovedProxyPath,
  sanitizeEhbpJsonBody,
  type ApprovedBlindProxyPath,
  type TinfoilModelAllowlist,
  type TinfoilTransportMode,
  type TinfoilTrustDisclosure,
} from './tinfoil-config.js';

interface ActiveCallMeter {
  readonly taskId: string;
  readonly category: MeteringUsageCategory;
  meterId?: string;
}

interface PendingMeterSettlement {
  readonly meterId?: string;
  readonly taskId: string;
  readonly category: MeteringUsageCategory;
  readonly ownsTaskRelease: boolean;
  settled: boolean;
}

const activeCallMeterStorage = new AsyncLocalStorage<ActiveCallMeter>();
export const USER_ABORT_HOLD_MICRO_USD = 50_000;
const SETTLE_RETRY_DELAYS_MS = [250, 750] as const;

const isUserAbortSignal = (signal?: AbortSignal, userSignal?: AbortSignal | null): boolean =>
  userSignal === null
    ? false
    : userSignal
      ? userSignal.aborted
      : Boolean(signal?.aborted && (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError');

export type TinfoilErrorCode =
  | 'TINFOIL_UNCONFIGURED'
  | 'TINFOIL_SDK_VERSION_MISMATCH'
  | 'TINFOIL_ENDPOINT_REJECTED'
  | 'TINFOIL_ENCLAVE_URL_INVALID'
  | 'TINFOIL_PROXY_REDIRECT'
  | 'TINFOIL_ATTESTATION_FAILED'
  | 'TINFOIL_EXPIRED_COLLATERAL'
  | 'TINFOIL_CLOCK_SKEW'
  | 'TINFOIL_MODEL_NOT_ALLOWED'
  | 'TINFOIL_HOSTED_TOOL_FORBIDDEN'
  | 'TINFOIL_REALTIME_GATED'
  | 'TINFOIL_NETWORK_ERROR'
  | 'TINFOIL_STREAM_INTERRUPTED'
  | 'TINFOIL_PROVIDER_ERROR'
  | 'TINFOIL_ABORTED'
  | 'TINFOIL_TIMEOUT';

/**
 * Operator-safe error class for confidential Tinfoil inference.
 * Never carries plaintext prompts, raw provider bodies, headers, URLs with queries/userinfo,
 * `inputBytes`, `generationId`, or raw underlying exception messages.
 */
export class TinfoilEhbpError extends Error {
  constructor(
    public readonly code: TinfoilErrorCode,
    public readonly status = code === 'TINFOIL_ABORTED' || code === 'TINFOIL_TIMEOUT'
      ? 408
      : code === 'TINFOIL_MODEL_NOT_ALLOWED' || code === 'TINFOIL_HOSTED_TOOL_FORBIDDEN'
        ? 400
        : code === 'TINFOIL_REALTIME_GATED'
          ? 501
          : 503,
    public readonly retryable = false,
  ) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = 'TinfoilEhbpError';
  }
}

const SAFE_ERROR_MESSAGES: Readonly<Record<TinfoilErrorCode, string>> = Object.freeze({
  TINFOIL_UNCONFIGURED: 'Verified confidential inference is not configured.',
  TINFOIL_SDK_VERSION_MISMATCH: 'The confidential inference SDK version does not match the pinned build.',
  TINFOIL_ENDPOINT_REJECTED: 'The confidential inference endpoint is not permitted.',
  TINFOIL_ENCLAVE_URL_INVALID: 'The enclave routing header failed verification.',
  TINFOIL_PROXY_REDIRECT: 'The confidential inference proxy returned a disallowed redirect.',
  TINFOIL_ATTESTATION_FAILED: 'The inference enclave failed attestation verification.',
  TINFOIL_EXPIRED_COLLATERAL: 'The inference enclave verification evidence has expired.',
  TINFOIL_CLOCK_SKEW: 'The system clock is outside the valid confidential verification window.',
  TINFOIL_MODEL_NOT_ALLOWED: 'The requested model is not in the approved confidential allowlist.',
  TINFOIL_HOSTED_TOOL_FORBIDDEN: 'Provider-hosted tools are disabled in confidential mode.',
  TINFOIL_REALTIME_GATED: TINFOIL_REALTIME_WS_GATE.reason,
  TINFOIL_NETWORK_ERROR: 'Verified confidential inference could not be reached.',
  TINFOIL_STREAM_INTERRUPTED: 'The confidential inference stream ended before completion.',
  TINFOIL_PROVIDER_ERROR: 'Verified confidential inference could not complete this request.',
  TINFOIL_ABORTED: 'The request was stopped.',
  TINFOIL_TIMEOUT: 'Verified confidential inference took too long.',
});

/** Allowlisted proxy telemetry only — zero `inputBytes`, `generationId`, bodies, headers, or raw diagnostics. */
export interface TinfoilProxyTelemetryEvent {
  readonly path: ApprovedBlindProxyPath | 'blocked';
  readonly status?: number;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly errorCode?: TinfoilErrorCode;
  readonly errorCategory?: 'configuration' | 'network' | 'attestation' | 'http';
}

export interface TinfoilVerificationPins {
  /** Minimum acceptable wall clock time (image build date floor). */
  readonly buildDateFloor?: Date;
  /** Maximum acceptable remaining freshness window (default 7 days). */
  readonly maxFreshnessAgeMs?: number;
  /** Optional pinned release code digests (SHA-256 hex). */
  readonly expectedCodeDigests?: readonly string[];
  /** Custom additional verified-facts check (throw to fail closed). */
  readonly extraCheck?: (facts: VerifiedFacts) => void | Promise<void>;
}

export interface TinfoilEhbpTransportOptions {
  /**
   * Required blind proxy base URL (e.g. `https://private-api.briand.app/tinfoil`).
   * Must use HTTPS (loopback HTTP allowed only when `allowLoopbackProxyForTests` is true).
   */
  readonly proxyURL: string;
  /**
   * Short-lived worker bearer token authenticated by the Cloudflare blind proxy
   * (proxy strips it and injects `TINFOIL_API_KEY`). Must never be an OpenRouter key.
   */
  readonly workerProxyToken: string | (() => string | Promise<string>);
  /** Optional opaque session ID sent as `X-Briand-Session-Id` (required by `private-api.briand.app` blind proxy). */
  readonly sessionId?: string;
  /** Routing mode (only `'router-ehbp'` is supported). */
  readonly mode?: TinfoilTransportMode;
  /** Exact enclave hosts allowed in `X-Tinfoil-Enclave-Url` (default `['inference.tinfoil.sh']` + `router-N.tinfoil.sh`). */
  readonly allowedEnclaveHosts?: readonly string[];
  /** Approved model allowlist (default `DEFAULT_TINFOIL_MODELS`). */
  readonly models?: Partial<TinfoilModelAllowlist>;
  /** Verifier policy (pinnedRegisters, freshnessMaxAgeMs, artifacts). */
  readonly policy?: Policy;
  /** Additional local pin and clock checks enforced before sealing any payload. */
  readonly pins?: TinfoilVerificationPins;
  /** Optional attestation relays pointing at the blind proxy (prevents direct IP disclosure). */
  readonly fetchAttestation?: AttestationFetcher;
  readonly fetchRouterAttestation?: RouterAttestationFetcher;
  /** Optional base fetch implementation carrying already-sealed requests to the blind proxy. */
  readonly fetch?: Fetch;
  /** Optional clock override (used by guest clock-sanity enforcement and unit tests). */
  readonly now?: () => Date;
  /** Optional telemetry sink receiving strictly allowlisted operational fields only. */
  readonly onTelemetry?: (event: TinfoilProxyTelemetryEvent) => void;
  /** Optional verification-attempt callback (do NOT forward raw error messages to operator logs). */
  readonly onVerificationAttempt?: OnVerificationAttempt;
  readonly signal?: AbortSignal;
  /**
   * Strictly for local EHBP mock enclave test harnesses. MUST remain false/unset in production.
   * Permits `http://127.0.0.1` / `localhost` proxyURLs and loopback enclave test hostnames.
   */
  readonly allowLoopbackProxyForTests?: boolean;
}

/** Verifies the loaded `tinfoil` package matches the exact pinned build version. */
export function verifyPinnedSdkVersion(actualVersion: string = SDK_VERSION): void {
  if (actualVersion !== PINNED_TINFOIL_SDK_VERSION) {
    throw new TinfoilEhbpError('TINFOIL_SDK_VERSION_MISMATCH', 500, false);
  }
}

/** Rejects empty or OpenRouter-formatted tokens so OpenRouter credentials can never enter the guest. */
export function validateWorkerProxyToken(token: string): string {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!trimmed || /[\r\n]/.test(trimmed)) {
    throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
  }
  if (/^sk-or-/i.test(trimmed)) {
    throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 500, false);
  }
  return trimmed;
}

/** Strictly validates `X-Tinfoil-Enclave-Url` against the verified enclave and allowlist. */
export function validateEnclaveUrlHeader(
  rawHeaderValue: string | null,
  expectedEnclaveHost: string,
  allowedHosts: ReadonlySet<string>,
  allowLoopbackForTests = false,
  useDefaultRouterHostMatcher = false,
): string {
  if (!rawHeaderValue || rawHeaderValue.trim() !== rawHeaderValue || /[\r\n,\s]/.test(rawHeaderValue)) {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawHeaderValue);
  } catch {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  if (parsed.protocol !== 'https:') {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  if (isOpenRouterHost(parsed.hostname)) {
    throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 502, false);
  }
  const normalizedHost = parsed.port
    ? `${parsed.hostname}:${parsed.port}`.toLowerCase()
    : parsed.hostname.toLowerCase();
  const expectedNormalized = expectedEnclaveHost.toLowerCase();
  const allowedByExplicitSet = allowedHosts.has(normalizedHost);
  const allowedByDefaultRouter = useDefaultRouterHostMatcher && isAllowedDefaultTinfoilRouterHost(normalizedHost);
  if (
    !isCanonicalEnclaveHost(normalizedHost, allowLoopbackForTests) ||
    normalizedHost !== expectedNormalized ||
    (!allowedByExplicitSet && !allowedByDefaultRouter)
  ) {
    throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
  }
  if (allowedByDefaultRouter) {
    const canonical = canonicalTinfoilRouterOrigin(normalizedHost);
    if (!canonical) {
      throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 502, false);
    }
    return canonical;
  }
  return `https://${normalizedHost}`;
}

/** Strips every non-allowlisted outbound header before sending to the blind proxy. */
export function sanitizeProxyHeaders(
  inputHeaders: Headers,
  workerToken: string,
  expectedEnclaveHost: string,
  allowedHosts: ReadonlySet<string>,
  allowLoopbackForTests: boolean,
  useDefaultRouterHostMatcher = false,
): Headers {
  const rawEnclaveUrl = inputHeaders.get(ENCLAVE_URL_HEADER);
  const validatedEnclaveUrl = validateEnclaveUrlHeader(
    rawEnclaveUrl,
    expectedEnclaveHost,
    allowedHosts,
    allowLoopbackForTests,
    useDefaultRouterHostMatcher,
  );
  const clean = new Headers();
  for (const [key, value] of inputHeaders.entries()) {
    const lower = key.toLowerCase();
    if (!OUTBOUND_PROXY_ALLOWED_HEADER_SET.has(lower)) continue;
    if (lower === 'authorization' || lower === ENCLAVE_URL_HEADER) continue;
    clean.set(lower, value);
  }
  clean.set('authorization', `Bearer ${workerToken}`);
  clean.set('x-tinfoil-enclave-url', validatedEnclaveUrl);
  return clean;
}

/** Converts structured 402/403/429/503 metering proxy responses into a dollar-free `EntitlementError`. */
export async function maybeThrowTinfoilEntitlementError(response: Response): Promise<void> {
  const err = await parseEntitlementErrorResponse(response);
  if (err) throw err;
}

function findErrorInCauseChain<T extends Error>(error: unknown, ctor: new (...args: never[]) => T): T | undefined {
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur; depth += 1) {
    if (cur instanceof ctor) return cur;
    cur = typeof cur === 'object' && 'cause' in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}

function findEntitlementError(error: unknown): EntitlementError | undefined {
  return findErrorInCauseChain(error, EntitlementError);
}

/** Maps any SDK or runtime error to a redacted `TinfoilEhbpError`. */
export function redactTinfoilError(error: unknown, signal?: AbortSignal): TinfoilEhbpError {
  const ehbp = findErrorInCauseChain(error, TinfoilEhbpError);
  if (ehbp) return ehbp;
  if (signal?.aborted) {
    return new TinfoilEhbpError('TINFOIL_ABORTED', 408, false);
  }
  const sdk = findTinfoilError(error);
  if (sdk) {
    if (sdk.category === 'attestation') {
      const msg = sdk.message.toLowerCase();
      if (msg.includes('expir')) {
        return new TinfoilEhbpError('TINFOIL_EXPIRED_COLLATERAL', 503, false);
      }
      if (msg.includes('clock')) {
        return new TinfoilEhbpError('TINFOIL_CLOCK_SKEW', 503, false);
      }
      return new TinfoilEhbpError('TINFOIL_ATTESTATION_FAILED', 503, false);
    }
    if (sdk.category === 'configuration') {
      return new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
    }
    if (sdk.category === 'network') {
      if (sdk.message.toLowerCase().includes('redirect')) {
        return new TinfoilEhbpError('TINFOIL_PROXY_REDIRECT', 502, false);
      }
      if (sdk.message.toLowerCase().includes('ended')) {
        return new TinfoilEhbpError('TINFOIL_STREAM_INTERRUPTED', 502, false);
      }
      return new TinfoilEhbpError('TINFOIL_NETWORK_ERROR', 503, false);
    }
  }
  return new TinfoilEhbpError('TINFOIL_PROVIDER_ERROR', 502, false);
}

/** Enforces build-date clock floor, freshness expiry, and optional digest pins on verified facts. */
export async function verifyTinfoilFacts(
  facts: VerifiedFacts,
  pins: TinfoilVerificationPins | undefined,
  now: () => Date,
): Promise<void> {
  const currentMs = now().getTime();
  if (!Number.isFinite(currentMs)) {
    throw new TinfoilEhbpError('TINFOIL_CLOCK_SKEW', 503, false);
  }
  if (pins?.buildDateFloor) {
    if (currentMs < pins.buildDateFloor.getTime()) {
      throw new TinfoilEhbpError('TINFOIL_CLOCK_SKEW', 503, false);
    }
  }
  const expiresAt = facts.freshnessExpiresAt;
  if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()) || currentMs >= expiresAt.getTime()) {
    throw new TinfoilEhbpError('TINFOIL_EXPIRED_COLLATERAL', 503, false);
  }
  const maxAgeMs = pins?.maxFreshnessAgeMs ?? DEFAULT_MAX_FRESHNESS_AGE_MS;
  if (expiresAt.getTime() - currentMs > maxAgeMs + 5 * 60_000) {
    throw new TinfoilEhbpError('TINFOIL_EXPIRED_COLLATERAL', 503, false);
  }
  if (pins?.expectedCodeDigests?.length) {
    const allowed = new Set(pins.expectedCodeDigests.map(d => d.toLowerCase()));
    if (!facts.codeDigest || !allowed.has(facts.codeDigest.toLowerCase())) {
      throw new TinfoilEhbpError('TINFOIL_ATTESTATION_FAILED', 503, false);
    }
  }
  if (pins?.extraCheck) {
    await pins.extraCheck(facts);
  }
}

/** Narrow interface shared by real `tinfoil` HTTP clients and the local EHBP mock enclave test harness. */
export interface TinfoilUnderlyingClient {
  readonly fetch: Fetch;
  readonly baseURL: string;
  readonly enclave: string;
  ensureVerified(options?: { signal?: AbortSignal }): Promise<VerificationReport>;
  currentVerification?(): VerificationReport | undefined;
  lastVerificationAttempt?(): VerificationAttempt | undefined;
  close(): Promise<void>;
}

/**
 * Verifies the enclave via the pinned `tinfoil@2.1.0` SDK explicitly configured for EHBP
 * through the Cloudflare blind proxy. Strictly fails closed with zero OpenRouter fallback.
 */
export class TinfoilEhbpTransport {
  readonly mode: TinfoilTransportMode;
  readonly trustDisclosure: TinfoilTrustDisclosure;
  readonly models: Readonly<TinfoilModelAllowlist>;
  readonly allowedModels: ReadonlySet<string>;
  readonly proxyOrigin: string;
  readonly proxyBasePath: string;
  readonly proxyHref: string;
  readonly allowedEnclaveHosts: ReadonlySet<string>;
  private readonly useDefaultRouterHostMatcher: boolean;
  private readonly now: () => Date;
  private readonly pins?: TinfoilVerificationPins;
  private readonly resolveToken: () => Promise<string>;
  private readonly sessionId?: string;
  private readonly baseFetch: Fetch;
  private readonly pendingSettlements = new WeakMap<Response, PendingMeterSettlement>();
  #sessionCacheSecret: string;
  private closed = false;

  private constructor(
    private readonly client: TinfoilUnderlyingClient,
    config: {
      mode: TinfoilTransportMode;
      trustDisclosure: TinfoilTrustDisclosure;
      models: Readonly<TinfoilModelAllowlist>;
      proxyHref: string;
      proxyOrigin: string;
      proxyBasePath: string;
      allowedEnclaveHosts: ReadonlySet<string>;
      useDefaultRouterHostMatcher: boolean;
      resolveToken: () => Promise<string>;
      sessionId?: string;
      baseFetch: Fetch;
      sessionCacheSecret: string;
      now: () => Date;
      pins?: TinfoilVerificationPins;
    },
  ) {
    this.mode = config.mode;
    this.trustDisclosure = config.trustDisclosure;
    this.models = config.models;
    this.allowedModels = approvedModelSet(config.models);
    this.proxyHref = config.proxyHref;
    this.proxyOrigin = config.proxyOrigin;
    this.proxyBasePath = config.proxyBasePath;
    this.allowedEnclaveHosts = config.allowedEnclaveHosts;
    this.useDefaultRouterHostMatcher = config.useDefaultRouterHostMatcher;
    this.resolveToken = config.resolveToken;
    this.sessionId = config.sessionId;
    this.baseFetch = config.baseFetch;
    this.#sessionCacheSecret = config.sessionCacheSecret;
    this.now = config.now;
    this.pins = config.pins;
  }

  get enclaveHost(): string {
    return this.client.enclave;
  }

  /** Creates a verified router-EHBP transport backed strictly by the pinned `tinfoil@2.1.0` SDK. */
  static async create(options: TinfoilEhbpTransportOptions): Promise<TinfoilEhbpTransport> {
    verifyPinnedSdkVersion();
    const prepared = prepareTransportConfig(options);
    let activeClient: TinfoilUnderlyingClient | undefined;
    const guardedFetch = createGuardedProxyFetch({
      proxyOrigin: prepared.proxyOrigin,
      proxyBasePath: prepared.proxyBasePath,
      allowedEnclaveHosts: prepared.allowedEnclaveHosts,
      useDefaultRouterHostMatcher: prepared.useDefaultRouterHostMatcher,
      allowLoopbackProxyForTests: prepared.allowLoopbackProxyForTests,
      resolveToken: prepared.resolveToken,
      sessionId: prepared.sessionId,
      getEnclaveHost: () => activeClient?.enclave || '',
      baseFetch: options.fetch,
      onTelemetry: options.onTelemetry,
    });

    const verificationCheck = async (facts: VerifiedFacts) => {
      await verifyTinfoilFacts(facts, options.pins, prepared.now);
    };

    try {
      activeClient = await RouterHTTPClient.create({
        transport: { kind: 'ehbp', proxyURL: prepared.proxyHref, fetch: guardedFetch },
        userCacheSecret: prepared.sessionCacheSecret,
        policy: options.policy,
        verificationCheck,
        onVerificationAttempt: options.onVerificationAttempt,
        fetchAttestation: options.fetchAttestation,
        fetchRouterAttestation: options.fetchRouterAttestation,
        signal: options.signal,
      });
    } catch (error) {
      throw redactTinfoilError(error, options.signal);
    }

    // Fail closed if the discovered enclave is outside the pinned allowlist.
    if (!isPreparedHostAllowed(prepared, activeClient.enclave)) {
      await activeClient.close().catch(() => {});
      throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 503, false);
    }

    return new TinfoilEhbpTransport(activeClient, {
      ...prepared,
      baseFetch: options.fetch ?? ((input, init) => fetch(input, init)),
      pins: options.pins,
    });
  }

  /**
   * Test-only constructor allowing local real-EHBP mock enclave harnesses to inject a client
   * whose underlying HTTP transport still runs through `createGuardedProxyFetch`, full body
   * sanitization, header allowlisting, redirect rejection, and pin/clock checks.
   * Refuses non-loopback proxies unless `allowLoopbackProxyForTests: true`.
   */
  static async createWithClientFactoryForTests(
    options: TinfoilEhbpTransportOptions,
    factory: (ctx: {
      guardedFetch: Fetch;
      proxyHref: string;
      verificationCheck: (facts: VerifiedFacts) => Promise<void>;
    }) => Promise<TinfoilUnderlyingClient>,
  ): Promise<TinfoilEhbpTransport> {
    if (!options.allowLoopbackProxyForTests) {
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 500, false);
    }
    verifyPinnedSdkVersion();
    const prepared = prepareTransportConfig(options);
    let activeClient: TinfoilUnderlyingClient | undefined;
    const guardedFetch = createGuardedProxyFetch({
      proxyOrigin: prepared.proxyOrigin,
      proxyBasePath: prepared.proxyBasePath,
      allowedEnclaveHosts: prepared.allowedEnclaveHosts,
      useDefaultRouterHostMatcher: prepared.useDefaultRouterHostMatcher,
      allowLoopbackProxyForTests: true,
      resolveToken: prepared.resolveToken,
      sessionId: prepared.sessionId,
      getEnclaveHost: () => activeClient?.enclave || '',
      baseFetch: options.fetch,
      onTelemetry: options.onTelemetry,
    });
    const verificationCheck = async (facts: VerifiedFacts) => {
      await verifyTinfoilFacts(facts, options.pins, prepared.now);
    };
    try {
      activeClient = await factory({ guardedFetch, proxyHref: prepared.proxyHref, verificationCheck });
      const report = await activeClient.ensureVerified({ signal: options.signal });
      if (!report.verifiedFacts) throw new AttestationError('missing verified facts');
      await verificationCheck(report.verifiedFacts);
      if (!isPreparedHostAllowed(prepared, activeClient.enclave)) {
        throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 503, false);
      }
    } catch (error) {
      await activeClient?.close().catch(() => {});
      throw redactTinfoilError(error, options.signal);
    }
    return new TinfoilEhbpTransport(activeClient, {
      ...prepared,
      baseFetch: options.fetch ?? ((input, init) => fetch(input, init)),
      pins: options.pins,
    });
  }

  /** Asserts that `/v1/realtime` WebSockets remain gated in confidential blind-proxy mode. */
  assertRealtimeWebSocketAllowed(): never {
    throw new TinfoilEhbpError('TINFOIL_REALTIME_GATED', 501, false);
  }

  /** Verifies model membership in the pinned allowlist before constructing or sealing a request. */
  assertModelAllowed(model: string): string {
    const trimmed = typeof model === 'string' ? model.trim() : '';
    if (!trimmed || !this.allowedModels.has(trimmed)) {
      throw new TinfoilEhbpError('TINFOIL_MODEL_NOT_ALLOWED', 400, false);
    }
    return trimmed;
  }

  /** Re-checks enclave attestation and clock/collateral freshness before any request body is sealed. */
  async ensureVerified(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    try {
      const report = await this.client.ensureVerified({ signal });
      if (!report.verifiedFacts) {
        throw new TinfoilEhbpError('TINFOIL_ATTESTATION_FAILED', 503, false);
      }
      await verifyTinfoilFacts(report.verifiedFacts, this.pins, this.now);
      if (
        !isPreparedHostAllowed(
          {
            allowedEnclaveHosts: this.allowedEnclaveHosts,
            useDefaultRouterHostMatcher: this.useDefaultRouterHostMatcher,
          },
          this.client.enclave,
        )
      ) {
        throw new TinfoilEhbpError('TINFOIL_ENCLAVE_URL_INVALID', 503, false);
      }
    } catch (error) {
      throw redactTinfoilError(error, signal);
    }
  }

  /** Sends a sanitized JSON request over the verified EHBP transport. */
  async postJson(
    path: ApprovedBlindProxyPath,
    body: Record<string, unknown>,
    options: { signal?: AbortSignal; userSignal?: AbortSignal | null; accept?: string; isolateCache?: boolean } = {},
  ): Promise<Response> {
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    await this.ensureVerified(options.signal);
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    let serializedBody: string;
    try {
      const sanitized = sanitizeEhbpJsonBody(path, body, {
        allowedModels: this.allowedModels,
        userCacheSecret: options.isolateCache ? undefined : this.#sessionCacheSecret,
      });
      if (sanitized.rejectedReason === 'model-not-allowed') {
        throw new TinfoilEhbpError('TINFOIL_MODEL_NOT_ALLOWED', 400, false);
      }
      if (sanitized.rejectedReason === 'hosted-tool-forbidden') {
        throw new TinfoilEhbpError('TINFOIL_HOSTED_TOOL_FORBIDDEN', 400, false);
      }
      serializedBody = JSON.stringify(sanitized.body);
    } catch (error) {
      if (error instanceof TinfoilEhbpError) throw error;
      throw redactTinfoilError(error, options.signal);
    }
    const url = new URL(path.replace(/^\//, ''), this.proxyHref);
    const headers = new Headers({
      'Content-Type': 'application/json',
      ...(options.accept ? { Accept: options.accept } : {}),
    });
    return this.dispatchMeteredFetch(
      () =>
        this.client.fetch(url.href, {
          method: 'POST',
          headers,
          body: serializedBody,
          redirect: 'manual',
          signal: options.signal,
        }),
      options.signal,
      options.userSignal,
    );
  }

  /** Sends a multipart/form-data request (used by `/v1/audio/transcriptions`) over verified EHBP. */
  async postFormData(
    path: ApprovedBlindProxyPath,
    form: FormData,
    options: { model: string; signal?: AbortSignal },
  ): Promise<Response> {
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    this.assertModelAllowed(options.model);
    if (path !== '/v1/audio/transcriptions') {
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 400, false);
    }
    await this.ensureVerified(options.signal);
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    const url = new URL(path.replace(/^\//, ''), this.proxyHref);
    return this.dispatchMeteredFetch(
      () =>
        this.client.fetch(url.href, {
          method: 'POST',
          body: form,
          redirect: 'manual',
          signal: options.signal,
        }),
      options.signal,
    );
  }

  /** Settles a metered 2xx response via `POST /v1/metering/settle` (idempotent; best-effort). */
  async settleResponse(
    response: Response,
    options: {
      model?: string;
      usage?: TinfoilTokenUsageInput;
      actualMicroUsd?: number;
      failed?: boolean;
    } = {},
  ): Promise<void> {
    const handle = this.pendingSettlements.get(response);
    if (!handle || handle.settled) return;
    handle.settled = true;
    const actualMicroUsd =
      typeof options.actualMicroUsd === 'number' &&
      Number.isFinite(options.actualMicroUsd) &&
      options.actualMicroUsd >= 0
        ? Math.round(options.actualMicroUsd)
        : options.model
          ? computeTinfoilMicroUsd(options.model, options.usage)
          : 0;
    try {
      if (handle.meterId) {
        await this.postMeteringControl('/v1/metering/settle', {
          requestId: handle.meterId,
          taskId: handle.taskId,
          category: handle.category,
          actualMicroUsd,
          ...(options.failed ? { failed: true } : {}),
        });
      }
    } finally {
      if (handle.ownsTaskRelease) {
        await this.releaseTask(handle.taskId, handle.category);
      }
    }
  }

  /** Releases an in-flight multi-call task slot via `POST /v1/metering/task-release`. */
  async releaseTask(taskId: string, category?: MeteringUsageCategory): Promise<void> {
    await this.postMeteringControl('/v1/metering/task-release', {
      taskId: sanitizeMeteringTaskId(taskId),
      ...(category ? { category } : {}),
    });
  }

  private async postMeteringControl(
    path: '/v1/metering/settle' | '/v1/metering/task-release',
    payload: Record<string, unknown>,
  ): Promise<void> {
    const delays = path === '/v1/metering/settle' ? SETTLE_RETRY_DELAYS_MS : [];
    const body = JSON.stringify(payload);
    for (let i = 0; i <= delays.length; i += 1) {
      try {
        const token = await this.resolveToken();
        const headers = new Headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
        if (this.sessionId) headers.set('x-briand-session-id', this.sessionId);
        const res = await this.baseFetch(`${this.proxyOrigin}${path}`, {
          method: 'POST',
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel().catch(() => {});
        if (res.status < 500 || res.status >= 600) return;
      } catch (error) {
        if (error instanceof TinfoilEhbpError) return;
      }
      if (i < delays.length) await new Promise<void>(resolve => setTimeout(resolve, delays[i]!));
    }
  }

  private async dispatchMeteredFetch(
    sendFetch: () => Promise<Response>,
    signal?: AbortSignal,
    userSignal?: AbortSignal | null,
  ): Promise<Response> {
    const parentCtx = getMeteringContext();
    const taskId = parentCtx ? parentCtx.taskId : sanitizeMeteringTaskId(`call-${randomUUID()}`);
    const category: MeteringUsageCategory = parentCtx ? parentCtx.category : 'interactive';
    const ownsTaskRelease = !parentCtx;
    const callMeter: ActiveCallMeter = { taskId, category };

    // CRITICAL: Register multi-call task-release BEFORE fetch() so a first-call 503/error never leaks a slot.
    if (parentCtx) {
      parentCtx.registerRelease(`${this.proxyOrigin}\0${taskId}\0${category}`, () =>
        this.releaseTask(taskId, category),
      );
    }

    let response: Response;
    try {
      response = await activeCallMeterStorage.run(callMeter, sendFetch);
    } catch (error) {
      if (callMeter.meterId) {
        const userAborted = isUserAbortSignal(signal, userSignal);
        await this.postMeteringControl('/v1/metering/settle', {
          requestId: callMeter.meterId,
          taskId,
          category,
          actualMicroUsd: userAborted ? USER_ABORT_HOLD_MICRO_USD : 0,
          ...(userAborted ? {} : { failed: true }),
        });
      }
      if (ownsTaskRelease) {
        await this.releaseTask(taskId, category);
      }
      const entitlement = findEntitlementError(error);
      if (entitlement) throw entitlement;
      throw redactTinfoilError(error, signal);
    }

    try {
      await maybeThrowTinfoilEntitlementError(response);
    } catch (error) {
      if (ownsTaskRelease) {
        await this.releaseTask(taskId, category);
      }
      throw error;
    }

    const meterId = callMeter.meterId ?? response.headers.get(BRIAND_METER_ID_HEADER)?.trim() ?? undefined;
    if (response.ok) {
      this.pendingSettlements.set(response, {
        meterId,
        taskId,
        category,
        ownsTaskRelease,
        settled: false,
      });
    } else if (ownsTaskRelease) {
      await this.releaseTask(taskId, category);
    }
    return response;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.#sessionCacheSecret = '';
    await this.client.close();
  }
}

function isPreparedHostAllowed(
  prepared: { allowedEnclaveHosts: ReadonlySet<string>; useDefaultRouterHostMatcher: boolean },
  host: string,
): boolean {
  const lower = host.toLowerCase();
  return (
    prepared.allowedEnclaveHosts.has(lower) ||
    (prepared.useDefaultRouterHostMatcher && isAllowedDefaultTinfoilRouterHost(lower))
  );
}

function prepareTransportConfig(options: TinfoilEhbpTransportOptions) {
  const allowLoopbackProxyForTests = options.allowLoopbackProxyForTests === true;
  let proxy: { href: string; origin: string; basePath: string };
  try {
    proxy = normalizeProxyUrl(options.proxyURL, allowLoopbackProxyForTests);
  } catch {
    throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
  }
  if (options.mode !== undefined && options.mode !== 'router-ehbp') {
    throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 400, false);
  }
  const mode: TinfoilTransportMode = 'router-ehbp';
  const useDefaultRouterHostMatcher = options.allowedEnclaveHosts === undefined;
  const rawAllowedHosts = options.allowedEnclaveHosts ?? DEFAULT_ALLOWED_ENCLAVE_HOSTS;
  if (!rawAllowedHosts.length) {
    throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
  }
  const allowedEnclaveHosts = new Set<string>();
  for (const host of rawAllowedHosts) {
    const normalized = host.toLowerCase();
    if (!isCanonicalEnclaveHost(normalized, allowLoopbackProxyForTests)) {
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
    }
    allowedEnclaveHosts.add(normalized);
  }
  const models: Readonly<TinfoilModelAllowlist> = Object.freeze({
    ...DEFAULT_TINFOIL_MODELS,
    ...options.models,
    extraApproved: options.models?.extraApproved ?? DEFAULT_TINFOIL_MODELS.extraApproved,
  });
  if (typeof options.workerProxyToken === 'string') {
    validateWorkerProxyToken(options.workerProxyToken);
  }
  const resolveToken = async (): Promise<string> => {
    const raw =
      typeof options.workerProxyToken === 'function' ? await options.workerProxyToken() : options.workerProxyToken;
    return validateWorkerProxyToken(raw);
  };
  const sessionId = options.sessionId?.trim();
  if (sessionId !== undefined && (!sessionId || /[\r\n\s]/.test(sessionId) || sessionId.length > 128)) {
    throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 400, false);
  }
  const now = options.now ?? (() => new Date());
  const sessionCacheSecret = randomBytes(32).toString('hex');
  const trustDisclosure = buildTrustDisclosure(mode);
  return {
    mode,
    trustDisclosure,
    models,
    proxyHref: proxy.href,
    proxyOrigin: proxy.origin,
    proxyBasePath: proxy.basePath,
    allowedEnclaveHosts,
    useDefaultRouterHostMatcher,
    allowLoopbackProxyForTests,
    resolveToken,
    sessionId,
    sessionCacheSecret,
    now,
  };
}

function createGuardedProxyFetch(config: {
  proxyOrigin: string;
  proxyBasePath: string;
  allowedEnclaveHosts: ReadonlySet<string>;
  useDefaultRouterHostMatcher: boolean;
  allowLoopbackProxyForTests: boolean;
  resolveToken: () => Promise<string>;
  sessionId?: string;
  getEnclaveHost: () => string;
  baseFetch?: Fetch;
  onTelemetry?: (event: TinfoilProxyTelemetryEvent) => void;
}): Fetch {
  const send = config.baseFetch ?? ((input, init) => fetch(input, init));
  const emit = (event: TinfoilProxyTelemetryEvent) => {
    try {
      config.onTelemetry?.(event);
    } catch {
      /* Telemetry failures never alter control flow or leak diagnostics. */
    }
  };
  return async (input, init) => {
    const started = Date.now();
    let requestUrl: URL;
    try {
      requestUrl = new URL(input instanceof Request ? input.url : input instanceof URL ? input.href : String(input));
    } catch {
      emit({
        path: 'blocked',
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_ENDPOINT_REJECTED',
        errorCategory: 'configuration',
      });
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
    }
    if (isOpenRouterHost(requestUrl.hostname) || requestUrl.origin !== config.proxyOrigin) {
      emit({
        path: 'blocked',
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_ENDPOINT_REJECTED',
        errorCategory: 'configuration',
      });
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
    }
    if (requestUrl.pathname === `${config.proxyBasePath}/v1/realtime` || requestUrl.pathname === '/v1/realtime') {
      emit({
        path: 'blocked',
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_REALTIME_GATED',
        errorCategory: 'configuration',
      });
      throw new TinfoilEhbpError('TINFOIL_REALTIME_GATED', 501, false);
    }
    const approvedPath = resolveApprovedProxyPath(requestUrl, config.proxyBasePath);
    if (!approvedPath) {
      emit({
        path: 'blocked',
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_ENDPOINT_REJECTED',
        errorCategory: 'configuration',
      });
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 503, false);
    }

    const incomingHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (incomingHeaders.has('upgrade')) {
      emit({
        path: 'blocked',
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_REALTIME_GATED',
        errorCategory: 'configuration',
      });
      throw new TinfoilEhbpError('TINFOIL_REALTIME_GATED', 501, false);
    }

    let cleanHeaders: Headers;
    try {
      const token = await config.resolveToken();
      cleanHeaders = sanitizeProxyHeaders(
        incomingHeaders,
        token,
        config.getEnclaveHost(),
        config.allowedEnclaveHosts,
        config.allowLoopbackProxyForTests,
        config.useDefaultRouterHostMatcher,
      );
      if (config.sessionId) {
        cleanHeaders.set('x-briand-session-id', config.sessionId);
      } else {
        cleanHeaders.delete('x-briand-session-id');
      }
      const activeMeter = activeCallMeterStorage.getStore();
      const fallbackCtx = activeMeter ? undefined : getMeteringContext();
      const taskId = activeMeter?.taskId ?? fallbackCtx?.taskId;
      const category = activeMeter?.category ?? fallbackCtx?.category;
      if (taskId) cleanHeaders.set(BRIAND_TASK_ID_HEADER, taskId);
      else cleanHeaders.delete(BRIAND_TASK_ID_HEADER);
      if (category) cleanHeaders.set(BRIAND_USAGE_CATEGORY_HEADER, category);
      else cleanHeaders.delete(BRIAND_USAGE_CATEGORY_HEADER);
    } catch (error) {
      const redacted = redactTinfoilError(error);
      emit({
        path: approvedPath,
        durationMs: Date.now() - started,
        ok: false,
        errorCode: redacted.code,
        errorCategory: 'configuration',
      });
      throw redacted;
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const body = init?.body ?? (input instanceof Request ? input.body : undefined);
    let response: Response;
    try {
      response = await send(requestUrl.href, {
        method: init?.method ?? (input instanceof Request ? input.method : 'POST'),
        headers: cleanHeaders,
        body,
        redirect: 'manual',
        signal,
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as RequestInit);
    } catch (error) {
      const redacted =
        error instanceof NetworkError || error instanceof ConfigurationError
          ? redactTinfoilError(error, signal ?? undefined)
          : new TinfoilEhbpError(
              signal?.aborted ? 'TINFOIL_ABORTED' : 'TINFOIL_NETWORK_ERROR',
              signal?.aborted ? 408 : 503,
              false,
            );
      emit({
        path: approvedPath,
        durationMs: Date.now() - started,
        ok: false,
        errorCode: redacted.code,
        errorCategory: 'network',
      });
      throw redacted;
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => {});
      emit({
        path: approvedPath,
        status: response.status || 302,
        durationMs: Date.now() - started,
        ok: false,
        errorCode: 'TINFOIL_PROXY_REDIRECT',
        errorCategory: 'network',
      });
      throw new TinfoilEhbpError('TINFOIL_PROXY_REDIRECT', 502, false);
    }

    if (response.status >= 200 && response.status < 300) {
      const activeMeter = activeCallMeterStorage.getStore();
      const meterId = response.headers.get(BRIAND_METER_ID_HEADER)?.trim();
      if (meterId && activeMeter) {
        activeMeter.meterId = meterId;
      }
    }

    emit({
      path: approvedPath,
      status: response.status,
      durationMs: Date.now() - started,
      ok: response.ok,
      ...(!response.ok ? { errorCategory: 'http' as const } : {}),
    });
    // Return 402 untouched through `tinfoil`'s EHBP `deliver()` (which wraps non-TinfoilError
    // throws into NetworkError); `TinfoilEhbpTransport.postJson`/`postFormData` handles 402.
    return response;
  };
}
