import { useCallback, useEffect, useMemo, useState } from 'react';
import { isTerminalJob, type BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground } from './background-client';
import { watchChanges } from './change-stream';
import { isConfidentialMode } from './confidential/config';
import { confidentialTransport } from './confidential/transport';
import { browserData } from './enbox';
import { errorCodeOf, errorText } from './error-text';
import { withApprovalReason } from './wallet-approval';

export type SharedPendingReview = CaptureReview & { id: string };

type Listener = () => void;

interface OwnerResourceState<T> {
  ownerDid: string;
  data: T;
  loaded: boolean;
  completedSeq: number;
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
  let startedSeq = 0;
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
      ? { ownerDid, data: config.initialData(), loaded: false, completedSeq: 0, error: '', errorCode: undefined }
      : undefined;
  };

  const applyPush = (ownerDid: string, data: T) => {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid || (cache && cache.ownerDid !== ownerDid)) return;
    pushVersion++;
    const pushSeq = ++startedSeq;
    dirty = false;
    needsRevalidate = false;
    cache = { ownerDid, data, loaded: true, completedSeq: pushSeq, error: '', errorCode: undefined };
    emit();
  };

  const refresh = async (
    ownerDid: string,
    options?: { markDirtyIfInFlight?: boolean },
  ): Promise<OwnerResourceState<T> | undefined> => {
    if (!ownerDid) return undefined;
    if (
      isConfidentialMode() &&
      browserBackground.isExplicitlyStopped(ownerDid) &&
      !confidentialTransport.isSessionOpen(ownerDid)
    ) {
      if (cache?.ownerDid === ownerDid && cache.loaded) {
        return cache;
      }
      if (cache?.ownerDid !== ownerDid) reset(ownerDid);
      cache = {
        ownerDid,
        data: cache?.data ?? config.initialData(),
        loaded: true,
        completedSeq: cache?.completedSeq ?? 0,
        error: 'Workspace is stopped. Send a request to start it again.',
        errorCode: 'WORKSPACE_STOPPED',
      };
      emit();
      return cache;
    }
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
          const fetchSeq = ++startedSeq;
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
              completedSeq: fetchSeq,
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
              completedSeq: cache?.completedSeq ?? 0,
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

  const ensureFresh = (ownerDid: string): number => {
    if (!ownerDid) return 0;
    if (cache?.ownerDid !== ownerDid) reset(ownerDid);
    const target = startedSeq + 1;
    void refresh(ownerDid, { markDirtyIfInFlight: true });
    return target;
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
        const stopConfigWatch = config.subscribe(
          ownerDid,
          () => void refresh(ownerDid),
          next => applyPush(ownerDid, next),
        );
        const initialSnap = browserBackground.getSnapshot();
        let prevPhase = initialSnap.owner === ownerDid ? initialSnap.phase : 'idle';
        const stopBg = browserBackground.subscribe(() => {
          const snap = browserBackground.getSnapshot();
          const nextPhase = snap.owner === ownerDid ? snap.phase : 'idle';
          if (nextPhase !== prevPhase) {
            prevPhase = nextPhase;
            if (nextPhase === 'ready') void refresh(ownerDid);
          }
        });
        stopWatch = () => {
          stopConfigWatch();
          stopBg();
        };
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
        completedSeq: 0,
        error: '',
        errorCode: undefined as string | undefined,
        refresh: triggerRefresh,
      };
    }
    return {
      data: cache.data,
      loaded: cache.loaded,
      completedSeq: cache.completedSeq,
      error: cache.error,
      errorCode: cache.errorCode,
      refresh: triggerRefresh,
    };
  };

  return { refresh, ensureFresh, clear, useResource };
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
  subscribe: (ownerDid, triggerRefresh, applyPush) =>
    watchChanges(ownerDid, 'reviews', detail =>
      detail?.reviews ? applyPush(activeReviews(detail.reviews as SharedPendingReview[])) : triggerRefresh(),
    ),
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

export function ensureFreshSharedApps(ownerDid: string): number {
  return appsStore.ensureFresh(ownerDid);
}

