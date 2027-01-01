import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import { isTerminalJob, type BackgroundJob } from '@briand/shared/background-jobs';
import { ApiError } from '../api';
import { gatewayApi } from '../approval-service';
import { watchChanges } from '../change-stream';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import { DEFAULT_WALLET_URL } from '../wallet-config';
import { CLOUD_STORAGE_LIMIT_BYTES, EMPTY_STORAGE_ESTIMATE, type ClientStorageEstimate } from './usage-copy';

export const USAGE_STALE_WINDOW_MS = 60_000;
export const RECOVERY_DEADLINE_BUFFER_MS = 1_500;
export const PENDING_HOLD_BACKOFF_MS = [15_000, 30_000, 60_000] as const;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const STORAGE_ESTIMATE_MAX_PAGES = 10;
const STORAGE_ESTIMATE_PAGE_LIMIT = 200;

/**
 * Returns the earliest upcoming reset/expiry timestamp (`min(resetsAt, aiExpiresAt)`) in epoch ms
 * across the plan and all 3 AI buckets, or `null` if none is present.
 */
export function computeNextRecoveryDeadlineMs(overview: AccountOverviewResponse | null): number | null {
  const plan = overview?.plan;
  if (!plan) return null;
  const candidates: number[] = [];
  const pushIso = (iso: string | null | undefined) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) candidates.push(ms);
  };
  pushIso(plan.aiExpiresAt);
  if (plan.aiActive) {
    pushIso(plan.cycleResetsAt);
    pushIso(plan.buckets.privateAi.resetsAt);
    pushIso(plan.buckets.imageGen.resetsAt);
    pushIso(plan.buckets.videoGen.resetsAt);
  }
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

/**
 * Computes the single `setTimeout` delay (`min(resetsAt, aiExpiresAt) + 1_500 ms`) for automatic
 * open-tab recovery, or `null` if no future recovery timer is needed (or this exact deadline was
 * already refreshed).
 */
export function computeRecoveryTimerDelayMs(
  overview: AccountOverviewResponse | null,
  nowMs: number,
  lastRefreshedDeadlineMs: number | null,
): { deadlineMs: number; delayMs: number } | null {
  const deadlineMs = computeNextRecoveryDeadlineMs(overview);
  if (deadlineMs === null) return null;
  if (lastRefreshedDeadlineMs !== null && deadlineMs <= lastRefreshedDeadlineMs) return null;
  const targetMs = deadlineMs + RECOVERY_DEADLINE_BUFFER_MS;
  const delayMs = Math.max(0, Math.min(MAX_TIMER_DELAY_MS, targetMs - nowMs));
  return { deadlineMs, delayMs };
}

/**
 * Returns true if a `visibilitychange`/`focus` event should trigger an overview refresh:
 * - Always true when past the next known deadline (`nowMs >= deadlineMs`), bypassing the 60s window!
 * - Otherwise true when `nowMs - lastFetchedAtMs >= 60_000`.
 */
export function shouldRefreshOnFocus(
  lastFetchedAtMs: number,
  deadlineMs: number | null,
  nowMs: number,
  staleWindowMs: number = USAGE_STALE_WINDOW_MS,
): boolean {
  if (deadlineMs !== null && nowMs >= deadlineMs) return true;
  if (!Number.isFinite(lastFetchedAtMs) || lastFetchedAtMs <= 0) return true;
  return nowMs - lastFetchedAtMs >= staleWindowMs;
}

/** Returns true if any bucket is currently blocked by an active in-flight `pending_hold`. */
export function hasPendingHoldState(overview: AccountOverviewResponse | null): boolean {
  const buckets = overview?.plan?.buckets;
  if (!buckets) return false;
  return (
    buckets.privateAi.admissionState === 'pending_hold' ||
    buckets.imageGen.admissionState === 'pending_hold' ||
    buckets.videoGen.admissionState === 'pending_hold'
  );
}

/** Bounded `pending_hold` recheck backoff (`15s → 30s → 60s`), returning `null` once exhausted. */
export function nextPendingHoldDelayMs(attemptIndex: number): number | null {
  if (attemptIndex < 0 || attemptIndex >= PENDING_HOLD_BACKOFF_MS.length) return null;
  return PENDING_HOLD_BACKOFF_MS[attemptIndex]!;
}

/**
 * Lightweight (~30 LOC) client-side DWN storage estimate summing `descriptor.dataSize` across
 * the user's local/synced browser vault records. Fails soft to `0` if DWN query is unavailable.
 */
