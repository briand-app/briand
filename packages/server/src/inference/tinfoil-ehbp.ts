import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  MAX_TINFOIL_SETTLE_MICRO_USD,
  type TinfoilCostResult,
  type TinfoilMeterCostSource,
} from '@briand/shared/tinfoil-pricing';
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
  type EntitlementErrorBucket,
  type EntitlementErrorCode,
  type EntitlementErrorMeta,
} from '../http-error.js';
export type { EntitlementErrorCode };
import { getMeteringContext } from './metering.js';
import {
  DEFAULT_ALLOWED_ENCLAVE_HOSTS,
  DEFAULT_MAX_FRESHNESS_AGE_MS,
  DEFAULT_TINFOIL_MODELS,
  ENCLAVE_URL_HEADER,
  METER_ID_HEADER,
  OUTBOUND_PROXY_ALLOWED_HEADER_SET,
  PINNED_TINFOIL_SDK_VERSION,
  TASK_CATEGORY_HEADER,
  TASK_DONE_HEADER,
  TASK_ID_HEADER,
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
  /** Optional timeout (ms) for `/v1/metering/settle` and `/v1/metering/task-release` (default 5000ms). */
  readonly meteringTimeoutMs?: number;
  /** Optional retry delay (ms) between metering attempts (default 150ms, 1 retry max). */
  readonly meteringRetryDelayMs?: number;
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

const ALLOWED_402_ENTITLEMENT_CODES = new Set<EntitlementErrorCode>([
  'WEEKLY_LIMIT_REACHED',
  'BACKGROUND_RESERVE_REACHED',
  'COMPLETION_BUFFER_EXHAUSTED',
  'DREAM_SAFETY_CAP_REACHED',
  'AI_PLAN_EXPIRED',
  'VM_SEAT_REQUIRED',
]);
const ALLOWED_403_ENTITLEMENT_CODES = new Set<EntitlementErrorCode>(['ACCOUNT_SUSPENDED']);
const ALLOWED_429_ENTITLEMENT_CODES = new Set<EntitlementErrorCode>([
  'BACKGROUND_HOLD_BUSY',
  'SESSION_SPEND_CAP_EXCEEDED',
  'DAILY_SPEND_CAP_EXCEEDED',
  'TOO_MANY_CONCURRENT_TASKS',
]);
const ALLOWED_503_ENTITLEMENT_CODES = new Set<EntitlementErrorCode>(['OPERATOR_CAPACITY_LIMIT']);
const OPERATOR_BREAKER_CODES = new Set<EntitlementErrorCode>([
  'DAILY_SPEND_CAP_EXCEEDED',
  'SESSION_SPEND_CAP_EXCEEDED',
]);
const ALLOWED_ENTITLEMENT_BUCKETS = new Set<EntitlementErrorBucket>([
  'private_ai',
  'image_gen',
  'video_gen',
  'dream',
  'safety',
]);
const MAX_ENTITLEMENT_ERROR_BODY_BYTES = 2_048;

function isEntitlementHttpStatus(status: number): boolean {
  return status === 402 || status === 403 || status === 429 || status === 503;
}

function sanitizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function parseEntitlementBody(raw: Record<string, unknown>): {
  code?: string;
  meta: EntitlementErrorMeta;
} {
  const code = typeof raw.code === 'string' ? raw.code.trim() : undefined;
  const bucket =
    typeof raw.bucket === 'string' && ALLOWED_ENTITLEMENT_BUCKETS.has(raw.bucket as EntitlementErrorBucket)
      ? (raw.bucket as EntitlementErrorBucket)
      : undefined;
  const resetsAt = sanitizeIsoTimestamp(raw.resetsAt);
  const isFinalWeek = typeof raw.isFinalWeek === 'boolean' ? raw.isFinalWeek : undefined;
  const aiExpiresAt = sanitizeIsoTimestamp(raw.aiExpiresAt);
  return {
    code,
    meta: {
      ...(bucket !== undefined ? { bucket } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(isFinalWeek !== undefined ? { isFinalWeek } : {}),
      ...(aiExpiresAt !== undefined ? { aiExpiresAt } : {}),
    },
  };
}

async function readBoundedErrorJson(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ENTITLEMENT_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = MAX_ENTITLEMENT_ERROR_BODY_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remaining) break;
    }
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (total === 0) return undefined;
  try {
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = JSON.parse(new TextDecoder().decode(combined));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function safeEntitlementMessage(code: string, meta: EntitlementErrorMeta): string {
  switch (code) {
    case 'WEEKLY_LIMIT_REACHED':
      if (meta.bucket === 'image_gen') return 'You’ve reached your weekly image generation allowance.';
      if (meta.bucket === 'video_gen') return 'You’ve reached your weekly video generation allowance.';
      if (meta.bucket === 'safety') return 'Background safety check limit reached for this week.';
      return 'You’ve reached your weekly Private AI allowance.';
    case 'BACKGROUND_RESERVE_REACHED':
      return 'Background routines are paused until your weekly Private AI allowance resets.';
    case 'BACKGROUND_HOLD_BUSY':
      return 'Private AI is briefly busy finishing another request. This routine will retry shortly.';
    case 'COMPLETION_BUFFER_EXHAUSTED':
      return 'This task reached the weekly completion limit and paused until your allowance resets.';
    case 'DREAM_SAFETY_CAP_REACHED':
      return 'Memory consolidation paused for this run; it will continue on the next scheduled run.';
    case 'AI_PLAN_EXPIRED':
      return 'Your Private AI plan has expired. Redeem an invite code to continue using Private AI.';
    case 'VM_SEAT_REQUIRED':
      return 'An active Briand workspace plan is required.';
    case 'ACCOUNT_SUSPENDED':
      return 'Your Briand account is currently suspended.';
    case 'SESSION_SPEND_CAP_EXCEEDED':
      return 'Session usage limit reached. Start a new session to continue.';
    case 'DAILY_SPEND_CAP_EXCEEDED':
      return 'Daily usage limit reached. Please try again later.';
    case 'TOO_MANY_CONCURRENT_TASKS':
      return 'Too many concurrent tasks in progress. Please wait for a task to finish.';
    case 'OPERATOR_CAPACITY_LIMIT':
      return 'Private AI is temporarily at capacity. Please try again shortly.';
    default:
      return 'You’ve reached your weekly Private AI allowance.';
  }
}

/**
 * Converts structured HTTP 402, 403 (`ACCOUNT_SUSPENDED`), 429 (`BACKGROUND_HOLD_BUSY`,
 * `SESSION_SPEND_CAP_EXCEEDED`, `DAILY_SPEND_CAP_EXCEEDED`, `TOO_MANY_CONCURRENT_TASKS`),
 * or 503 (`OPERATOR_CAPACITY_LIMIT`) blind-proxy responses into a typed, dollar-free
 * `EntitlementError` without echoing arbitrary provider body text.
 */
export async function maybeThrowTinfoilEntitlementError(response: Response): Promise<void> {
  if (!isEntitlementHttpStatus(response.status)) return;
  if (response.status === 403 || response.status === 429 || response.status === 503) {
    const allowedCodes =
      response.status === 403
        ? ALLOWED_403_ENTITLEMENT_CODES
        : response.status === 429
          ? ALLOWED_429_ENTITLEMENT_CODES
          : ALLOWED_503_ENTITLEMENT_CODES;
    let cloned: Response;
    try {
      cloned = response.clone();
    } catch {
      return;
    }
    const parsed = await readBoundedErrorJson(cloned);
    if (!parsed) return;
    const { code, meta } = parseEntitlementBody(parsed);
    if (!code || !allowedCodes.has(code as EntitlementErrorCode)) return;
    await response.body?.cancel().catch(() => {});
    throw new EntitlementError(safeEntitlementMessage(code, meta), response.status, code, meta);
  }
  const parsed = await readBoundedErrorJson(response);
  const { code: rawCode, meta } = parsed ? parseEntitlementBody(parsed) : { code: undefined, meta: {} };
  if (rawCode && OPERATOR_BREAKER_CODES.has(rawCode as EntitlementErrorCode)) {
    throw new EntitlementError(safeEntitlementMessage(rawCode, meta), 429, rawCode, meta);
  }
  const resolvedCode =
    rawCode && ALLOWED_402_ENTITLEMENT_CODES.has(rawCode as EntitlementErrorCode) ? rawCode : 'WEEKLY_LIMIT_REACHED';
  throw new EntitlementError(safeEntitlementMessage(resolvedCode, meta), 402, resolvedCode, meta);
}

interface MeterCallSlot {
  meterId?: string;
  taskDone: boolean;
  settled: boolean;
}

const meterCallSlotStorage = new AsyncLocalStorage<MeterCallSlot>();

export interface MeterSettlementHandle {
  readonly requestId: string;
  readonly taskDone: boolean;
  readonly settled: boolean;
  settle(cost: TinfoilCostResult): Promise<void>;
}

const METER_HANDLES_BY_RESPONSE = new WeakMap<Response, MeterSettlementHandle>();

export function getMeterHandleForResponse(response: Response): MeterSettlementHandle | undefined {
  return METER_HANDLES_BY_RESPONSE.get(response);
}

/**
 * Settles a metered Tinfoil call captured on `response` (idempotent; no-op if the response
 * carried no `X-Briand-Meter-Id` header or was already settled).
 */
export async function settleResponseMeter(response: Response, cost: TinfoilCostResult): Promise<void> {
  const handle = METER_HANDLES_BY_RESPONSE.get(response);
  if (!handle) return;
  await handle.settle(cost);
}

class TinfoilMeteringClient {
  private readonly pending = new Set<Promise<void>>();
  private readonly settleUrl: string;
  private readonly taskReleaseUrl: string;
  private readonly send: Fetch;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly config: {
      proxyHref: string;
      resolveToken: () => Promise<string>;
      sessionId?: string;
      baseFetch?: Fetch;
      timeoutMs?: number;
      retryDelayMs?: number;
    },
  ) {
    this.settleUrl = new URL('v1/metering/settle', config.proxyHref).href;
    this.taskReleaseUrl = new URL('v1/metering/task-release', config.proxyHref).href;
    this.send = config.baseFetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.retryDelayMs = config.retryDelayMs ?? 150;
  }

  readonly releaseTask = (taskId: string): Promise<void> => {
    const trimmed = taskId.trim();
    if (!trimmed) return Promise.resolve();
    return this.track(this.postWithRetry(this.taskReleaseUrl, { taskId: trimmed }));
  };

  settle(input: {
    requestId: string;
    actualMicroUsd: number;
    costSource: TinfoilMeterCostSource;
    taskDone?: boolean;
  }): Promise<void> {
    const requestId = input.requestId.trim();
    if (!requestId) return Promise.resolve();
    const actualMicroUsd = Math.max(
      0,
      Math.min(
        MAX_TINFOIL_SETTLE_MICRO_USD,
        Number.isFinite(input.actualMicroUsd) ? Math.round(input.actualMicroUsd) : 0,
      ),
    );
    const costSource: TinfoilMeterCostSource =
      input.costSource === 'usage_calculated' ? 'usage_calculated' : 'estimated';
    const body: Record<string, unknown> = {
      requestId,
      actualMicroUsd,
      costSource,
      ...(input.taskDone === true ? { taskDone: true } : {}),
    };
    return this.track(this.postWithRetry(this.settleUrl, body));
  }

  async flush(): Promise<void> {
    if (!this.pending.size) return;
    await Promise.allSettled([...this.pending]);
  }

  private track(op: Promise<void>): Promise<void> {
    this.pending.add(op);
    void op.finally(() => {
      this.pending.delete(op);
    });
    return op;
  }

  private async postWithRetry(url: string, payload: Record<string, unknown>): Promise<void> {
    const serialized = JSON.stringify(payload);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const token = await this.config.resolveToken();
        const headers = new Headers({
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(this.config.sessionId ? { 'x-briand-session-id': this.config.sessionId } : {}),
        });
        const res = await this.send(url, {
          method: 'POST',
          headers,
          body: serialized,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
          return;
        }
      } catch {
        // Retry once on transient network/timeout errors; DO 10m TTL sweep backstops unreached settles.
      }
      if (attempt === 0 && this.retryDelayMs > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, this.retryDelayMs);
          timer.unref?.();
        });
      }
    }
  }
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
  private readonly metering: TinfoilMeteringClient;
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
      sessionCacheSecret: string;
      now: () => Date;
      pins?: TinfoilVerificationPins;
      metering: TinfoilMeteringClient;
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
    this.#sessionCacheSecret = config.sessionCacheSecret;
    this.now = config.now;
    this.pins = config.pins;
    this.metering = config.metering;
  }

  get enclaveHost(): string {
    return this.client.enclave;
  }

  /** Creates a verified router-EHBP transport backed strictly by the pinned `tinfoil@2.1.0` SDK. */
  static async create(options: TinfoilEhbpTransportOptions): Promise<TinfoilEhbpTransport> {
    verifyPinnedSdkVersion();
    const prepared = prepareTransportConfig(options);
    const metering = new TinfoilMeteringClient({
      proxyHref: prepared.proxyHref,
      resolveToken: prepared.resolveToken,
      sessionId: prepared.sessionId,
      baseFetch: options.fetch,
      timeoutMs: options.meteringTimeoutMs,
      retryDelayMs: options.meteringRetryDelayMs,
    });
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
      metering,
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
      pins: options.pins,
      metering,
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
    const metering = new TinfoilMeteringClient({
      proxyHref: prepared.proxyHref,
      resolveToken: prepared.resolveToken,
      sessionId: prepared.sessionId,
      baseFetch: options.fetch,
      timeoutMs: options.meteringTimeoutMs,
      retryDelayMs: options.meteringRetryDelayMs,
    });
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
      metering,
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
      pins: options.pins,
      metering,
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

  private attachMeterHandle(response: Response, slot: MeterCallSlot): void {
    const requestId = slot.meterId;
    if (!requestId) return;
    const taskDone = slot.taskDone;
    const metering = this.metering;
    const handle: MeterSettlementHandle = {
      requestId,
      taskDone,
      get settled() {
        return slot.settled;
      },
      settle: async (cost: TinfoilCostResult) => {
        if (slot.settled) return;
        slot.settled = true;
        await metering.settle({
          requestId,
          actualMicroUsd: cost.actualMicroUsd,
          costSource: cost.costSource,
          ...(taskDone ? { taskDone: true } : {}),
        });
      },
    };
    METER_HANDLES_BY_RESPONSE.set(response, handle);
  }

  /** Sends a sanitized JSON request over the verified EHBP transport. */
  async postJson(
    path: ApprovedBlindProxyPath,
    body: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      accept?: string;
      isolateCache?: boolean;
      estimateFallbackCost?: () => TinfoilCostResult;
    } = {},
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
    const callSlot: MeterCallSlot = { taskDone: false, settled: false };
    try {
      const response = await meterCallSlotStorage.run(callSlot, () =>
        this.client.fetch(url.href, {
          method: 'POST',
          headers,
          body: serializedBody,
          redirect: 'manual',
          signal: options.signal,
        }),
      );
      if (isEntitlementHttpStatus(response.status)) {
        await maybeThrowTinfoilEntitlementError(response);
      }
      if (callSlot.meterId) {
        this.attachMeterHandle(response, callSlot);
      }
      return response;
    } catch (error) {
      if (callSlot.meterId && !callSlot.settled) {
        callSlot.settled = true;
        const fallback = options.estimateFallbackCost
          ? options.estimateFallbackCost()
          : { actualMicroUsd: 0, costSource: 'estimated' as const };
        await this.metering.settle({
          requestId: callSlot.meterId,
          actualMicroUsd: fallback.actualMicroUsd,
          costSource: fallback.costSource,
          ...(callSlot.taskDone ? { taskDone: true } : {}),
        });
      }
      const entitlement = findEntitlementError(error);
      if (entitlement) throw entitlement;
      throw redactTinfoilError(error, options.signal);
    }
  }

  /** Sends a multipart/form-data request (used by `/v1/audio/transcriptions`) over verified EHBP. */
  async postFormData(
    path: ApprovedBlindProxyPath,
    form: FormData,
    options: {
      model: string;
      signal?: AbortSignal;
      estimateFallbackCost?: () => TinfoilCostResult;
    },
  ): Promise<Response> {
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    this.assertModelAllowed(options.model);
    if (path !== '/v1/audio/transcriptions') {
      throw new TinfoilEhbpError('TINFOIL_ENDPOINT_REJECTED', 400, false);
    }
    await this.ensureVerified(options.signal);
    if (this.closed) throw new TinfoilEhbpError('TINFOIL_UNCONFIGURED', 503, false);
    const url = new URL(path.replace(/^\//, ''), this.proxyHref);
    const callSlot: MeterCallSlot = { taskDone: false, settled: false };
    try {
      const response = await meterCallSlotStorage.run(callSlot, () =>
        this.client.fetch(url.href, {
          method: 'POST',
          body: form,
          redirect: 'manual',
          signal: options.signal,
        }),
      );
      if (isEntitlementHttpStatus(response.status)) {
        await maybeThrowTinfoilEntitlementError(response);
      }
      if (callSlot.meterId) {
        this.attachMeterHandle(response, callSlot);
      }
      return response;
    } catch (error) {
      if (callSlot.meterId && !callSlot.settled) {
        callSlot.settled = true;
        const fallback = options.estimateFallbackCost
          ? options.estimateFallbackCost()
          : { actualMicroUsd: 0, costSource: 'estimated' as const };
        await this.metering.settle({
          requestId: callSlot.meterId,
          actualMicroUsd: fallback.actualMicroUsd,
          costSource: fallback.costSource,
          ...(callSlot.taskDone ? { taskDone: true } : {}),
        });
      }
      const entitlement = findEntitlementError(error);
      if (entitlement) throw entitlement;
      throw redactTinfoilError(error, options.signal);
    }
  }

  /** Explicitly releases a multi-round `admittedTasks[taskId]` slot on the proxy. */
  async releaseTask(taskId: string): Promise<void> {
    await this.metering.releaseTask(taskId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.metering.flush();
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
  metering: TinfoilMeteringClient;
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

    const activeMeterCtx = getMeteringContext();
    const effectiveTaskId = activeMeterCtx?.taskId ?? `call-${randomUUID()}`;
    const effectiveCategory = activeMeterCtx?.category ?? 'interactive';
    const effectiveSingleCall = activeMeterCtx ? activeMeterCtx.singleCall : true;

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
      cleanHeaders.set(TASK_ID_HEADER, effectiveTaskId);
      cleanHeaders.set(TASK_CATEGORY_HEADER, effectiveCategory);
      if (effectiveSingleCall) {
        cleanHeaders.set(TASK_DONE_HEADER, '1');
      } else {
        cleanHeaders.delete(TASK_DONE_HEADER);
      }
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
    // Register multi-round task cleanup BEFORE attempting the network request:
    // the blind proxy admits `admittedTasks[taskId]` before upstream dispatch, and on an
    // upstream 5xx, redirect, or network error the proxy releases only the per-call hold.
    // Registering here guarantees `runWithMeteringContext`'s outer `finally` fires
    // `POST /v1/metering/task-release` when the outer task finishes (never early on a failed
    // sub-call that retries internally). Unknown-task releases are 200 no-ops on the proxy.
    if (activeMeterCtx && !activeMeterCtx.singleCall) {
      activeMeterCtx.dispatchedCalls += 1;
      activeMeterCtx.releasers.add(config.metering.releaseTask);
    }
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
      // Capture X-Briand-Meter-Id immediately upon receiving 2xx response headers
      // before response decryption or body streaming so short-timeout/aborted calls never leak holds.
      const meterId = response.headers.get(METER_ID_HEADER)?.trim();
      const callSlot = meterCallSlotStorage.getStore();
      if (meterId && callSlot) {
        callSlot.meterId = meterId;
        callSlot.taskDone = effectiveSingleCall;
      }
    }

    emit({
      path: approvedPath,
      status: response.status,
      durationMs: Date.now() - started,
      ok: response.ok,
      ...(!response.ok ? { errorCategory: 'http' as const } : {}),
    });
    // Return 402/403/429/503 untouched through `tinfoil`'s EHBP `deliver()` (which wraps non-TinfoilError
    // throws into NetworkError); `TinfoilEhbpTransport.postJson`/`postFormData` handles structured denials.
    return response;
  };
}