export function useSharedApps(ownerDid: string | undefined, enabled = true) {
  const { data, loaded, completedSeq, error, errorCode, refresh } = appsStore.useResource(ownerDid, enabled);
  return { apps: data.apps, accessRequired: data.accessRequired, loaded, completedSeq, error, errorCode, refresh };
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

const EMPTY_UNDO_JOBS: ReadonlyMap<string, BackgroundJob> = new Map();
let undoOwner: string | undefined;
let undoOps = new Map<string, { job: BackgroundJob; attempt: number }>();
const undoLookups = new Set<string>();
const undoListeners = new Set<Listener>();

const emitUndo = () => {
  for (const listener of undoListeners) listener();
};

function newerJob(current: BackgroundJob, incoming?: BackgroundJob): BackgroundJob {
  if (!incoming || incoming.id !== current.id) return current;
  if (isTerminalJob(current.status) && !isTerminalJob(incoming.status)) return current;
  if (current.updatedAt && incoming.updatedAt && incoming.updatedAt < current.updatedAt) return current;
  if (
    current.status === incoming.status &&
    current.stage === incoming.stage &&
    current.updatedAt === incoming.updatedAt &&
    current.error?.message === incoming.error?.message
  ) {
    return current;
  }
  return incoming;
}

export function clearOwnerWorkspaceStores(ownerDid?: string): void {
  reviewsStore.clear(ownerDid);
  receiptsStore.clear(ownerDid);
  appsStore.clear(ownerDid);
  if (!ownerDid || undoOwner === ownerDid) {
    undoOwner = undefined;
    undoOps = new Map();
    undoLookups.clear();
    emitUndo();
  }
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
  const admitted: Array<{ operationId: string; job: BackgroundJob }> = [];
  const errors: string[] = [];
  await Promise.all(
    resolved.map(async t => {
      try {
        const entry = undoOwner === ownerDid ? undoOps.get(t.operationId) : undefined;
        const prev = t.liveJob ?? (entry ? newerJob(entry.job, recentById.get(entry.job.id)) : undefined);
        const attempt =
          entry && (prev?.status === 'failed' || prev?.status === 'cancelled')
            ? entry.attempt + 1
            : (entry?.attempt ?? 0);
        const key = attempt === 0 ? `undo:${t.operationId}` : `undo:${t.operationId}:retry:${attempt}`;
        const job = await browserBackground.submit('capture.undo', { operationId: t.operationId }, key);
        if (undoOwner !== ownerDid) {
          undoOwner = ownerDid;
          undoOps = new Map();
          undoLookups.clear();
        }
        undoOps.set(t.operationId, { job, attempt });
        admitted.push({ operationId: t.operationId, job });
      } catch (err) {
        errors.push(errorText(err));
      }
    }),
  );
  if (admitted.length) {
    emitUndo();
    options?.onReloadJobs?.();
    void refreshSharedReceipts(ownerDid);
  }
  return { admitted, errors };
}

export function deriveUndoStatus(undone: boolean, job: BackgroundJob | undefined) {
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
    Boolean(job && (job.status === 'queued' || job.status === 'running'));
  return { job, done, waitingJob, cancelled, failure, running };
}

/** Derives undo jobs directly from SSE-backed `backgroundWork.jobs`, retaining terminal snapshots and looking up evicted active jobs. */
export function useUndoJobs(
  ownerDid: string | undefined,
  recentJobs: readonly BackgroundJob[] = [],
): ReadonlyMap<string, BackgroundJob> {
  const [version, bump] = useState(0);
  useEffect(() => {
    const listener = () => bump(n => n + 1);
    undoListeners.add(listener);
    return () => {
      undoListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!ownerDid || undoOwner !== ownerDid || !undoOps.size) return;
    const byId = new Map(recentJobs.map(j => [j.id, j]));
    let changed = false;
    for (const [opId, entry] of undoOps) {
      const live = byId.get(entry.job.id);
      if (live) {
        const next = newerJob(entry.job, live);
        if (next !== entry.job) {
          entry.job = next;
          changed = true;
        }
      } else if (!isTerminalJob(entry.job.status) && !undoLookups.has(entry.job.id)) {
        const jobId = entry.job.id;
        undoLookups.add(jobId);
        void backgroundApi<{ job: BackgroundJob }>(`/jobs/${encodeURIComponent(jobId)}`)
          .then(
            data => {
              if (undoOwner !== ownerDid || browserData.getSnapshot().did !== ownerDid) return;
              const cur = undoOps.get(opId);
              if (!cur || cur.job.id !== jobId || !data?.job) return;
              const next = newerJob(cur.job, data.job);
              if (next !== cur.job) {
                cur.job = next;
                emitUndo();
              }
            },
            err => {
              if (
                undoOwner === ownerDid &&
                browserData.getSnapshot().did === ownerDid &&
                (err as { status?: number })?.status === 404 &&
                undoOps.get(opId)?.job.id === jobId
              ) {
                undoOps.delete(opId);
                emitUndo();
              }
            },
          )
          .finally(() => {
            undoLookups.delete(jobId);
          });
      }
    }
    if (changed) emitUndo();
  }, [ownerDid, recentJobs]);

  return useMemo(() => {
    void version;
    if (!ownerDid || undoOwner !== ownerDid || !undoOps.size) return EMPTY_UNDO_JOBS;
    const byId = new Map(recentJobs.map(j => [j.id, j]));
    const out = new Map<string, BackgroundJob>();
    for (const [opId, entry] of undoOps) out.set(opId, newerJob(entry.job, byId.get(entry.job.id)));
    return out;
  }, [ownerDid, recentJobs, version]);
}
