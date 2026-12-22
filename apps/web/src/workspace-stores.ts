import { useCallback, useEffect, useState } from 'react';
import { isTerminalJob, type BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import type { CaptureReceipt } from '@briand/shared/workspace-protocol';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground } from './background-client';
import { watchChanges } from './change-stream';
import { browserData } from './enbox-client';
import { errorCodeOf, errorText } from './error-text';

interface ReceiptsState {
  ownerDid: string;
  receipts: CaptureReceipt[];
  loaded: boolean;
  error: string;
}

interface AppsState {
  ownerDid: string;
  apps: PersonalApp[];
  suggestions: PersonalAppSuggestion[];
  dismissedIds: string[];
  accessRequired: boolean;
  loaded: boolean;
  error: string;
  errorCode?: string;
}

type Listener = () => void;

// Shared owner-scoped receipt cache: coalesces overlapping fetches into at most one trailing refresh,
// and revalidates whenever subscribers remount after a period with zero active SSE listeners.
let receiptsCache: ReceiptsState | undefined;
let receiptsInFlight: { ownerDid: string; promise: Promise<CaptureReceipt[]> } | undefined;
let receiptsDirty = false;
let receiptsNeedsRevalidate = false;
let receiptsStopWatch: (() => void) | undefined;
const receiptsListeners = new Set<Listener>();

function emitReceipts() {
  for (const listener of receiptsListeners) listener();
}

function resetReceiptsCache(ownerDid?: string) {
  receiptsStopWatch?.();
  receiptsStopWatch = undefined;
  receiptsInFlight = undefined;
  receiptsDirty = false;
  receiptsNeedsRevalidate = false;
  receiptsCache = ownerDid ? { ownerDid, receipts: [], loaded: false, error: '' } : undefined;
}

export async function refreshSharedReceipts(
  ownerDid: string,
  options?: { markDirtyIfInFlight?: boolean },
): Promise<CaptureReceipt[]> {
  if (!ownerDid) return [];
  if (receiptsCache?.ownerDid !== ownerDid) resetReceiptsCache(ownerDid);
  if (receiptsInFlight && receiptsInFlight.ownerDid === ownerDid) {
    // Queue one trailing refresh for SSE invalidations / explicit refreshes arriving mid-flight,
    // while simultaneous sibling component mounts simply coalesce onto the active initial read.
    if (options?.markDirtyIfInFlight !== false) {
      receiptsDirty = true;
    }
    return receiptsInFlight.promise;
  }
  const activeOwner = ownerDid;
  let promise!: Promise<CaptureReceipt[]>;
  promise = (async () => {
    try {
      let first = true;
      while (first || receiptsDirty) {
        first = false;
        receiptsDirty = false;
        receiptsNeedsRevalidate = false;
        try {
          const data = await backgroundApi<{ receipts: CaptureReceipt[] }>('/receipts');
          if (browserData.getSnapshot().did !== activeOwner || receiptsCache?.ownerDid !== activeOwner) {
            return [];
          }
          receiptsCache = {
            ownerDid: activeOwner,
            receipts: Array.isArray(data.receipts) ? data.receipts : [],
            loaded: true,
            error: '',
          };
          emitReceipts();
        } catch (err) {
          if (browserData.getSnapshot().did !== activeOwner || receiptsCache?.ownerDid !== activeOwner) {
            return [];
          }
          receiptsCache = {
            ownerDid: activeOwner,
            receipts: receiptsCache?.receipts ?? [],
            loaded: true,
            error: err instanceof Error ? err.message : 'Unable to load receipts.',
          };
          emitReceipts();
          // Don't spin endlessly on a persistent network failure unless another invalidation arrived.
          if (!receiptsDirty) break;
        }
      }
      return receiptsCache?.ownerDid === activeOwner ? receiptsCache.receipts : [];
    } finally {
      if (receiptsInFlight?.promise === promise) receiptsInFlight = undefined;
    }
  })();
  receiptsInFlight = { ownerDid: activeOwner, promise };
  return promise;
}

