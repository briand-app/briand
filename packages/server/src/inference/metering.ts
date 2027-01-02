import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  formatMeteringErrorMessage,
  isMeteringBucket,
  isMeteringErrorCode,
  type MeteringErrorCode,
  type MeteringUsageCategory,
} from '@briand/shared/account-overview';
import { EntitlementError } from '../http-error.js';

export { EntitlementError };

export const METERING_TASK_ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const MAX_ENTITLEMENT_ERROR_BODY_BYTES = 4_096;

export interface MeteringContext {
  readonly taskId: string;
  readonly category: MeteringUsageCategory;
  /** Registers an idempotent task-release callback invoked when this metering scope exits. */
  readonly registerRelease: (key: string, release: () => Promise<void>) => void;
}

const meteringContextStorage = new AsyncLocalStorage<MeteringContext>();

/** Strictly enforces `/^[A-Za-z0-9._:-]{1,96}$/` for `X-Briand-Task-Id`. */
export function sanitizeMeteringTaskId(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (METERING_TASK_ID_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^A-Za-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
  if (cleaned.length > 0 && cleaned.length <= 96 && METERING_TASK_ID_RE.test(cleaned)) {
    return cleaned;
  }
  const digest = createHash('sha256')
    .update(trimmed || 'task', 'utf8')
    .digest('hex')
    .slice(0, 16);
  const prefix = cleaned.slice(0, 79);
  return prefix ? `${prefix}-${digest}` : `task-${digest}`;
}

export function getMeteringContext(): MeteringContext | undefined {
  return meteringContextStorage.getStore();
}

/**
 * Runs `fn` with an `AsyncLocalStorage` metering context (`taskId`, `category`) and executes
 * all registered `task-release` callbacks in `finally` on completion, error, or cancellation.
 */
export async function runWithMeteringContext<T>(
  input: { taskId: string; category: MeteringUsageCategory },
  fn: () => Promise<T>,
): Promise<T> {
  const taskId = sanitizeMeteringTaskId(input.taskId);
  const releases = new Map<string, () => Promise<void>>();
  const ctx: MeteringContext = {
    taskId,
    category: input.category,
    registerRelease: (key, release) => {
      if (!releases.has(key)) releases.set(key, release);
    },
  };
  try {
    return await meteringContextStorage.run(ctx, fn);
  } finally {
    if (releases.size > 0) {
      await Promise.allSettled([...releases.values()].map(release => release()));
    }
  }
}

async function readBoundedErrorJson(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.body) return null;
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
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (total === 0) return null;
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
      : null;
  } catch {
    return null;
  }
}

/**
 * Parses structured 402/403/429/503 metering error payloads from `briand-private-api` into
 * a dollar-free `EntitlementError` without echoing raw upstream error bodies.
 */
export async function parseEntitlementErrorResponse(response: Response): Promise<EntitlementError | null> {
  if (response.status !== 402 && response.status !== 403 && response.status !== 429 && response.status !== 503) {
    return null;
  }
  const is402 = response.status === 402;
  const ct = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!is402 && !ct.includes('application/json')) return null;

  const source = is402 ? response : response.clone();
  const parsed = await readBoundedErrorJson(source);
  const rawCode = typeof parsed?.code === 'string' ? parsed.code.trim() : '';
  if (!is402 && !isMeteringErrorCode(rawCode)) return null;
  if (!is402) await response.body?.cancel().catch(() => {});

  const code: MeteringErrorCode = isMeteringErrorCode(rawCode) ? rawCode : 'WEEKLY_LIMIT_REACHED';
  const bucket = isMeteringBucket(parsed?.bucket) ? parsed.bucket : undefined;
  const rawResets = typeof parsed?.resetsAt === 'string' ? parsed.resetsAt.trim() : '';
  const resetsAt =
    rawResets.length > 0 && rawResets.length <= 64 && Number.isFinite(Date.parse(rawResets)) ? rawResets : undefined;

  return new EntitlementError(formatMeteringErrorMessage(code, { bucket, resetsAt }), response.status, code, {
    ...(bucket ? { bucket } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  });
}
