import { useEffect, useState } from 'react';
import { isRecord } from '@briand/shared/record-schema';
import { EVENTS_MODULE_URI, TASKS_MODULE_URI } from '../app-ideas';
import { backgroundApi } from '../background-client';
import { isConfidentialMode } from '../confidential/config';
import { getActiveBriandProtocolUri } from '../confidential/vault';
import { observeRecords, readCollection } from '../data/library-reader';
import type { LibraryRow } from '../data/LibraryViews';
import { browserData } from '../enbox';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { useSharedApps } from '../workspace-stores';
import { dayNumber } from './chat-dates';

const defaults = {
  minimal: false,
  greeting: true,
  tasks: true,
  events: true,
  reviews: true,
  chats: true,
  apps: true,
};
export type HomeOptions = typeof defaults;
const preferenceKey = 'home-options';
export const collections = {
  tasks: { module: TASKS_MODULE_URI, path: 'task' },
  events: { module: EVENTS_MODULE_URI, path: 'event' },
};
type Collection = keyof typeof collections;
type Entry = { id: string; title: string; start: Date; end?: Date; allDay: boolean; kind: Collection };

function readDate(value: unknown, allDay: boolean) {
  if (typeof value !== 'string') return;
  // A date without a time belongs to the user's calendar, even west of UTC.
  if (allDay && !/^\d{4}-\d\d-\d\d$/.test(value)) return;
  const date = new Date(allDay ? value + 'T00:00:00' : value);
  if (Number.isFinite(date.getTime())) return date;
}

function preview(kind: Collection, row: LibraryRow): Entry[] {
  if (!isRecord(row) || typeof row.id !== 'string' || !isRecord(row.data)) return [];
  const data = row.data;
  if (typeof data.title !== 'string' || !data.title.trim() || data.completedAt) return [];
  const task = kind === 'tasks';
  if (
    task
      ? !['todo', 'in-progress'].includes(String(data.state))
      : data.state && !['planned', 'confirmed'].includes(String(data.state))
  )
    return [];
  if (data.recurrence)
    return (row.occurrences ?? []).map(event => ({ ...event, title: data.title as string, id: row.id, kind }));
  const timed = task ? data.dueAt : data.startsAt;
  const allDay = !timed;
  const start = readDate(timed ?? (task ? data.dueOn : data.startsOn), allDay);
  if (!start) return [];
  const end = task ? undefined : readDate(allDay ? data.endsOn : data.endsAt, allDay);
  if (allDay && end) end.setDate(end.getDate() + 1);
  return [{ id: row.id, title: data.title.trim(), start, end, allDay, kind }];
}

function useCollection(owner: string | undefined, kind: Collection, revision: number, today: number) {
  const [result, setResult] = useState<{ owner: string; entries: Entry[]; denied: boolean }>();
  useEffect(() => {
    setResult(undefined);
    if (!owner) return;
    const { module, path } = collections[kind];
    let controller: AbortController | undefined;
    async function load() {
      controller?.abort();
      if (!owner || browserData.getSnapshot().did !== owner) {
        setResult(undefined);
        return;
      }
      controller = new AbortController();
      const { signal } = controller;
      try {
        // A session can still list a revoked grant. Never start an authorization
        // flow, or use the previous results as a fallback on access loss.
        const ready = isConfidentialMode()
          ? await browserData.isAuthorized(module, 'read')
          : (
              await backgroundApi<{ ready: boolean }>(`/access?${new URLSearchParams({ module, access: 'read' })}`, {
                signal,
              })
            ).ready;
        if (signal.aborted || browserData.getSnapshot().did !== owner) return;
        if (!ready) {
          setResult({ owner, entries: [], denied: true });
          return;
        }
        const records = await readCollection(owner, module, path, signal, undefined, undefined, 7);
        if (signal.aborted || browserData.getSnapshot().did !== owner) return;
        setResult({ owner, entries: records.flatMap(row => preview(kind, row)), denied: false });
      } catch (error) {
        if (!signal.aborted)
          setResult({ owner, entries: [], denied: [401, 403].includes(Number((error as { status?: number }).status)) });
      }
    }
    const first = window.setTimeout(load, 0);
    const { stop } = observeRecords(owner, load);
    return () => {
      clearTimeout(first);
      controller?.abort();
      stop();
    };
  }, [owner, kind, revision, today]);
  return owner && result?.owner === owner ? result : undefined;
}

