import { isRecord } from '@briand/shared/record-schema';
import { EVENTS_MODULE_URI, TASKS_MODULE_URI } from '../app-ideas';
import { backgroundApi } from '../background-client';
import { watchChanges } from '../change-stream';
import { isConfidentialMode } from '../confidential/config';
import { mapWithConcurrency } from '../dwn-client-pacing';
import { browserData, browserProtocols } from '../enbox';
import type { LibraryRow } from './LibraryViews';

type Page = { records: LibraryRow[]; nextCursor?: string };

export function observeRecords(owner: string, reload: () => void) {
  let timer: number | undefined;
  let lastRefresh = -Infinity;
  let due = Infinity;
  // A local save normally gets its own change event. Give the stream a chance
  // to satisfy the refresh, while still refreshing on a disconnected stream.
  function schedule(delay: number) {
    const next = performance.now() + delay;
    if (next >= due) return;
    due = next;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = undefined;
      due = Infinity;
      lastRefresh = performance.now();
      reload();
    }, delay);
  }
  const pushed = () => schedule(30);
  const unwatch = [watchChanges(owner, 'receipts', pushed), watchChanges(owner, 'records', pushed)];
  const onReturn = () => {
    if (document.hidden) return;
    // Keep a trailing check so a second tab switch cannot hide a revocation.
    schedule(Math.max(150, lastRefresh + 2000 - performance.now()));
  };
  const online = () => schedule(150);
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', onReturn);
  return {
    afterSave: () => schedule(350),
    stop() {
      window.clearTimeout(timer);
      unwatch.forEach(stop => stop());
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', onReturn);
    },
  };
}

export async function readCollection(
  owner: string,
  module: string,
  path: string,
  signal: AbortSignal,
  localId?: string,
  parentContextId?: string,
  horizon = 366,
) {
  function check() {
    signal.throwIfAborted();
    if (browserData.getSnapshot().did !== owner) throw new Error('Wallet changed.');
  }
  async function readAll(path: string, parentContextId?: string) {
    const pages = new Map<string, LibraryRow>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      check();
      const query = { path, ...(parentContextId ? { parentContextId } : {}), ...(cursor ? { cursor } : {}) };
      const page: Page =
        localId || isConfidentialMode()
          ? await browserProtocols.records(localId ?? module, { ...query, limit: 100 })
          : await backgroundApi<Page>('/records?' + new URLSearchParams({ module, ...query }), {
              signal,
              cache: 'no-store',
            });
      check();
      const count = pages.size;
      for (const row of page.records) pages.set(row.id, row);
      cursor = page.nextCursor;
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 199 || pages.size === count)
          throw new Error('Could not load every page. Retry to see complete results.');
        cursors.add(cursor);
      }
    } while (cursor);
    return [...pages.values()];
  }
  const rows = await readAll(path, parentContextId);
  const events = module === EVENTS_MODULE_URI && path === 'event';
  if (!events && !(module === TASKS_MODULE_URI && path === 'task' && horizon === 7)) return rows;
  const recurring = rows.filter(
    ({ data }) =>
      isRecord(data) &&
      data.recurrence &&
      (events || (!data.completedAt && (data.state === 'todo' || data.state === 'in-progress'))),
  );
  if (!recurring.length) return rows;
  const { occurrences } = await import('./occurrences');
  const from = new Date(),
    until = new Date(from);
  until.setHours(0, 0, 0, 0);
  until.setDate(until.getDate() + horizon);
  // Include overdue task instances from the previous week, even after a refresh
  // just past the due time. Events retain the normal upcoming/ongoing window.
  if (!events) {
    from.setHours(0, 0, 0, 0);
    from.setDate(from.getDate() - 7);
  }
  await mapWithConcurrency(recurring, 3, async row => {
    const data = row.data as Record<string, unknown>;
    const edits = events ? await readAll('event/exception', row.contextId || row.id) : [];
    try {
      row.occurrences = occurrences(
        events ? data : { ...data, startsAt: data.dueAt, startsOn: data.dueOn },
        edits.map(r => r.data).filter(isRecord),
        from,
        until,
      );
    } catch {
      row.scheduleUnavailable = true;
    }
  });
  check();
  return rows;
}
