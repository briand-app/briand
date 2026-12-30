import { isRecord } from '@briand/shared/record-schema';
import type { Request } from 'express';

export { FixedWindowRateLimiter, type RateLimitCheckResult } from '@briand/shared/rate-limit';

export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export class EntitlementError extends Error {
  constructor(
    message: string,
    public readonly status = 402,
    public readonly code = 'ENTITLEMENT_REQUIRED',
  ) {
    super(message);
    this.name = 'EntitlementError';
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
