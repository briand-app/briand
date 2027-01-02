import { useCallback, useEffect, useRef, useState } from 'react';
import type { Enbox } from '@enbox/browser';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { ApiError, type AccountOverviewResponse } from '../api';
import { gatewayApi } from '../approval-service';
import { hasDelegatedModuleGrants } from '../browser-protocols';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import { browserData } from '../enbox';
import { errorText } from '../error-text';

export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const ONE_GIB_BYTES = 1024 ** 3;
const MAX_STORAGE_PAGES = 50;

export interface DwnStorageEstimate {
  status: 'loading' | 'ready' | 'unavailable';
  usedBytes: number | null;
  limitBytes: number;
  recordCount: number;
}
const LOADING_STORAGE: DwnStorageEstimate = {
  status: 'loading',
  usedBytes: null,
  limitBytes: ONE_GIB_BYTES,
  recordCount: 0,
};
const UNAVAILABLE_STORAGE: DwnStorageEstimate = {
  status: 'unavailable',
  usedBytes: null,
  limitBytes: ONE_GIB_BYTES,
  recordCount: 0,
};

/** Earliest reset timestamp (ms) when `plan.active` is true; strictly `null` when `!plan.active`. */
export function nextResetDeadlineMs(overview: AccountOverviewResponse | null): number | null {
  if (!overview || !overview.plan.active) return null;
  const times = [
    overview.plan.weekResetsAt,
    overview.usage.privateAi.resetsAt,
    overview.usage.imageGen.resetsAt,
    overview.usage.videoGen.resetsAt,
  ]
    .map(v => (v ? Date.parse(v) : Number.NaN))
    .filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

export const computeNextTimerDelayMs = (deadlineMs: number, nowMs = Date.now()) =>
  Math.min(MAX_TIMER_DELAY_MS, Math.max(1_000, deadlineMs - nowMs + 1_500));

export function formatResetCountdown(resetsAt: string | null, nowMs = Date.now()): string | null {
  if (!resetsAt) return null;
  const remaining = Date.parse(resetsAt) - nowMs;
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 60_000) return 'Resets in <1m';
  const mins = Math.ceil(remaining / 60_000);
  const days = Math.floor(mins / 1_440),
    hours = Math.floor((mins % 1_440) / 60),
    rem = mins % 60;
  if (days > 0) return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
  if (hours > 0) return rem > 0 ? `Resets in ${hours}h ${rem}m` : `Resets in ${hours}h`;
  return `Resets in ${rem}m`;
}

export function formatStorageUsage(estimate: DwnStorageEstimate): string {
  if (estimate.status === 'loading') return 'Checking…';
  if (estimate.status !== 'ready' || estimate.usedBytes === null) return 'Unavailable';
  const used = Math.max(0, estimate.usedBytes);
  if (used >= ONE_GIB_BYTES * 0.1) return `${(used / ONE_GIB_BYTES).toFixed(2)} GB / 1 GB`;
  if (used >= 1024 * 1024) return `${Math.round(used / (1024 * 1024))} MB / 1 GB`;
  return used > 0 ? '<1 MB / 1 GB' : '0 MB / 1 GB';
}

