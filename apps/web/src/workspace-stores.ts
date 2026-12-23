import { useCallback, useEffect, useState } from 'react';
import { isTerminalJob, type BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground } from './background-client';
import { watchChanges } from './change-stream';
import { browserData } from './enbox-client';
import { errorCodeOf, errorText } from './error-text';
import { withApprovalReason } from './wallet-approval';

export type SharedPendingReview = CaptureReview & { id: string };

type Listener = () => void;

interface OwnerResourceState<T> {
  ownerDid: string;
  data: T;
  loaded: boolean;
  error: string;
  errorCode?: string;
}

/**
 * Shared owner-scoped resource cache with in-flight coalescing, direct SSE push adoption,
 * at most one trailing refresh for overlapping invalidations, StrictMode-safe SSE watch
 * teardown, and revalidation on remount.
 */
function createOwnerResourceStore<T>(config: {
  initialData: () => T;
  fetch: (ownerDid: string) => Promise<T>;
  formatError: (err: unknown) => { message: string; code?: string };
  subscribe: (ownerDid: string, triggerRefresh: () => void, applyPush: (nextData: T) => void) => () => void;
}) {
  let cache: OwnerResourceState<T> | undefined;
  let inFlight: { ownerDid: string; promise: Promise<OwnerResourceState<T> | undefined> } | undefined;
  let dirty = false;
  let needsRevalidate = false;
  let pushVersion = 0;
  let stopWatch: (() => void) | undefined;
  const listeners = new Set<Listener>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const reset = (ownerDid?: string) => {
    stopWatch?.();
    stopWatch = undefined;
    inFlight = undefined;
    dirty = false;
    needsRevalidate = false;
    pushVersion++;
    cache = ownerDid
      ? { ownerDid, data: config.initialData(), loaded: false, error: '', errorCode: undefined }
      : undefined;
  };

  const applyPush = (ownerDid: string, nextData: T) => {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    if (cache && cache.ownerDid !== ownerDid) return;
    pushVersion++;
    dirty = false;
    needsRevalidate = false;
    cache = {
      ownerDid,
      data: nextData,
      loaded: true,
      error: '',
      errorCode: undefined,
    };
    emit();
  };

  const refresh = async (
    ownerDid: string,
    options?: { markDirtyIfInFlight?: boolean },
  ): Promise<OwnerResourceState<T> | undefined> => {
    if (!ownerDid) return undefined;
    if (cache?.ownerDid !== ownerDid) reset(ownerDid);
    if (inFlight && inFlight.ownerDid === ownerDid) {
      // Queue one trailing refresh for SSE invalidations / explicit refreshes arriving mid-flight,
      // while simultaneous sibling component mounts simply coalesce onto the active initial read.
      if (options?.markDirtyIfInFlight !== false) dirty = true;
      return inFlight.promise;
    }
    const activeOwner = ownerDid;
    let promise!: Promise<OwnerResourceState<T> | undefined>;
    promise = (async () => {
      try {
        let first = true;
        while (first || dirty) {
          first = false;
          dirty = false;
          needsRevalidate = false;
          const versionBeforeFetch = pushVersion;
          try {
            const nextData = await config.fetch(activeOwner);
            if (browserData.getSnapshot().did !== activeOwner || cache?.ownerDid !== activeOwner) {
              return undefined;
            }
            // Supersede stale GET responses if a newer direct SSE push already landed while in flight.
            if (pushVersion !== versionBeforeFetch) continue;
            cache = {
              ownerDid: activeOwner,
              data: nextData,
              loaded: true,
              error: '',
              errorCode: undefined,
            };
            emit();
          } catch (err) {
            if (browserData.getSnapshot().did !== activeOwner || cache?.ownerDid !== activeOwner) {
              return undefined;
            }
            if (pushVersion !== versionBeforeFetch) continue;
            const formatted = config.formatError(err);
            cache = {
              ownerDid: activeOwner,
              data: cache?.data ?? config.initialData(),
              loaded: true,
              error: formatted.message,
              errorCode: formatted.code,
            };
            emit();
            // Don't spin endlessly on a persistent network failure unless another invalidation arrived.
            if (!dirty) break;
          }
        }
        return cache?.ownerDid === activeOwner ? cache : undefined;
      } finally {
        if (inFlight?.promise === promise) inFlight = undefined;
      }
    })();
    inFlight = { ownerDid: activeOwner, promise };
    return promise;
  };

  const clear = (ownerDid?: string) => {
    if (!ownerDid || cache?.ownerDid === ownerDid) reset();
    emit();
  };

  const useResource = (ownerDid: string | undefined, enabled = true) => {
    const [, bump] = useState(0);

    useEffect(() => {
      if (!enabled || !ownerDid) return;
      if (cache?.ownerDid !== ownerDid) {
        reset(ownerDid);
        emit();
      }
      const listener = () => bump(n => n + 1);
      listeners.add(listener);
      if (!stopWatch) {
        stopWatch = config.subscribe(
          ownerDid,
          () => {
            void refresh(ownerDid);
          },
          nextData => applyPush(ownerDid, nextData),
        );
      }
      if (!cache?.loaded || needsRevalidate) {
        void refresh(ownerDid, { markDirtyIfInFlight: needsRevalidate });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          // Defer teardown past a microtask so React StrictMode's synchronous mount->cleanup->remount
          // does not falsely mark the cache stale and issue a duplicate initial GET.
          queueMicrotask(() => {
            if (listeners.size === 0) {
              stopWatch?.();
              stopWatch = undefined;
              needsRevalidate = true;
            }
          });
        }
      };
    }, [ownerDid, enabled]);

    const triggerRefresh = useCallback(() => {
      if (ownerDid) void refresh(ownerDid);
    }, [ownerDid]);

    if (!enabled || !ownerDid || cache?.ownerDid !== ownerDid) {
      return {
        data: config.initialData(),
        loaded: false,
        error: '',
        errorCode: undefined as string | undefined,
        refresh: triggerRefresh,
      };
    }
    return {
      data: cache.data,
      loaded: cache.loaded,
      error: cache.error,
      errorCode: cache.errorCode,
      refresh: triggerRefresh,
    };
  };

  return { refresh, clear, useResource };
}