export function useSharedReceipts(
  ownerDid: string | undefined,
  enabled = true,
): {
  receipts: CaptureReceipt[];
  loaded: boolean;
  error: string;
  refresh: () => void;
} {
  const [, bump] = useState(0);

  useEffect(() => {
    if (!enabled || !ownerDid) return;
    if (receiptsCache?.ownerDid !== ownerDid) {
      resetReceiptsCache(ownerDid);
      emitReceipts();
    }
    const listener = () => bump(n => n + 1);
    receiptsListeners.add(listener);
    if (!receiptsStopWatch) {
      receiptsStopWatch = watchChanges(ownerDid, 'receipts', () => {
        void refreshSharedReceipts(ownerDid);
      });
    }
    if (!receiptsCache?.loaded || receiptsNeedsRevalidate) {
      // Queue one trailing read when returning after an unsubscribed gap while still coalescing
      // simultaneous sibling mounts during initial load.
      void refreshSharedReceipts(ownerDid, { markDirtyIfInFlight: receiptsNeedsRevalidate });
    }
    return () => {
      receiptsListeners.delete(listener);
      if (receiptsListeners.size === 0) {
        // Defer teardown past a microtask so React StrictMode's synchronous mount->cleanup->remount
        // does not falsely mark the cache stale and issue a duplicate initial GET.
        queueMicrotask(() => {
          if (receiptsListeners.size === 0) {
            receiptsStopWatch?.();
            receiptsStopWatch = undefined;
            receiptsNeedsRevalidate = true;
          }
        });
      }
    };
  }, [ownerDid, enabled]);

  const refresh = useCallback(() => {
    if (ownerDid) void refreshSharedReceipts(ownerDid);
  }, [ownerDid]);

  if (!enabled || !ownerDid || receiptsCache?.ownerDid !== ownerDid) {
    return { receipts: [], loaded: false, error: '', refresh };
  }
  return {
    receipts: receiptsCache.receipts,
    loaded: receiptsCache.loaded,
    error: receiptsCache.error,
    refresh,
  };
}

// Shared owner-scoped apps & suggestions cache: preserves raw suggestions alongside dismissedIds so
// deriveReceiptAppIdeas can associate dismissals with modules, queues one trailing refresh on overlap,
// and revalidates whenever resubscribing after an unsubscribed gap.
let appsCache: AppsState | undefined;
let appsInFlight: { ownerDid: string; promise: Promise<AppsState | undefined> } | undefined;
let appsDirty = false;
let appsNeedsRevalidate = false;
let appsStopAppsWatch: (() => void) | undefined;
let appsStopJobsWatch: (() => void) | undefined;
const appsListeners = new Set<Listener>();

function emitApps() {
  for (const listener of appsListeners) listener();
}

function resetAppsCache(ownerDid?: string) {
  appsStopAppsWatch?.();
  appsStopJobsWatch?.();
  appsStopAppsWatch = undefined;
  appsStopJobsWatch = undefined;
  appsInFlight = undefined;
  appsDirty = false;
  appsNeedsRevalidate = false;
  appsCache = ownerDid
    ? {
        ownerDid,
        apps: [],
        suggestions: [],
        dismissedIds: [],
        accessRequired: false,
        loaded: false,
        error: '',
        errorCode: undefined,
      }
    : undefined;
}

