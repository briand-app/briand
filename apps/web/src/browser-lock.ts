import { runSerializedByKey } from '@enbox/common';

const fallbackLocks = new Map<string, Promise<void>>();

/**
 * Acquire a cross-tab Web Lock when available, falling back to an in-process
 * per-key queue (for Node tests and non-secure HTTP contexts without `navigator.locks`).
 */
export async function withBrowserLock<T>(lockName: string, operation: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return await navigator.locks.request(lockName, operation);
  }
  return runSerializedByKey(fallbackLocks, lockName, operation);
}