function upcoming(entries: Entry[], now: Date) {
  const today = dayNumber(now);
  return entries
    .filter(item => {
      const days = dayNumber(item.start) - today;
      if (days > 6) return false;
      if (item.kind === 'tasks') return true;
      if (item.end) return item.end > now;
      return item.allDay ? days >= 0 : item.start >= now;
    })
    .sort((a, b) => {
      // Put today first, then missed deadlines (newest first), then the week ahead.
      const order = (item: Entry) =>
        item.kind === 'tasks' && dayNumber(item.start) < today ? 1 : dayNumber(item.start) > today ? 2 : 0;
      return order(a) - order(b) || (a.start.getTime() - b.start.getTime()) * (order(a) === 1 ? -1 : 1);
    });
}

export function useHome(app: WorkspaceAppState, active: boolean) {
  const { session, data } = app;
  const owner = active && session.dataReady ? session.browser.did : undefined;
  const [saved, setSaved] = useState<{ owner: string; options: HomeOptions }>();
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    setSaved(undefined);
    setFailed(false);
    if (!owner) return;
    let current = true;
    void browserData
      .readLocalState<unknown>(owner, preferenceKey)
      .then(value => {
        if (!current) return;
        const options = { ...defaults };
        if (isRecord(value)) {
          for (const key of Object.keys(defaults) as (keyof HomeOptions)[]) {
            const enabled = value[key];
            if (typeof enabled === 'boolean') options[key] = enabled;
          }
        }
        setSaved({ owner, options });
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    const update = () => setNow(new Date());
    update();
    const interval = window.setInterval(update, 60_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      current = false;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, [owner]);

  async function save(options: HomeOptions) {
    if (!owner) return;
    await browserData.writeLocalState(owner, preferenceKey, options);
    if (browserData.getSnapshot().did === owner) setSaved({ owner, options });
  }

  const options = owner && saved?.owner === owner ? saved.options : undefined;
  const connection = session.backgroundConnection;
  const ready =
    owner &&
    connection.owner === owner &&
    connection.phase === 'ready' &&
    !session.offline &&
    session.browser.phase === 'connected';
  const modules = ready ? connection.modules : [];
  const enabled = options && !options.minimal && data.dataSyncedForOwner;
  const source = (key: Collection) =>
    enabled && options[key] && modules.includes(collections[key].module) ? owner : undefined;
  const tasks = useCollection(source('tasks'), 'tasks', data.protocolRevision, dayNumber(now));
  const events = useCollection(source('events'), 'events', data.protocolRevision, dayNumber(now));
  const entries = upcoming([...(tasks?.entries ?? []), ...(events?.entries ?? [])], now);
  const library = useSharedApps(owner, !!(enabled && options.apps && modules.includes(getActiveBriandProtocolUri())));
  const apps =
    library.loaded && !library.error && !library.accessRequired
      ? library.apps
          .filter(a => a.currentVersion && (a.status === 'preview' || a.status === 'published'))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 3)
      : [];
  const recent =
    enabled && options.chats
      ? data.conversations.filter(c => c.title.trim() && c.id !== app.chat.selected).slice(0, 3)
      : [];
  const pending = enabled && options.reviews ? data.totalPendingInbox : 0;
  const showGreeting = enabled && options.greeting;
  const name =
    showGreeting && !session.userProfile?.isPlaceholderDisplayName
      ? session.userProfile?.data.displayName.trim()
      : undefined;
  const greeting = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  return {
    owner,
    options,
    failed,
    save,
    now,
    entries,
    apps,
    recent,
    pending,
    ready,
    greeting: showGreeting ? greeting : undefined,
    name,
    access: {
      tasks: modules.includes(TASKS_MODULE_URI) && !tasks?.denied,
      events: modules.includes(EVENTS_MODULE_URI) && !events?.denied,
    },
    populated: !!(entries.length || apps.length || recent.length || pending),
  };
}

export type HomeState = ReturnType<typeof useHome>;
