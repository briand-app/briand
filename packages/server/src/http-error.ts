import type { EntitlementErrorBucket, EntitlementErrorCode } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { Request } from 'express';

export { FixedWindowRateLimiter, type RateLimitCheckResult } from '@briand/shared/rate-limit';
export type { EntitlementErrorBucket, EntitlementErrorCode };

export interface EntitlementErrorMeta {
  bucket?: EntitlementErrorBucket;
  resetsAt?: string;
  isFinalWeek?: boolean;
  aiExpiresAt?: string;
}

export const ENTITLEMENT_ERROR_CODES = new Set<EntitlementErrorCode>([
  'WEEKLY_LIMIT_REACHED',
  'BACKGROUND_RESERVE_REACHED',
  'BACKGROUND_HOLD_BUSY',
  'COMPLETION_BUFFER_EXHAUSTED',
  'DREAM_SAFETY_CAP_REACHED',
  'AI_PLAN_EXPIRED',
  'ACCOUNT_SUSPENDED',
  'VM_SEAT_REQUIRED',
  'SESSION_SPEND_CAP_EXCEEDED',
  'DAILY_SPEND_CAP_EXCEEDED',
  'TOO_MANY_CONCURRENT_TASKS',
  'OPERATOR_CAPACITY_LIMIT',
]);

export function isEntitlementErrorCode(code?: string): code is EntitlementErrorCode {
  return typeof code === 'string' && ENTITLEMENT_ERROR_CODES.has(code as EntitlementErrorCode);
}

export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class EntitlementError extends Error {
  readonly bucket?: EntitlementErrorBucket;
  readonly resetsAt?: string;
  readonly isFinalWeek?: boolean;
  readonly aiExpiresAt?: string;

  constructor(
    message: string,
    public readonly status = 402,
    public readonly code = 'WEEKLY_LIMIT_REACHED',
    meta?: EntitlementErrorMeta,
  ) {
    super(message);
    this.name = 'EntitlementError';
    if (meta?.bucket !== undefined) this.bucket = meta.bucket;
    if (meta?.resetsAt !== undefined) this.resetsAt = meta.resetsAt;
    if (meta?.isFinalWeek !== undefined) this.isFinalWeek = meta.isFinalWeek;
    if (meta?.aiExpiresAt !== undefined) this.aiExpiresAt = meta.aiExpiresAt;
  }

  toEntitlementMeta(): EntitlementErrorMeta {
    return {
      ...(this.bucket !== undefined ? { bucket: this.bucket } : {}),
      ...(this.resetsAt !== undefined ? { resetsAt: this.resetsAt } : {}),
      ...(this.isFinalWeek !== undefined ? { isFinalWeek: this.isFinalWeek } : {}),
      ...(this.aiExpiresAt !== undefined ? { aiExpiresAt: this.aiExpiresAt } : {}),
    };
  }

  toResponseBody(): {
    error: string;
    code: string;
    bucket?: EntitlementErrorBucket;
    resetsAt?: string;
    isFinalWeek?: boolean;
    aiExpiresAt?: string;
  } {
    return {
      error: this.message,
      code: this.code,
      ...this.toEntitlementMeta(),
    };
  }
}

export interface OwnerAuth {
  account(req: Request): string | undefined;
  principal(req: Request): string | undefined;
  requireManagement(req: Request, options?: { fresh?: boolean }): Promise<string>;
}

export function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

export function requireText(value: unknown, label: string, max = 32000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TurnError(400, `${label} must contain 1–${max} characters.`);
  }
  return value;
}

export function requireExactFields(value: unknown, keys: readonly string[]): asserts value is Record<string, any> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) {
    throw new TurnError(400, 'Unsupported request fields.');
  }
}