export async function refreshSharedApps(
  ownerDid: string,
  options?: { markDirtyIfInFlight?: boolean },
): Promise<AppsState | undefined> {
  if (!ownerDid) return undefined;
  if (appsCache?.ownerDid !== ownerDid) resetAppsCache(ownerDid);
  if (appsInFlight && appsInFlight.ownerDid === ownerDid) {
    if (options?.markDirtyIfInFlight !== false) {
      appsDirty = true;
    }
    return appsInFlight.promise;
  }
  const activeOwner = ownerDid;
  let promise!: Promise<AppsState | undefined>;
  promise = (async () => {
    try {
      let first = true;
      while (first || appsDirty) {
        first = false;
        appsDirty = false;
        appsNeedsRevalidate = false;
        try {
          const data = await backgroundApi<{
            apps: PersonalApp[];
            suggestions: PersonalAppSuggestion[];
            accessRequired?: boolean;
          }>('/apps');
          if (browserData.getSnapshot().did !== activeOwner || appsCache?.ownerDid !== activeOwner) {
            return undefined;
          }
          const dismissed =
            (await browserData
              .readLocalState<string[]>(activeOwner, 'dismissed-app-suggestions')
              .catch(() => undefined)) ?? [];
          if (browserData.getSnapshot().did !== activeOwner || appsCache?.ownerDid !== activeOwner) {
            return undefined;
          }
          const apps = Array.isArray(data.apps) ? data.apps : [];
          // Keep full server suggestions intact alongside dismissedIds so downstream idea derivation
          // still sees which modules were explicitly dismissed (never strips them before matching).
          const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
          appsCache = {
            ownerDid: activeOwner,
            apps,
            suggestions,
            dismissedIds: dismissed,
            accessRequired: data.accessRequired === true,
            loaded: true,
            error: '',
            errorCode: undefined,
          };
          emitApps();
        } catch (err) {
          if (browserData.getSnapshot().did !== activeOwner || appsCache?.ownerDid !== activeOwner) {
            return undefined;
          }
          appsCache = {
            ownerDid: activeOwner,
            apps: appsCache?.apps ?? [],
            suggestions: appsCache?.suggestions ?? [],
            dismissedIds: appsCache?.dismissedIds ?? [],
            accessRequired: appsCache?.accessRequired ?? false,
            loaded: true,
            error: errorText(err),
            errorCode: errorCodeOf(err),
          };
          emitApps();
          if (!appsDirty) break;
        }
      }
      return appsCache?.ownerDid === activeOwner ? appsCache : undefined;
    } finally {
      if (appsInFlight?.promise === promise) appsInFlight = undefined;
    }
  })();
  appsInFlight = { ownerDid: activeOwner, promise };
  return promise;
}

