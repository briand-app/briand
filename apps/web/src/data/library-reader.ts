import { isRecord } from '@briand/shared/record-schema';
import { EVENTS_MODULE_URI, TASKS_MODULE_URI } from '../app-ideas';
import { backgroundApi } from '../background-client';
import { watchChanges } from '../change-stream';
import { mapWithConcurrency } from '../dwn-client-pacing';
import { browserData, browserProtocols } from '../enbox';
import type { LibraryRow } from './LibraryViews';

type Page = { records: LibraryRow[]; nextCursor?: string };

export function observeRecords(owner: string, reload: () => void) {
  const unwatch = [watchChanges(owner, 'receipts', reload), watchChanges(owner, 'records', reload)];
  const onReturn = () => {
    if (!document.hidden) reload();
  };
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  return () => {
    unwatch.forEach(stop => stop());
    window.removeEventListener('focus', onReturn);
    window.removeEventListener('online', onReturn);
    document.removeEventListener('visibilitychange', onReturn);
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
      const page: Page = localId
        ? await browserProtocols.records(localId, { ...query, limit: 100 })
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
  const recurring = rows.filter(row => isRecord(row.data) && row.data.recurrence);
  if (!recurring.length) return rows;
  const { occurrences } = await import('./occurrences');
  const from = new Date(),
    until = new Date(from);
  until.setHours(0, 0, 0, 0);
  until.setDate(until.getDate() + horizon);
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
