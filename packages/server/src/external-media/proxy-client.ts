import { MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES } from '@briand/shared/attachments';
import type {
  ExternalImageResolution,
  ExternalMediaAspectRatio,
  ExternalMediaKind,
  ExternalVideoDurationSeconds,
  ExternalVideoResolution,
} from '@briand/shared/external-media';
import { isRecord } from '@briand/shared/record-schema';

/** Max JSON response size for base64 image responses (18 MiB JSON body + small metadata margin). */
export const MAX_IMAGE_PROXY_RESPONSE_BYTES = 18 * 1024 * 1024 + 64 * 1024;
const MAX_CONTROL_JSON_BYTES = 256 * 1024;
const MIN_RETRY_AFTER_SEC = 5;
const MAX_RETRY_AFTER_SEC = 60;
const DEFAULT_ACK_RETRY_BACKOFF_MS: readonly number[] = [250, 750];

export type ProxyMediaBillingStatus = 'reserved' | 'settled' | 'released';
export type ProxyMediaBillingReason =
  | 'completed'
  | 'closed_unsubmitted'
  | 'rejected'
  | 'stream_interrupted'
  | 'unresolved_timeout'
  | 'failed_provider'
  | 'cancelled_provider'
  | 'expired';
export type ProxyMediaProviderStatus = 'submitting' | 'accepted' | 'completed' | 'failed' | 'expired' | 'unresolved';

export interface StoredProxyMediaPurchase {
  purchaseId: string;
  accountId?: string;
  workspaceId?: string;
  kind: ExternalMediaKind;
  model: string;
  catalogVersion: string;
  providerOnly: string[];
  dataCollection: 'deny';
  approvalDigest?: string;
  submitDeadlineAtMs: number;
  ceilingMicroUsd: number;
  estimatedMicroUsd: number;
  accountingDayUtc?: string;
  billing: ProxyMediaBillingStatus;
  billingReason?: ProxyMediaBillingReason;
  providerCostMicroUsd?: number;
  userDebitMicroUsd?: number;
  provider: ProxyMediaProviderStatus;
  abandoned?: boolean;
  providerJobId?: string;
  providerPollPath?: string;
  providerContentUrl?: string;
  providerExpiresAtMs?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
  unresolvedCutoffAtMs?: number;
  dedupRetainUntilMs?: number;
}

export interface ImageGenerateProxyRequest {
  purchaseId: string;
  approvalDigest: string;
  submitDeadlineAtMs: number;
  prompt: string;
  model: string;
  aspectRatio: ExternalMediaAspectRatio;
  resolution?: ExternalImageResolution;
  catalogVersion: string;
  expectedCeilingMicroUsd: number;
  providerOnly: string[];
  dataCollection: 'deny';
}

export type ImageGenerateProxyResponse =
  | {
      outcome: 'completed';
      purchaseId: string;
      model: string;
      b64Json: string;
      ceilingMicroUsd: number;
      userDebitMicroUsd: number;
      settlement?: 'pending_ack' | 'settled';
    }
  | {
      outcome: 'existing';
      purchase: StoredProxyMediaPurchase;
    };

export interface AckImageDeliveryResult {
  purchase: StoredProxyMediaPurchase;
  settlement?: 'deferred_to_cron';
}

export interface VideoSubmitProxyRequest {
  purchaseId: string;
  approvalDigest: string;
  submitDeadlineAtMs: number;
  prompt: string;
  model: string;
  aspectRatio: ExternalMediaAspectRatio;
  resolution: ExternalVideoResolution;
  durationSeconds: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  catalogVersion: string;
  expectedCeilingMicroUsd: number;
  providerOnly: string[];
  dataCollection: 'deny';
}

export interface VideoSubmitProxyResponse {
  outcome: 'accepted' | 'existing';
  purchase: StoredProxyMediaPurchase;
}

export interface CancelPurchaseProxyRequest {
  suppressIfSubmitted: boolean;
  kind?: ExternalMediaKind;
  model?: string;
  catalogVersion?: string;
}

export interface CancelPurchaseProxyResponse {
  outcome: 'closed_unsubmitted' | 'existing' | 'already_reserved';
  purchase: StoredProxyMediaPurchase;
}

export class ExternalMediaProxyError extends Error {
  readonly bucket?: 'private_ai' | 'image_gen' | 'video_gen' | 'dream' | 'safety';
  readonly resetsAt?: string;
  readonly isFinalWeek?: boolean;
  readonly aiExpiresAt?: string;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number,
    meta?: {
      bucket?: 'private_ai' | 'image_gen' | 'video_gen' | 'dream' | 'safety';
      resetsAt?: string;
      isFinalWeek?: boolean;
      aiExpiresAt?: string;
    },
  ) {
    super(message);
    this.name = 'ExternalMediaProxyError';
    if (meta?.bucket !== undefined) this.bucket = meta.bucket;
    if (meta?.resetsAt !== undefined) this.resetsAt = meta.resetsAt;
    if (meta?.isFinalWeek !== undefined) this.isFinalWeek = meta.isFinalWeek;
    if (meta?.aiExpiresAt !== undefined) this.aiExpiresAt = meta.aiExpiresAt;
  }
}