export async function dismissSharedSuggestion(
  ownerDid: string,
  suggestionId: string,
  accessRequired: boolean,
): Promise<void> {
  if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
  if (accessRequired) {
    const previous =
      (await browserData.readLocalState<string[]>(ownerDid, 'dismissed-app-suggestions').catch(() => undefined)) ?? [];
    await browserData.writeLocalState(
      ownerDid,
      'dismissed-app-suggestions',
      [...new Set([...previous, suggestionId])].slice(-100),
    );
  } else {
    await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
    if (browserData.getSnapshot().did !== ownerDid) return;
    await backgroundApi(`/suggestions/${encodeURIComponent(suggestionId)}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({ requestId: crypto.randomUUID() }),
    });
  }
  await refreshSharedApps(ownerDid);
}

export function useSharedApps(
  ownerDid: string | undefined,
  enabled = true,
): {
  apps: PersonalApp[];
  suggestions: PersonalAppSuggestion[];
  dismissedIds: string[];
  accessRequired: boolean;
  loaded: boolean;
  error: string;
  errorCode?: string;
  refresh: () => void;
} {
  const [, bump] = useState(0);

  useEffect(() => {
    if (!enabled || !ownerDid) return;
    if (appsCache?.ownerDid !== ownerDid) {
      resetAppsCache(ownerDid);
      emitApps();
    }
    const listener = () => bump(n => n + 1);
    appsListeners.add(listener);
    if (!appsStopAppsWatch) {
      appsStopAppsWatch = watchChanges(ownerDid, 'apps', () => {
        void refreshSharedApps(ownerDid);
      });
    }
    if (!appsStopJobsWatch) {
      appsStopJobsWatch = watchChanges(ownerDid, 'jobs', detail => {
        const pushed = detail?.jobs;
        if (!pushed) {
          void refreshSharedApps(ownerDid);
          return;
        }
        const relevant = pushed.some(
          job =>
            (job.kind === 'apps.suggest' || job.kind === 'apps.build' || job.kind === 'apps.publish') &&
            job.status === 'succeeded',
        );
        if (relevant) void refreshSharedApps(ownerDid);
      });
    }
    if (!appsCache?.loaded || appsNeedsRevalidate) {
      // Queue one trailing read when returning after an unsubscribed gap while still coalescing
      // simultaneous sibling mounts during initial load.
      void refreshSharedApps(ownerDid, { markDirtyIfInFlight: appsNeedsRevalidate });
    }
    return () => {
      appsListeners.delete(listener);
      if (appsListeners.size === 0) {
        // Defer teardown past a microtask so React StrictMode's synchronous mount->cleanup->remount
        // does not falsely mark the cache stale and issue a duplicate initial GET.
        queueMicrotask(() => {
          if (appsListeners.size === 0) {
            appsStopAppsWatch?.();
            appsStopJobsWatch?.();
            appsStopAppsWatch = undefined;
            appsStopJobsWatch = undefined;
            appsNeedsRevalidate = true;
          }
        });
      }
    };
  }, [ownerDid, enabled]);

  const refresh = useCallback(() => {
    if (ownerDid) void refreshSharedApps(ownerDid);
  }, [ownerDid]);

  if (!enabled || !ownerDid || appsCache?.ownerDid !== ownerDid) {
    return {
      apps: [],
      suggestions: [],
      dismissedIds: [],
      accessRequired: false,
      loaded: false,
      error: '',
      errorCode: undefined,
      refresh,
    };
  }
  return {
    apps: appsCache.apps,
    suggestions: appsCache.suggestions,
    dismissedIds: appsCache.dismissedIds,
    accessRequired: appsCache.accessRequired,
    loaded: appsCache.loaded,
    error: appsCache.error,
    errorCode: appsCache.errorCode,
    refresh,
  };
}

// Persistent owner-scoped undo job tracker:
// - Tracks each admitted job immediately (even when a sibling in the same batch returns 503).
// - Retains last known & terminal job snapshots so jobs evicted past the recent 50-job window
//   never revert to an infinite "Undoing…" spinner.
// - Follows exact non-terminal jobs via GET /jobs/:id whenever they are missing from the recent list.
export interface TrackedUndoOp {
  operationId: string;
  jobId: string;
  attempt: number;
  job?: BackgroundJob;
}

const EMPTY_TRACKED_UNDO: ReadonlyMap<string, TrackedUndoOp> = new Map();
const trackedUndoByOwner = new Map<string, ReadonlyMap<string, TrackedUndoOp>>();
const undoJobLookups = new Map<string, Promise<void>>();
const undoListeners = new Set<Listener>();

function emitUndo() {
  for (const listener of undoListeners) listener();
}

function shouldAdoptUndoJob(current: BackgroundJob | undefined, incoming: BackgroundJob): boolean {
  if (!current || current.id !== incoming.id) return true;
  // Never regress a known terminal snapshot back to a non-terminal status from a late older response.
  if (isTerminalJob(current.status) && !isTerminalJob(incoming.status)) return false;
  if (current.updatedAt && incoming.updatedAt && incoming.updatedAt < current.updatedAt) return false;
  return (
    current.status !== incoming.status ||
    current.stage !== incoming.stage ||
    current.updatedAt !== incoming.updatedAt ||
    current.error?.message !== incoming.error?.message
  );
}

export function trackUndoJob(
  ownerDid: string,
  operationId: string,
  jobOrId: BackgroundJob | string,
  attempt?: number,
): void {
  const prevMap = trackedUndoByOwner.get(ownerDid);
  const nextMap = new Map(prevMap);
  const prev = nextMap.get(operationId);
  const job = typeof jobOrId === 'string' ? undefined : jobOrId;
  const jobId = typeof jobOrId === 'string' ? jobOrId : jobOrId.id;
  const nextJob = job
    ? prev?.jobId === jobId && !shouldAdoptUndoJob(prev.job, job)
      ? prev.job
      : job
    : prev?.jobId === jobId
      ? prev.job
      : undefined;
  nextMap.set(operationId, {
    operationId,
    jobId,
    attempt: attempt ?? prev?.attempt ?? 0,
    job: nextJob,
  });
  trackedUndoByOwner.set(ownerDid, nextMap);
  emitUndo();
}

export function clearOwnerWorkspaceStores(ownerDid?: string): void {
  if (!ownerDid) {
    resetReceiptsCache();
    resetAppsCache();
    trackedUndoByOwner.clear();
    undoJobLookups.clear();
  } else {
    if (receiptsCache?.ownerDid === ownerDid) resetReceiptsCache();
    if (appsCache?.ownerDid === ownerDid) resetAppsCache();
    trackedUndoByOwner.delete(ownerDid);
    for (const key of undoJobLookups.keys()) {
      if (key.startsWith(`${ownerDid}\n`)) undoJobLookups.delete(key);
    }
  }
  emitReceipts();
  emitApps();
  emitUndo();
}

function lookupTrackedUndoJob(ownerDid: string, operationId: string, jobId: string): void {
  const key = `${ownerDid}\n${jobId}`;
  if (undoJobLookups.has(key)) return;
  let promise!: Promise<void>;
  promise = (async () => {
    try {
      const data = await backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(jobId)}`);
      if (browserData.getSnapshot().did !== ownerDid) return;
      const prevMap = trackedUndoByOwner.get(ownerDid);
      const current = prevMap?.get(operationId);
      if (!current || current.jobId !== jobId) return;
      if (data?.job && data.job.id === jobId && shouldAdoptUndoJob(current.job, data.job)) {
        const nextMap = new Map(prevMap);
        nextMap.set(operationId, { ...current, job: data.job });
        trackedUndoByOwner.set(ownerDid, nextMap);
        emitUndo();
      }
    } catch (error) {
      if (browserData.getSnapshot().did !== ownerDid) return;
      const status = (error as { status?: number })?.status;
      if (status === 404) {
        const prevMap = trackedUndoByOwner.get(ownerDid);
        const current = prevMap?.get(operationId);
        if (current && current.jobId === jobId) {
          const nextMap = new Map(prevMap);
          nextMap.delete(operationId);
          trackedUndoByOwner.set(ownerDid, nextMap);
          emitUndo();
        }
      }
    } finally {
      if (undoJobLookups.get(key) === promise) undoJobLookups.delete(key);
    }
  })();
  undoJobLookups.set(key, promise);
}

