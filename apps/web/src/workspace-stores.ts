import { useCallback, useEffect, useState } from 'react';
import { isTerminalJob, type BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground } from './background-client';
import { watchChanges } from './change-stream';
import { browserData } from './enbox';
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

  const applyPush = (ownerDid: string, data: T) => {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid || (cache && cache.ownerDid !== ownerDid)) return;
    pushVersion++;
    dirty = false;
    needsRevalidate = false;
    cache = { ownerDid, data, loaded: true, error: '', errorCode: undefined };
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
          () => void refresh(ownerDid),
          next => applyPush(ownerDid, next),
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

const activeReviews = (reviews: readonly SharedPendingReview[]) =>
  reviews.filter(review => review.status === 'pending' || review.status === 'approved');

const reviewsStore = createOwnerResourceStore<SharedPendingReview[]>({
  initialData: () => [],
  fetch: async () => {
    const data = await backgroundApi<{ reviews: SharedPendingReview[] }>('/reviews');
    return Array.isArray(data.reviews) ? activeReviews(data.reviews) : [];
  },
  formatError: err => ({ message: errorText(err) }),
  subscribe: (ownerDid, triggerRefresh, applyPush) => {
    const stopReviews = watchChanges(ownerDid, 'reviews', detail =>
      detail?.reviews ? applyPush(activeReviews(detail.reviews as SharedPendingReview[])) : triggerRefresh(),
    );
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

export function useSharedReviews(ownerDid: string | undefined, enabled = true) {
  const { data, loaded, error, refresh } = reviewsStore.useResource(ownerDid, enabled);
  return { reviews: data, error, loading: Boolean(enabled && ownerDid && !loaded), refresh };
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

export function useSharedReceipts(ownerDid: string | undefined, enabled = true) {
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

export function useSharedApps(ownerDid: string | undefined, enabled = true) {
  const { data, loaded, error, errorCode, refresh } = appsStore.useResource(ownerDid, enabled);
  return { apps: data.apps, accessRequired: data.accessRequired, loaded, error, errorCode, refresh };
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

interface UndoTarget {
  operationId: string;
  module?: string;
  path?: string;
  operation?: 'create' | 'update' | 'delete';
  status?: 'saved' | 'updated' | 'deleted';
  receipt?: CaptureReceipt;
  liveJob?: BackgroundJob;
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

/** Authorizes minimal wallet access (`write` for deletes/edits, `delete` for creates) and submits `capture.undo`. */
export async function submitTrackedUndo(
  ownerDid: string,
  targets: readonly UndoTarget[],
  options?: { recentJobs?: readonly BackgroundJob[]; requireResolvedOperation?: boolean; onReloadJobs?: () => void },
): Promise<{ admitted: Array<{ operationId: string; job: BackgroundJob }>; errors: string[] }> {
  const assertOwner = () => {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) throw new Error('The connected wallet changed.');
  };
  assertOwner();
  if (!targets.length) return { admitted: [], errors: [] };

  const needsLookup = targets.some(
    t => !t.receipt && (!t.module || (!t.operation && t.status !== 'deleted' && t.status !== 'updated')),
  );
  const freshByOp = needsLookup
    ? new Map(
        (await refreshSharedReceipts(ownerDid))
          .filter(r => typeof r?.operationId === 'string')
          .map(r => [r.operationId, r]),
      )
    : undefined;
  assertOwner();

  const resolved = targets.map(t => {
    const c = freshByOp?.get(t.operationId);
    const ok = c && (!t.module || c.module === t.module) && (!t.path || c.path === t.path);
    return { ...t, receipt: t.receipt ?? (ok ? c : undefined) };
  });
  if (options?.requireResolvedOperation && resolved.some(t => t.status === 'saved' && !t.operation && !t.receipt)) {
    throw new Error('Save details are still loading. Try Undo again in a moment.');
  }

  const access: Record<string, 'write' | 'delete'> = {};
  let allDeleted = true;
  for (const t of resolved) {
    const isDel =
      t.status === 'deleted' ||
      t.operation === 'delete' ||
      t.receipt?.operation === 'delete' ||
      t.receipt?.after === null;
    if (!isDel) allDeleted = false;
    const mod = t.module ?? t.receipt?.module;
    if (mod && access[mod] !== 'delete') {
      const writeBack =
        isDel ||
        t.status === 'updated' ||
        t.operation === 'update' ||
        t.receipt?.operation === 'update' ||
        isRecord(t.receipt?.before);
      access[mod] = writeBack ? 'write' : 'delete';
    }
  }
  const mods = Object.keys(access);
  if (mods.length) {
    const p = resolved.length > 1;
    const purpose = allDeleted
      ? `Restore ${p ? 'removed records' : 'this removed record'} in your Enbox Node.`
      : Object.values(access).includes('delete')
        ? `Undo ${p ? 'saved records' : 'this saved record'} in your Enbox Node.`
        : `Restore ${p ? 'previous versions of edited records' : 'the previous version of this edited record'}.`;
    await withApprovalReason({ purpose }, () => browserBackground.authorize(mods, true, access));
    assertOwner();
  }

  const recentById = new Map((options?.recentJobs ?? []).map(j => [j.id, j]));
  const ownerTracked = trackedUndoByOwner.get(ownerDid);
  const admitted: Array<{ operationId: string; job: BackgroundJob }> = [];
  const errors: string[] = [];
  await Promise.all(
    resolved.map(async t => {
      try {
        const tracked = ownerTracked?.get(t.operationId);
        const prev = t.liveJob ?? (tracked ? (recentById.get(tracked.jobId) ?? tracked.job) : undefined);
        const attempt =
          tracked && (prev?.status === 'failed' || prev?.status === 'cancelled')
            ? tracked.attempt + 1
            : (tracked?.attempt ?? 0);
        const key = attempt === 0 ? `undo:${t.operationId}` : `undo:${t.operationId}:retry:${attempt}`;
        const job = await browserBackground.submit('capture.undo', { operationId: t.operationId }, key);
        trackUndoJob(ownerDid, t.operationId, job, attempt);
        admitted.push({ operationId: t.operationId, job });
      } catch (err) {
        errors.push(errorText(err));
      }
    }),
  );
  if (admitted.length) {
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
  lookupMissing: boolean,
): void {
  const prevMap = trackedUndoByOwner.get(ownerDid);
  if (!prevMap?.size) return;
  const byId = new Map(incomingJobs.map(job => [job.id, job]));
  let nextMap: Map<string, TrackedUndoOp> | undefined;
  for (const [opId, tracked] of prevMap.entries()) {
    const live = byId.get(tracked.jobId);
    if (live) {
      if (shouldAdoptUndoJob(tracked.job, live)) {
        nextMap ??= new Map(prevMap);
        nextMap.set(opId, { ...tracked, job: live });
      }
    } else if (lookupMissing && (!tracked.job || !isTerminalJob(tracked.job.status))) {
      lookupTrackedUndoJob(ownerDid, opId, tracked.jobId);
    }
  }
  if (nextMap) {
    trackedUndoByOwner.set(ownerDid, nextMap);
    emitUndo();
  }
}

export function deriveUndoStatus(undone: boolean, tracked: TrackedUndoOp | undefined, liveJob?: BackgroundJob) {
  const job = liveJob ?? tracked?.job;
  const done = undone || job?.status === 'succeeded';
  const waitingJob =
    !done &&
    job &&
    (job.status === 'waiting_permission' || job.status === 'waiting_review' || job.status === 'waiting_configuration')
      ? job
      : undefined;
  const cancelled = !done && job?.status === 'cancelled';
  const failure = !done && job?.status === 'failed' ? job.error?.message || 'Could not undo this item.' : undefined;
  const running =
    !done &&
    !waitingJob &&
    !cancelled &&
    !failure &&
    Boolean((job && (job.status === 'queued' || job.status === 'running')) || (tracked && !job));
  return { job, done, waitingJob, cancelled, failure, running };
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

  useEffect(() => {
    if (ownerDid) reconcileTrackedUndoJobs(ownerDid, recentJobs, true);
  }, [ownerDid, recentJobs]);

  useEffect(() => {
    if (!ownerDid) return;
    return watchChanges(ownerDid, 'jobs', detail => {
      const tracked = trackedUndoByOwner.get(ownerDid);
      if (!tracked?.size) return;
      if (!detail?.jobs) return reconcileTrackedUndoJobs(ownerDid, [], true);
      const ids = new Set([...tracked.values()].map(op => op.jobId));
      const relevant = detail.jobs.filter(job => ids.has(job.id));
      if (relevant.length) reconcileTrackedUndoJobs(ownerDid, relevant, false);
    });
  }, [ownerDid]);

  if (!ownerDid) return EMPTY_TRACKED_UNDO;
  return trackedUndoByOwner.get(ownerDid) ?? EMPTY_TRACKED_UNDO;
}