function filterActiveReviews(reviews: readonly SharedPendingReview[]): SharedPendingReview[] {
  return reviews.filter(review => review.status === 'pending' || review.status === 'approved');
}

const reviewsStore = createOwnerResourceStore<SharedPendingReview[]>({
  initialData: () => [],
  fetch: async () => {
    const data = await backgroundApi<{ reviews: SharedPendingReview[] }>('/reviews');
    return Array.isArray(data.reviews) ? filterActiveReviews(data.reviews) : [];
  },
  formatError: err => ({ message: errorText(err) }),
  subscribe: (ownerDid, triggerRefresh, applyPush) => {
    const stopReviews = watchChanges(ownerDid, 'reviews', detail => {
      if (detail?.reviews) {
        applyPush(filterActiveReviews(detail.reviews as SharedPendingReview[]));
      } else {
        triggerRefresh();
      }
    });
    let prevPhase = browserBackground.getSnapshot().phase;
    const stopBg = browserBackground.subscribe(() => {
      const snap = browserBackground.getSnapshot();
      const nextPhase = snap.owner === ownerDid ? snap.phase : 'idle';
      if (nextPhase !== prevPhase) {
        prevPhase = nextPhase;
        if (nextPhase === 'ready') triggerRefresh();
      }
    });
    return () => {
      stopReviews();
      stopBg();
    };
  },
});

export function useSharedReviews(
  ownerDid: string | undefined,
  enabled = true,
): {
  reviews: SharedPendingReview[];
  error: string;
  loading: boolean;
  refresh: () => void;
} {
  const { data, loaded, error, refresh } = reviewsStore.useResource(ownerDid, enabled);
  return {
    reviews: data,
    error,
    loading: Boolean(enabled && ownerDid && !loaded),
    refresh,
  };
}