export function useTrackedUndo(
  ownerDid: string | undefined,
  recentJobs: readonly BackgroundJob[] = [],
): ReadonlyMap<string, TrackedUndoOp> {
  const [, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump(n => n + 1);
    undoListeners.add(listener);
    return () => {
      undoListeners.delete(listener);
    };
  }, []);

  // Sync live updates from recentJobs into the retained cache and follow evicted non-terminal jobs by exact ID.
  useEffect(() => {
    if (!ownerDid) return;
    const prevMap = trackedUndoByOwner.get(ownerDid);
    if (!prevMap || prevMap.size === 0) return;

    const byId = new Map(recentJobs.map(job => [job.id, job]));
    let nextMap: Map<string, TrackedUndoOp> | undefined;
    for (const [opId, tracked] of prevMap.entries()) {
      const live = byId.get(tracked.jobId);
      if (live) {
        if (shouldAdoptUndoJob(tracked.job, live)) {
          nextMap ??= new Map(prevMap);
          nextMap.set(opId, { ...tracked, job: live });
        }
      } else if (!tracked.job || !isTerminalJob(tracked.job.status)) {
        lookupTrackedUndoJob(ownerDid, opId, tracked.jobId);
      }
    }
    if (nextMap) {
      trackedUndoByOwner.set(ownerDid, nextMap);
      emitUndo();
    }
  }, [ownerDid, recentJobs]);

  // Also re-check evicted non-terminal tracked undo jobs whenever a jobs SSE event fires.
  useEffect(() => {
    if (!ownerDid) return;
    const stop = watchChanges(ownerDid, 'jobs', detail => {
      const prevMap = trackedUndoByOwner.get(ownerDid);
      if (!prevMap || prevMap.size === 0) return;
      const pushedById = new Map((detail?.jobs ?? []).map(job => [job.id, job]));
      let nextMap: Map<string, TrackedUndoOp> | undefined;
      for (const [opId, tracked] of prevMap.entries()) {
        const pushed = pushedById.get(tracked.jobId);
        if (pushed) {
          if (shouldAdoptUndoJob(tracked.job, pushed)) {
            nextMap ??= new Map(prevMap);
            nextMap.set(opId, { ...tracked, job: pushed });
          }
        } else if (!tracked.job || !isTerminalJob(tracked.job.status)) {
          lookupTrackedUndoJob(ownerDid, opId, tracked.jobId);
        }
      }
      if (nextMap) {
        trackedUndoByOwner.set(ownerDid, nextMap);
        emitUndo();
      }
    });
    return stop;
  }, [ownerDid]);

  if (!ownerDid) return EMPTY_TRACKED_UNDO;
  return trackedUndoByOwner.get(ownerDid) ?? EMPTY_TRACKED_UNDO;
}