export async function estimateClientDwnStorage(ownerDid: string): Promise<ClientStorageEstimate> {
  try {
    const enbox = await browserData.localAccess(ownerDid);
    const queryFn = (
      enbox as unknown as {
        dwn?: {
          records?: { query?: (args: Record<string, unknown>) => Promise<{ records?: unknown[]; cursor?: unknown }> };
        };
      }
    )?.dwn?.records?.query;
    if (typeof queryFn !== 'function') return EMPTY_STORAGE_ESTIMATE;
    let usedBytes = 0;
    let recordCount = 0;
    let cursor: unknown;
    let truncated = false;
    for (let pageIndex = 0; pageIndex < STORAGE_ESTIMATE_MAX_PAGES; pageIndex += 1) {
      const page = await queryFn({
        filter: {},
        pagination: { limit: STORAGE_ESTIMATE_PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : {}) },
      });
      const records = Array.isArray(page?.records) ? page.records : [];
      for (const item of records) {
        const rec = item as { dataSize?: unknown; descriptor?: { dataSize?: unknown } } | null;
        const size = Number(rec?.descriptor?.dataSize ?? rec?.dataSize ?? 0);
        if (Number.isFinite(size) && size > 0) usedBytes += size;
        recordCount += 1;
      }
      if (!page?.cursor) break;
      cursor = page.cursor;
      if (pageIndex === STORAGE_ESTIMATE_MAX_PAGES - 1) truncated = true;
    }
    return { usedBytes, limitBytes: CLOUD_STORAGE_LIMIT_BYTES, recordCount, truncated };
  } catch {
    return EMPTY_STORAGE_ESTIMATE;
  }
}

export interface UseAccountUsageOptions {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
  jobs?: readonly BackgroundJob[];
}

export type AccountUsageController = ReturnType<typeof useAccountUsage>;

/**
 * Shared usage state & automatic open-tab recovery across Sidebar, ChatComposer, MediaApprovalCard, and Settings:
 * - Fetches `GET /api/account/overview` (exact `@briand/shared/account-overview` dollar-free shape)
 * - Single `setTimeout` at `min(resetsAt, aiExpiresAt) + 1_500 ms`
 * - `visibilitychange` / `focus` (60s stale window, bypassed past deadline)
 * - Terminal SSE / job events (including entitlement failures without HTTP 402)
 * - Bounded `pending_hold` recheck (`15s → 30s → 60s`, paused when tab hidden)
 * - Explicit `retry()` button + lightweight client-side `enbox.dwn` storage estimate
 */