const receiptsStore = createOwnerResourceStore<CaptureReceipt[]>({
  initialData: () => [],
  fetch: async () => {
    const data = await backgroundApi<{ receipts: CaptureReceipt[] }>('/receipts');
    return Array.isArray(data.receipts) ? data.receipts : [];
  },
  formatError: err => ({ message: err instanceof Error ? err.message : 'Unable to load receipts.' }),
  subscribe: (ownerDid, triggerRefresh) => watchChanges(ownerDid, 'receipts', triggerRefresh),
});

export async function refreshSharedReceipts(
  ownerDid: string,
  options?: { markDirtyIfInFlight?: boolean },
): Promise<CaptureReceipt[]> {
  return (await receiptsStore.refresh(ownerDid, options))?.data ?? [];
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
  const { data, loaded, error, refresh } = receiptsStore.useResource(ownerDid, enabled);
  return { receipts: data, loaded, error, refresh };
}

interface AppsPayload {
  apps: PersonalApp[];
  accessRequired: boolean;
}

interface AppsState extends AppsPayload {
  ownerDid: string;
  loaded: boolean;
  error: string;
  errorCode?: string;
}

const appsStore = createOwnerResourceStore<AppsPayload>({
  initialData: () => ({ apps: [], accessRequired: false }),
  fetch: async () => {
    const data = await backgroundApi<{ apps: PersonalApp[]; accessRequired?: boolean }>('/apps');
    return {
      apps: Array.isArray(data.apps) ? data.apps : [],
      accessRequired: data.accessRequired === true,
    };
  },
  formatError: err => ({ message: errorText(err), code: errorCodeOf(err) }),
  subscribe: (ownerDid, triggerRefresh) => {
    const stopApps = watchChanges(ownerDid, 'apps', triggerRefresh);
    const stopJobs = watchChanges(ownerDid, 'jobs', detail => {
      const pushed = detail?.jobs;
      if (!pushed) {
        triggerRefresh();
        return;
      }
      if (
        pushed.some(job => (job.kind === 'apps.build' || job.kind === 'apps.publish') && job.status === 'succeeded')
      ) {
        triggerRefresh();
      }
    });
    return () => {
      stopApps();
      stopJobs();
    };
  },
});

export async function refreshSharedApps(
  ownerDid: string,
  options?: { markDirtyIfInFlight?: boolean },
): Promise<AppsState | undefined> {
  const state = await appsStore.refresh(ownerDid, options);
  if (!state) return undefined;
  return {
    ownerDid: state.ownerDid,
    apps: state.data.apps,
    accessRequired: state.data.accessRequired,
    loaded: state.loaded,
    error: state.error,
    errorCode: state.errorCode,
  };
}

export function useSharedApps(
  ownerDid: string | undefined,
  enabled = true,
): {
  apps: PersonalApp[];
  accessRequired: boolean;
  loaded: boolean;
  error: string;
  errorCode?: string;
  refresh: () => void;
} {
  const { data, loaded, error, errorCode, refresh } = appsStore.useResource(ownerDid, enabled);
  return {
    apps: data.apps,
    accessRequired: data.accessRequired,
    loaded,
    error,
    errorCode,
    refresh,
  };
}

// Persistent owner-scoped undo job tracker:
// - Tracks each admitted job immediately (even when a sibling in the same batch returns 503).
// - Retains last known & terminal job snapshots so jobs evicted past the recent 50-job window
//   never revert to an infinite "Undoing…" spinner.
// - Follows exact non-terminal jobs via GET /jobs/:id whenever they are missing from the recent list.
interface TrackedUndoOp {
  operationId: string;
  jobId: string;
  attempt: number;
  job?: BackgroundJob;
}

export interface UndoTarget {
  operationId: string;
  module?: string;
  path?: string;
  operation?: 'create' | 'update' | 'delete';
  status?: 'saved' | 'updated' | 'deleted';
  receipt?: CaptureReceipt;
  liveJob?: BackgroundJob;
}