export interface ExternalMediaProxy {
  generateImage(
    req: ImageGenerateProxyRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ImageGenerateProxyResponse>;
  ackImageDelivery(purchaseId: string, options?: { signal?: AbortSignal }): Promise<AckImageDeliveryResult>;
  submitVideo(req: VideoSubmitProxyRequest, options?: { signal?: AbortSignal }): Promise<VideoSubmitProxyResponse>;
  getPurchase(
    purchaseId: string,
    options?: { poll?: boolean; signal?: AbortSignal },
  ): Promise<StoredProxyMediaPurchase>;
  downloadVideoContent(
    purchaseId: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ bytes: Uint8Array; contentType?: string }>;
  cancelPurchase(
    purchaseId: string,
    body: CancelPurchaseProxyRequest,
    options?: { signal?: AbortSignal },
  ): Promise<CancelPurchaseProxyResponse>;
}

export interface ExternalMediaProxyClientOptions {
  baseUrl: string;
  sessionId: string;
  getToken: () => string | undefined;
  fetchImpl?: typeof fetch;
  imageTimeoutMs?: number;
  ackTimeoutMs?: number;
  ackRetryBackoffMs?: readonly number[];
  videoSubmitTimeoutMs?: number;
  pollTimeoutMs?: number;
  downloadTimeoutMs?: number;
  cancelTimeoutMs?: number;
}

function isRetryableAckError(err: unknown, outerSignal?: AbortSignal): boolean {
  if (outerSignal?.aborted) return false;
  if (err instanceof ExternalMediaProxyError) {
    if (err.code === 'UNEXPECTED_REDIRECT') return false;
    return err.status >= 500 || err.status === 429 || err.status === 408;
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('External media proxy request aborted.'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('External media proxy request aborted.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(timeoutMs: number, outerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return outerSignal ? AbortSignal.any([outerSignal, timeoutSignal]) : timeoutSignal;
}

function parseRetryAfterSeconds(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.max(MIN_RETRY_AFTER_SEC, Math.min(MAX_RETRY_AFTER_SEC, parsed));
}

async function readBoundedBytes(res: Response, maxBytes: number, tooLargeCode: string): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new ExternalMediaProxyError(413, tooLargeCode, 'External media payload exceeded the size limit.');
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new ExternalMediaProxyError(413, tooLargeCode, 'External media payload exceeded the size limit.');
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ExternalMediaProxyError(413, tooLargeCode, 'External media payload exceeded the size limit.');
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function parseErrorResponse(res: Response): Promise<ExternalMediaProxyError> {
  const retryAfterSec = res.status === 429 ? parseRetryAfterSeconds(res) : undefined;
  let code = `PROXY_HTTP_${res.status}`;
  let message = `External media proxy returned HTTP ${res.status}.`;
  const meta: {
    bucket?: 'private_ai' | 'image_gen' | 'video_gen' | 'dream' | 'safety';
    resetsAt?: string;
    isFinalWeek?: boolean;
    aiExpiresAt?: string;
  } = {};
  try {
    const bytes = await readBoundedBytes(res, 16 * 1024, 'ERROR_BODY_TOO_LARGE');
    if (bytes.byteLength > 0) {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (typeof parsed.code === 'string' && parsed.code.trim()) code = parsed.code.trim();
      if (typeof parsed.error === 'string' && parsed.error.trim()) message = parsed.error.trim();
      else if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.trim();
      if (
        parsed.bucket === 'private_ai' ||
        parsed.bucket === 'image_gen' ||
        parsed.bucket === 'video_gen' ||
        parsed.bucket === 'dream' ||
        parsed.bucket === 'safety'
      ) {
        meta.bucket = parsed.bucket;
      }
      if (
        typeof parsed.resetsAt === 'string' &&
        parsed.resetsAt.trim().length <= 64 &&
        Number.isFinite(Date.parse(parsed.resetsAt))
      ) {
        meta.resetsAt = parsed.resetsAt.trim();
      }
      if (typeof parsed.isFinalWeek === 'boolean') {
        meta.isFinalWeek = parsed.isFinalWeek;
      }
      if (
        typeof parsed.aiExpiresAt === 'string' &&
        parsed.aiExpiresAt.trim().length <= 64 &&
        Number.isFinite(Date.parse(parsed.aiExpiresAt))
      ) {
        meta.aiExpiresAt = parsed.aiExpiresAt.trim();
      }
    }
  } catch {
    /* ignore malformed error body */
  }
  return new ExternalMediaProxyError(res.status, code, message, retryAfterSec, meta);
}

function assertStoredPurchase(value: unknown): StoredProxyMediaPurchase {
  if (
    !isRecord(value) ||
    typeof value.purchaseId !== 'string' ||
    (value.kind !== 'image' && value.kind !== 'video') ||
    typeof value.model !== 'string' ||
    (value.billing !== 'reserved' && value.billing !== 'settled' && value.billing !== 'released') ||
    typeof value.provider !== 'string'
  ) {
    throw new ExternalMediaProxyError(502, 'INVALID_PROXY_RESPONSE', 'Malformed media purchase payload from proxy.');
  }
  return value as unknown as StoredProxyMediaPurchase;
}

/**
 * Dedicated worker -> Cloudflare `private-api` HTTP client for `/v1/external-media/*`.
 * Zero OpenRouter URLs, zero `TinfoilEhbpTransport` coupling, bounded response reads,
 * and `redirect: 'manual'` on every call.
 */
export class ExternalMediaProxyClient implements ExternalMediaProxy {
  private readonly root: string;
  private readonly fetchImpl: typeof fetch;
  private readonly imageTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly ackRetryBackoffMs: readonly number[];
  private readonly videoSubmitTimeoutMs: number;
  private readonly pollTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly cancelTimeoutMs: number;

  constructor(private readonly options: ExternalMediaProxyClientOptions) {
    this.root = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.imageTimeoutMs = options.imageTimeoutMs ?? 120_000;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 20_000;
    this.ackRetryBackoffMs = options.ackRetryBackoffMs ? [...options.ackRetryBackoffMs] : DEFAULT_ACK_RETRY_BACKOFF_MS;
    this.videoSubmitTimeoutMs = options.videoSubmitTimeoutMs ?? 60_000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 35_000;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 120_000;
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? 20_000;
  }

  private headers(includeJsonContentType: boolean): Record<string, string> {
    const token = this.options.getToken();
    if (!token) {
      throw new ExternalMediaProxyError(503, 'NO_WORKER_TOKEN', 'Worker proxy token is unavailable.');
    }
    return {
      Authorization: `Bearer ${token}`,
      'X-Briand-Session-Id': this.options.sessionId,
      ...(includeJsonContentType ? { 'Content-Type': 'application/json' } : {}),
    };
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body: unknown | undefined,
    timeoutMs: number,
    maxResponseBytes: number,
    outerSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.root}${path}`, {
      method,
      headers: this.headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: combineSignals(timeoutMs, outerSignal),
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new ExternalMediaProxyError(502, 'UNEXPECTED_REDIRECT', 'External media proxy attempted a redirect.');
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const bytes = await readBoundedBytes(res, maxResponseBytes, 'MEDIA_OUTPUT_TOO_LARGE');
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ExternalMediaProxyError(502, 'INVALID_PROXY_RESPONSE', 'External media proxy returned invalid JSON.');
    }
    if (!isRecord(parsed)) {
      throw new ExternalMediaProxyError(502, 'INVALID_PROXY_RESPONSE', 'External media proxy returned malformed JSON.');
    }
    return parsed;
  }

  async generateImage(
    req: ImageGenerateProxyRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ImageGenerateProxyResponse> {
    const payload = await this.requestJson(
      'POST',
      '/v1/external-media/images',
      req,
      this.imageTimeoutMs,
      MAX_IMAGE_PROXY_RESPONSE_BYTES,
      options?.signal,
    );
    if (payload.outcome === 'existing') {
      return { outcome: 'existing', purchase: assertStoredPurchase(payload.purchase) };
    }
    if (
      payload.outcome === 'completed' &&
      typeof payload.purchaseId === 'string' &&
      typeof payload.model === 'string' &&
      typeof payload.b64Json === 'string' &&
      typeof payload.ceilingMicroUsd === 'number' &&
      typeof payload.userDebitMicroUsd === 'number'
    ) {
      const settlement =
        payload.settlement === 'pending_ack' || payload.settlement === 'settled' ? payload.settlement : undefined;
      return {
        outcome: 'completed',
        purchaseId: payload.purchaseId,
        model: payload.model,
        b64Json: payload.b64Json,
        ceilingMicroUsd: payload.ceilingMicroUsd,
        userDebitMicroUsd: payload.userDebitMicroUsd,
        ...(settlement ? { settlement } : {}),
      };
    }
    throw new ExternalMediaProxyError(502, 'INVALID_PROXY_RESPONSE', 'Malformed image generation response from proxy.');
  }

  /**
   * Sends the idempotent image delivery receipt AFTER the worker has parsed, validated,
   * and persisted the encrypted image attachment in DWN. Retries bounded times on transient
   * network/5xx errors without ever re-submitting `POST /v1/external-media/images`.
   */
  async ackImageDelivery(purchaseId: string, options?: { signal?: AbortSignal }): Promise<AckImageDeliveryResult> {
    const maxAttempts = this.ackRetryBackoffMs.length + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (options?.signal?.aborted) {
        throw options.signal.reason ?? new Error('External media delivery acknowledgment aborted.');
      }
      try {
        const payload = await this.requestJson(
          'POST',
          `/v1/external-media/purchases/${encodeURIComponent(purchaseId)}/ack-delivery`,
          { outcome: 'delivered' },
          this.ackTimeoutMs,
          MAX_CONTROL_JSON_BYTES,
          options?.signal,
        );
        if (payload.ok !== true) {
          throw new ExternalMediaProxyError(
            502,
            'INVALID_PROXY_RESPONSE',
            'Malformed image delivery acknowledgment response from proxy.',
          );
        }
        const purchase = assertStoredPurchase(payload.purchase);
        const settlement = payload.settlement === 'deferred_to_cron' ? 'deferred_to_cron' : undefined;
        return {
          purchase,
          ...(settlement ? { settlement } : {}),
        };
      } catch (err) {
        lastError = err;
        if (attempt + 1 >= maxAttempts || !isRetryableAckError(err, options?.signal)) {
          throw err;
        }
        const delayMs = this.ackRetryBackoffMs[attempt] ?? 0;
        await sleepAbortable(delayMs, options?.signal);
      }
    }
    throw lastError;
  }

  async submitVideo(
    req: VideoSubmitProxyRequest,
    options?: { signal?: AbortSignal },
  ): Promise<VideoSubmitProxyResponse> {
    const payload = await this.requestJson(
      'POST',
      '/v1/external-media/videos',
      req,
      this.videoSubmitTimeoutMs,
      MAX_CONTROL_JSON_BYTES,
      options?.signal,
    );
    if (payload.outcome !== 'accepted' && payload.outcome !== 'existing') {
      throw new ExternalMediaProxyError(
        502,
        'INVALID_PROXY_RESPONSE',
        'Malformed video submission response from proxy.',
      );
    }
    return {
      outcome: payload.outcome,
      purchase: assertStoredPurchase(payload.purchase),
    };
  }

  async getPurchase(
    purchaseId: string,
    options?: { poll?: boolean; signal?: AbortSignal },
  ): Promise<StoredProxyMediaPurchase> {
    const query = options?.poll ? '?poll=1' : '';
    const payload = await this.requestJson(
      'GET',
      `/v1/external-media/purchases/${encodeURIComponent(purchaseId)}${query}`,
      undefined,
      this.pollTimeoutMs,
      MAX_CONTROL_JSON_BYTES,
      options?.signal,
    );
    return assertStoredPurchase(payload.purchase);
  }

  async downloadVideoContent(
    purchaseId: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ bytes: Uint8Array; contentType?: string }> {
    const res = await this.fetchImpl(
      `${this.root}/v1/external-media/purchases/${encodeURIComponent(purchaseId)}/content`,
      {
        method: 'GET',
        headers: this.headers(false),
        redirect: 'manual',
        signal: combineSignals(this.downloadTimeoutMs, options?.signal),
      },
    );
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new ExternalMediaProxyError(
        502,
        'UNEXPECTED_REDIRECT',
        'External media content download attempted a redirect.',
      );
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const bytes = await readBoundedBytes(res, MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES, 'MEDIA_OUTPUT_TOO_LARGE');
    const contentType = res.headers.get('content-type') ?? undefined;
    return { bytes, ...(contentType ? { contentType } : {}) };
  }

  async cancelPurchase(
    purchaseId: string,
    body: CancelPurchaseProxyRequest,
    options?: { signal?: AbortSignal },
  ): Promise<CancelPurchaseProxyResponse> {
    const payload = await this.requestJson(
      'POST',
      `/v1/external-media/purchases/${encodeURIComponent(purchaseId)}/cancel`,
      body,
      this.cancelTimeoutMs,
      MAX_CONTROL_JSON_BYTES,
      options?.signal,
    );
    if (
      payload.outcome !== 'closed_unsubmitted' &&
      payload.outcome !== 'existing' &&
      payload.outcome !== 'already_reserved'
    ) {
      throw new ExternalMediaProxyError(
        502,
        'INVALID_PROXY_RESPONSE',
        'Malformed cancel purchase response from proxy.',
      );
    }
    return {
      outcome: payload.outcome,
      purchase: assertStoredPurchase(payload.purchase),
    };
  }
}
