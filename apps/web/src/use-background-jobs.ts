import { useCallback, useEffect, useState } from 'react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { ApiError } from './api';
import { browserBackground } from './background-client';
import { mergeJobs, watchChanges } from './change-stream';
import { isConfidentialMode } from './confidential/config';
import { confidentialTransport } from './confidential/transport';
import { errorText } from './error-text';

export type BackgroundWorkState = ReturnType<typeof useBackgroundJobs>;

export const WORKSPACE_STOPPED_MESSAGE = 'Workspace is stopped. Send a request to start it again.';

export interface BackgroundJobsSnapshot {
  owner?: string;
  jobId?: string;
  jobs: BackgroundJob[];
  error?: string;
  loaded: boolean;
}

/** Settles an unloaded job query to a clear stopped state without clobbering already-loaded jobs. */
export function settleStoppedBackgroundJobs(
  previous: BackgroundJobsSnapshot,
  ownerDid: string,
  jobId?: string,
): BackgroundJobsSnapshot {
  if (previous.owner === ownerDid && previous.jobId === jobId && previous.loaded) return previous;
  return {
    owner: ownerDid,
    jobId,
    jobs: [],
    error: WORKSPACE_STOPPED_MESSAGE,
    loaded: true,
  };
}

/** Recent background jobs (or one job when `jobId` is given). Read once, then kept current
 * by the jobs the change stream pushes (see `change-stream.ts`); read again only when the
 * stream could not say what changed. */
export function useBackgroundJobs(ownerDid?: string, enabled = true, jobId?: string) {
  const [state, setState] = useState<BackgroundJobsSnapshot>({ jobs: [], loaded: false });
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!ownerDid || !enabled) return;
    let active = true,
      running = false,
      again = false;
    const refresh = async () => {
      // A change during a read triggers one more read, so the last change is never missed.
      if (running) {
        again = true;
        return;
      }
      if (!active) return;
      if (
        isConfidentialMode() &&
        browserBackground.isExplicitlyStopped(ownerDid) &&
        !confidentialTransport.isSessionOpen(ownerDid)
      ) {
        setState(previous => settleStoppedBackgroundJobs(previous, ownerDid, jobId));
        return;
      }
      running = true;
      try {
        const jobs = jobId ? [await browserBackground.job(jobId)] : await browserBackground.jobs();
        // A push may have landed while this read was in flight; keep whichever copy is newer.
        if (active)
          setState(previous => ({
            owner: ownerDid,
            jobId,
            jobs:
              previous.owner === ownerDid && previous.jobId === jobId
                ? jobId
                  ? mergeJobs(previous.jobs, jobs, 1)
                  : mergeJobs(
                      previous.jobs.filter(job => jobs.some(item => item.id === job.id)),
                      jobs,
                    )
                : jobs,
            loaded: true,
          }));
      } catch (error) {
        const message =
          jobId && error instanceof ApiError && error.status === 404
            ? 'This request wasn’t found for the connected wallet. Check that you’re signed into the right Enbox Wallet, or return to Inbox.'
            : errorText(error);
        if (active)
          setState(previous => ({
            owner: ownerDid,
            jobId,
            jobs: !jobId && previous.owner === ownerDid && previous.jobId === jobId ? previous.jobs : [],
            error: message,
            loaded: true,
          }));
      } finally {
        running = false;
        if (again) {
          again = false;
          void refresh();
        }
      }
    };
    void refresh();
    const unwatch = watchChanges(ownerDid, 'jobs', detail => {
      const pushed = detail?.jobs;
      if (!pushed) {
        void refresh();
        return;
      }
      setState(previous => {
        if (previous.owner !== ownerDid || previous.jobId !== jobId) return previous;
        if (!jobId) return { ...previous, jobs: mergeJobs(previous.jobs, pushed), loaded: true };
        const job = pushed.find(item => item.id === jobId);
        return job ? { ...previous, jobs: mergeJobs(previous.jobs, [job], 1), loaded: true } : previous;
      });
    });
    const initialSnap = browserBackground.getSnapshot();
    let prevPhase = initialSnap.owner === ownerDid ? initialSnap.phase : 'idle';
    const unwatchBg = browserBackground.subscribe(() => {
      const snap = browserBackground.getSnapshot();
      const nextPhase = snap.owner === ownerDid ? snap.phase : 'idle';
      if (nextPhase !== prevPhase) {
        prevPhase = nextPhase;
        if (nextPhase === 'ready') void refresh();
      }
    });
    return () => {
      active = false;
      unwatch();
      unwatchBg();
    };
  }, [ownerDid, enabled, jobId, revision]);
  const matches = state.owner === ownerDid && state.jobId === jobId && enabled;
  return matches
    ? { owner: state.owner, jobId: state.jobId, jobs: state.jobs, error: state.error, loading: !state.loaded, reload }
    : { owner: ownerDid, jobs: [] as BackgroundJob[], loading: Boolean(enabled && ownerDid), reload };
}