export function useAccountUsage({
  connected,
  ownerDid,
  needsRenewal,
  tenantInactive,
  jobs = [],
}: UseAccountUsageOptions) {
  const active = Boolean(connected && ownerDid && !needsRenewal && !tenantInactive);
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [storageEstimate, setStorageEstimate] = useState<ClientStorageEstimate>(EMPTY_STORAGE_ESTIMATE);

  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const activeRef = useRef(active);
  activeRef.current = active;
  const overviewRef = useRef(overview);
  overviewRef.current = overview;

  const lastFetchedAtRef = useRef(0);
  const lastRefreshedDeadlineRef = useRef<number | null>(null);
  const pendingHoldAttemptRef = useRef(0);
  const inFlightRef = useRef<Promise<AccountOverviewResponse | null> | null>(null);
  const seenTerminalJobsRef = useRef<Set<string>>(new Set());

  const refreshStorageEstimate = useCallback(async (targetOwner?: string) => {
    const did = targetOwner ?? ownerRef.current;
    if (!did || !activeRef.current) return;
    const estimate = await estimateClientDwnStorage(did);
    if (ownerRef.current === did && browserData.getSnapshot().did === did) {
      setStorageEstimate(estimate);
    }
  }, []);

  const refresh = useCallback(
    async (options?: { force?: boolean; includeStorage?: boolean }): Promise<AccountOverviewResponse | null> => {
      const did = ownerRef.current;
      if (!did || !activeRef.current) return null;
      if (inFlightRef.current) return inFlightRef.current;

      const deadlineMs = computeNextRecoveryDeadlineMs(overviewRef.current);
      if (!options?.force && !shouldRefreshOnFocus(lastFetchedAtRef.current, deadlineMs, Date.now())) {
        return overviewRef.current;
      }

      setLoading(true);
      let task!: Promise<AccountOverviewResponse | null>;
      task = (async () => {
        try {
          const res = await gatewayApi<AccountOverviewResponse>(
            '/account/overview',
            {},
            { expectedOwner: did, requireConnectedPhase: false },
          );
          if (!res?.accountId) throw new ApiError('Account overview unavailable.', 404);
          if (ownerRef.current !== did || browserData.getSnapshot().did !== did) return null;
          lastFetchedAtRef.current = Date.now();
          setOverview(res);
          setError('');
          if (!hasPendingHoldState(res)) {
            pendingHoldAttemptRef.current = 0;
          }
          if (options?.includeStorage) {
            void refreshStorageEstimate(did);
          }
          return res;
        } catch (err) {
          if (ownerRef.current === did && browserData.getSnapshot().did === did) {
            setError(errorText(err));
          }
          return null;
        } finally {
          if (inFlightRef.current === task) inFlightRef.current = null;
          if (ownerRef.current === did) setLoading(false);
        }
      })();
      inFlightRef.current = task;
      return task;
    },
    [refreshStorageEstimate],
  );

  const applyOverview = useCallback((next: AccountOverviewResponse) => {
    lastFetchedAtRef.current = Date.now();
    lastRefreshedDeadlineRef.current = null;
    if (!hasPendingHoldState(next)) {
      pendingHoldAttemptRef.current = 0;
    }
    setOverview(next);
    setError('');
  }, []);

  const retry = useCallback(() => {
    retrySignInNow();
    pendingHoldAttemptRef.current = 0;
    return refresh({ force: true, includeStorage: true });
  }, [refresh]);

  // Initial fetch & reset on owner/connection change.
  useEffect(() => {
    inFlightRef.current = null;
    lastFetchedAtRef.current = 0;
    lastRefreshedDeadlineRef.current = null;
    pendingHoldAttemptRef.current = 0;
    seenTerminalJobsRef.current = new Set();
    if (!active || !ownerDid) {
      setOverview(null);
      setError('');
      setLoading(false);
      setStorageEstimate(EMPTY_STORAGE_ESTIMATE);
      return;
    }
    void refresh({ force: true, includeStorage: true });
  }, [active, ownerDid, refresh]);

  // 1. Single setTimeout at min(resetsAt, aiExpiresAt) + 1_500 ms.
  useEffect(() => {
    if (!active || !overview) return;
    const schedule = computeRecoveryTimerDelayMs(overview, Date.now(), lastRefreshedDeadlineRef.current);
    if (!schedule) return;
    const timer = window.setTimeout(() => {
      if (!activeRef.current) return;
      if (Date.now() >= schedule.deadlineMs) {
        lastRefreshedDeadlineRef.current = schedule.deadlineMs;
      }
      void refresh({ force: true });
    }, schedule.delayMs);
    return () => window.clearTimeout(timer);
  }, [active, overview, refresh]);

  // 2. visibilitychange / focus (60s stale window, bypassed past deadline).
  useEffect(() => {
    if (!active) return;
    const checkAndRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const deadlineMs = computeNextRecoveryDeadlineMs(overviewRef.current);
      if (shouldRefreshOnFocus(lastFetchedAtRef.current, deadlineMs, Date.now())) {
        if (deadlineMs !== null && Date.now() >= deadlineMs) {
          lastRefreshedDeadlineRef.current = deadlineMs;
        }
        void refresh({ force: true });
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') checkAndRefresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', checkAndRefresh);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', checkAndRefresh);
    };
  }, [active, refresh]);

  // 3. Terminal SSE / job events (including entitlement failures delivered without HTTP 402).
  useEffect(() => {
    if (!active || !ownerDid) return;
    const unwatchJobs = watchChanges(ownerDid, 'jobs', detail => {
      const pushed = detail?.jobs;
      if (!pushed || pushed.some(job => isTerminalJob(job.status))) {
        void refresh({ force: true });
      }
    });
    const unwatchMedia = watchChanges(ownerDid, 'media', () => {
      void refresh({ force: true });
    });
    return () => {
      unwatchJobs();
      unwatchMedia();
    };
  }, [active, ownerDid, refresh]);

  useEffect(() => {
    if (!active || !jobs.length) return;
    let newlyTerminal = false;
    for (const job of jobs) {
      if (isTerminalJob(job.status)) {
        const sig = `${job.id}:${job.status}:${job.updatedAt}`;
        if (!seenTerminalJobsRef.current.has(sig)) {
          seenTerminalJobsRef.current.add(sig);
          newlyTerminal = true;
        }
      }
    }
    if (newlyTerminal && lastFetchedAtRef.current > 0) {
      void refresh({ force: true });
    }
  }, [active, jobs, refresh]);

  // 4. Bounded pending_hold recheck (15s -> 30s -> 60s), paused cleanly when tab is hidden.
  const pendingHoldActive = active && hasPendingHoldState(overview);
  useEffect(() => {
    if (!pendingHoldActive) {
      pendingHoldAttemptRef.current = 0;
      return;
    }
    let timer: number | null = null;
    let cancelled = false;

    const scheduleNext = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const delay = nextPendingHoldDelayMs(pendingHoldAttemptRef.current);
      if (delay === null) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        pendingHoldAttemptRef.current += 1;
        void refresh({ force: true }).then(next => {
          if (!cancelled && next && hasPendingHoldState(next)) {
            scheduleNext();
          }
        });
      }, delay);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
      } else if (timer === null) {
        scheduleNext();
      }
    };

    scheduleNext();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pendingHoldActive, refresh]);

  const walletStorageHref = overview?.walletUrl
    ? overview.walletUrl.includes('/settings/')
      ? overview.walletUrl
      : `${overview.walletUrl.replace(/\/+$/, '')}/settings/storage`
    : `${DEFAULT_WALLET_URL}/settings/storage`;

  return {
    overview,
    plan: overview?.plan ?? null,
    loading,
    error,
    storageEstimate,
    walletStorageHref,
    refresh,
    refreshStorageEstimate,
    applyOverview,
    retry,
  };
}