export interface SubmitTrackedUndoResult {
  admitted: Array<{ operationId: string; job: BackgroundJob }>;
  errors: string[];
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
  reviewsStore.clear(ownerDid);
  receiptsStore.clear(ownerDid);
  appsStore.clear(ownerDid);
  if (!ownerDid) {
    trackedUndoByOwner.clear();
    undoJobLookups.clear();
  } else {
    trackedUndoByOwner.delete(ownerDid);
    for (const key of undoJobLookups.keys()) {
      if (key.startsWith(`${ownerDid}\n`)) undoJobLookups.delete(key);
    }
  }
  emitUndo();
}

/**
 * Authorizes the minimal required wallet permission (`write` to restore deletes/updates,
 * `delete` to reverse creates), submits `capture.undo` with retry-aware idempotency keys,
 * and tracks every admitted job immediately.
 */
export async function submitTrackedUndo(
  ownerDid: string,
  targets: readonly UndoTarget[],
  options?: {
    recentJobs?: readonly BackgroundJob[];
    requireResolvedOperation?: boolean;
    onReloadJobs?: () => void;
  },
): Promise<SubmitTrackedUndoResult> {
  if (!ownerDid || browserData.getSnapshot().did !== ownerDid) {
    throw new Error('The connected wallet changed.');
  }
  if (!targets.length) return { admitted: [], errors: [] };

  let freshReceiptMap: Map<string, CaptureReceipt> | undefined;
  const needsLookup = targets.some(
    target =>
      !target.receipt &&
      (!target.module || (!target.operation && target.status !== 'deleted' && target.status !== 'updated')),
  );
  if (needsLookup) {
    const fresh = await refreshSharedReceipts(ownerDid);
    if (browserData.getSnapshot().did !== ownerDid) {
      throw new Error('The connected wallet changed.');
    }
    freshReceiptMap = new Map<string, CaptureReceipt>();
    for (const r of fresh) {
      if (r && typeof r.operationId === 'string') freshReceiptMap.set(r.operationId, r);
    }
  }

  const resolvedTargets = targets.map(target => {
    const candidate = freshReceiptMap?.get(target.operationId);
    const verifiedCandidate =
      candidate &&
      (!target.module || candidate.module === target.module) &&
      (!target.path || candidate.path === target.path)
        ? candidate
        : undefined;
    return { ...target, receipt: target.receipt ?? verifiedCandidate };
  });

  if (options?.requireResolvedOperation) {
    const unresolved = resolvedTargets.find(item => item.status === 'saved' && !item.operation && !item.receipt);
    if (unresolved) {
      throw new Error('Save details are still loading. Try Undo again in a moment.');
    }
  }

  const accessByModule: Record<string, 'write' | 'delete'> = {};
  let allDeleted = true;
  for (const item of resolvedTargets) {
    const isDelete =
      item.status === 'deleted' ||
      item.operation === 'delete' ||
      item.receipt?.operation === 'delete' ||
      item.receipt?.after === null;
    if (!isDelete) allDeleted = false;
    const isDeleteOrEdit =
      isDelete ||
      item.status === 'updated' ||
      item.operation === 'update' ||
      item.receipt?.operation === 'update' ||
      isRecord(item.receipt?.before);
    const moduleUri = item.module ?? item.receipt?.module;
    if (moduleUri) {
      const needed: 'write' | 'delete' = isDeleteOrEdit ? 'write' : 'delete';
      if (accessByModule[moduleUri] !== 'delete') {
        accessByModule[moduleUri] = needed;
      }
    }
  }

  const neededModules = Object.keys(accessByModule);
  if (neededModules.length > 0) {
    const plural = resolvedTargets.length > 1;
    const needsDelete = Object.values(accessByModule).includes('delete');
    const purpose = allDeleted
      ? plural
        ? 'Restore removed records in your Enbox Node.'
        : 'Restore this removed record in your Enbox Node.'
      : needsDelete
        ? plural
          ? 'Undo saved records in your Enbox Node.'
          : 'Undo this saved record in your Enbox Node.'
        : plural
          ? 'Restore previous versions of edited records.'
          : 'Restore the previous version of this edited record.';
    await withApprovalReason({ purpose }, () => browserBackground.authorize(neededModules, true, accessByModule));
    if (browserData.getSnapshot().did !== ownerDid) {
      throw new Error('The connected wallet changed.');
    }
  }

  const recentById = new Map((options?.recentJobs ?? []).map(job => [job.id, job]));
  const ownerTracked = trackedUndoByOwner.get(ownerDid);
  const admitted: Array<{ operationId: string; job: BackgroundJob }> = [];
  const errors: string[] = [];

  const outcomes = await Promise.allSettled(
    resolvedTargets.map(async item => {
      const tracked = ownerTracked?.get(item.operationId);
      const prevJob = item.liveJob ?? (tracked ? (recentById.get(tracked.jobId) ?? tracked.job) : undefined);
      const isExplicitRetry = Boolean(
        tracked && prevJob && (prevJob.status === 'failed' || prevJob.status === 'cancelled'),
      );
      const nextAttempt = isExplicitRetry ? tracked!.attempt + 1 : (tracked?.attempt ?? 0);
      const idempotencyKey =
        nextAttempt === 0 ? `undo:${item.operationId}` : `undo:${item.operationId}:retry:${nextAttempt}`;
      const job = await browserBackground.submit('capture.undo', { operationId: item.operationId }, idempotencyKey);
      trackUndoJob(ownerDid, item.operationId, job, nextAttempt);
      admitted.push({ operationId: item.operationId, job });
    }),
  );

  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      errors.push(errorText(outcome.reason));
    }
  }
  if (admitted.length > 0) {
    options?.onReloadJobs?.();
    void refreshSharedReceipts(ownerDid);
  }
  return { admitted, errors };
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