/** Module-scoped delegated DWN storage estimate over Briand + Files (NEVER an unscoped `{}` query). */
export async function estimateDelegatedDwnStorage(
  api: Enbox,
  modules: ReadonlyArray<{ uri: string; optional: boolean }> = [
    { uri: getActiveBriandProtocolUri(), optional: false },
    { uri: FILES_PROTOCOL_URI, optional: true },
  ],
): Promise<DwnStorageEstimate> {
  if (!api?.dwn?.records?.query || !api.connectedDid) return UNAVAILABLE_STORAGE;
  let usedBytes = 0,
    recordCount = 0;
  try {
    for (const { uri, optional } of modules) {
      if (!(await hasDelegatedModuleGrants(api, uri, ['read'], { revocation: 'local' }))) {
        if (optional) continue;
        return UNAVAILABLE_STORAGE;
      }
      let cursor: unknown;
      for (let i = 0; i < MAX_STORAGE_PAGES; i++) {
        const page = await api.dwn.records.query({
          from: api.connectedDid,
          filter: { module: uri },
          pagination: { limit: 100, ...(cursor !== undefined ? { cursor: cursor as any } : {}) },
        });
        const code = page.status?.code ?? 500;
        if ((code === 401 || code === 403) && optional) break;
        if (code !== 200) return UNAVAILABLE_STORAGE;
        for (const rec of page.records ?? []) {
          const size = (rec as { dataSize?: unknown }).dataSize;
          if (typeof size === 'number' && Number.isFinite(size) && size > 0) usedBytes += size;
          recordCount += 1;
        }
        if (!page.cursor) break;
        cursor = page.cursor;
      }
    }
    return { status: 'ready', usedBytes, limitBytes: ONE_GIB_BYTES, recordCount };
  } catch {
    return UNAVAILABLE_STORAGE;
  }
}

export interface UseAccountUsageOptions {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
}

export function useAccountUsage({ connected, ownerDid, needsRenewal, tenantInactive }: UseAccountUsageOptions) {
  const eligible = connected && Boolean(ownerDid) && !needsRenewal && !tenantInactive;
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [storage, setStorage] = useState<DwnStorageEstimate>(LOADING_STORAGE);
  const revisionRef = useRef(0),
    storageRevRef = useRef(0),
    ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;

  const applyOverview = useCallback((next: AccountOverviewResponse) => {
    revisionRef.current += 1;
    setOverview(next);
    setError('');
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    if (!eligible || !ownerDid) return;
    const reqRev = ++revisionRef.current;
    setLoading(true);
    try {
      const next = await gatewayApi<AccountOverviewResponse>(
        '/account/overview',
        {},
        { expectedOwner: ownerDid, requireConnectedPhase: false },
      );
      if (!next?.accountId || !next.plan || !next.usage) throw new ApiError('Account usage unavailable.', 404);
      if (revisionRef.current === reqRev && ownerRef.current === ownerDid) {
        setOverview(next);
        setError('');
      }
    } catch (err) {
      if (revisionRef.current === reqRev && ownerRef.current === ownerDid) setError(errorText(err));
    } finally {
      if (revisionRef.current === reqRev && ownerRef.current === ownerDid) setLoading(false);
    }
  }, [eligible, ownerDid]);

  const refreshStorage = useCallback(async () => {
    if (!eligible || !ownerDid) return;
    const rev = ++storageRevRef.current;
    try {
      const next = await estimateDelegatedDwnStorage(await browserData.localAccess(ownerDid));
      if (storageRevRef.current === rev && ownerRef.current === ownerDid) setStorage(next);
    } catch {
      if (storageRevRef.current === rev && ownerRef.current === ownerDid) setStorage(UNAVAILABLE_STORAGE);
    }
  }, [eligible, ownerDid]);

  useEffect(() => {
    if (!eligible || !ownerDid) {
      revisionRef.current += 1;
      storageRevRef.current += 1;
      setOverview(null);
      setError('');
      setLoading(false);
      setStorage(LOADING_STORAGE);
      return;
    }
    void refresh();
    void refreshStorage();
  }, [eligible, ownerDid, refresh, refreshStorage]);

  useEffect(() => {
    if (!eligible) return;
    const onWake = () => {
      if (document.visibilityState !== 'hidden') void refresh();
    };
    window.addEventListener('focus', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      window.removeEventListener('focus', onWake);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [eligible, refresh]);

  useEffect(() => {
    const deadline = eligible ? nextResetDeadlineMs(overview) : null;
    if (deadline === null) return;
    let timerId: number | undefined;
    const schedule = () => {
      timerId = window.setTimeout(
        () => (Date.now() < deadline ? schedule() : void refresh()),
        computeNextTimerDelayMs(deadline),
      );
    };
    schedule();
    return () => {
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [eligible, overview, refresh]);

  return { overview, loading, error, storage, applyOverview, refresh, refreshStorage };
}
export type AccountUsageController = ReturnType<typeof useAccountUsage>;