function reconcileTrackedUndoJobs(
  ownerDid: string,
  incomingJobs: readonly BackgroundJob[],
  options: { lookupMissing: boolean },
): void {
  const prevMap = trackedUndoByOwner.get(ownerDid);
  if (!prevMap || prevMap.size === 0) return;

  const byId = new Map(incomingJobs.map(job => [job.id, job]));
  let nextMap: Map<string, TrackedUndoOp> | undefined;
  for (const [opId, tracked] of prevMap.entries()) {
    const live = byId.get(tracked.jobId);
    if (live) {
      if (shouldAdoptUndoJob(tracked.job, live)) {
        nextMap ??= new Map(prevMap);
        nextMap.set(opId, { ...tracked, job: live });
      }
    } else if (options.lookupMissing && (!tracked.job || !isTerminalJob(tracked.job.status))) {
      lookupTrackedUndoJob(ownerDid, opId, tracked.jobId);
    }
  }
  if (nextMap) {
    trackedUndoByOwner.set(ownerDid, nextMap);
    emitUndo();
  }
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
    if (ownerDid) reconcileTrackedUndoJobs(ownerDid, recentJobs, { lookupMissing: true });
  }, [ownerDid, recentJobs]);

  // Apply pushed SSE updates for tracked undo job IDs only; only re-fetch missing jobs on bare invalidations.
  useEffect(() => {
    if (!ownerDid) return;
    return watchChanges(ownerDid, 'jobs', detail => {
      const tracked = trackedUndoByOwner.get(ownerDid);
      if (!tracked || tracked.size === 0) return;
      if (!detail?.jobs) {
        reconcileTrackedUndoJobs(ownerDid, [], { lookupMissing: true });
        return;
      }
      const trackedJobIds = new Set<string>();
      for (const op of tracked.values()) trackedJobIds.add(op.jobId);
      const relevant = detail.jobs.filter(job => trackedJobIds.has(job.id));
      if (relevant.length > 0) {
        reconcileTrackedUndoJobs(ownerDid, relevant, { lookupMissing: false });
      }
    });
  }, [ownerDid]);

  if (!ownerDid) return EMPTY_TRACKED_UNDO;
  return trackedUndoByOwner.get(ownerDid) ?? EMPTY_TRACKED_UNDO;
}
