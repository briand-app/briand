import { useEffect, useState, useRef } from 'react';
import { Check, Pencil, RotateCcw, CalendarDays, LoaderCircle } from 'lucide-react';
import { sha256Hex } from '@briand/shared/capability-contract';
import { TASKS_MODULE_URI } from '../app-ideas';
import { retrySignInNow } from '../inference-auth';
import { isConnectCancelledError } from '../error-text';
import { browserBackground, backgroundApi } from '../background-client';
import { browserData, browserProtocols } from '../enbox';
import { withApprovalReason } from '../wallet-approval';
import { MarkdownContent } from '../shared/markdown';
import { errorText } from '../shared/ui';
import type { LibraryRow } from './LibraryViews';
import { observeRecords } from './library-reader';

const notebook = 'https://enbox.id/modules/notebook/v1';
async function save(owner: string, task: boolean, body: object) {
  if (browserData.getSnapshot().did !== owner) throw new Error('Wallet changed.');
  retrySignInNow();
  await withApprovalReason({ purpose: task ? 'Update this saved task.' : 'Save changes to this notebook page.' }, () =>
    browserBackground.authorize([task ? TASKS_MODULE_URI : notebook], true, 'write'),
  );
  const result = await backgroundApi<{ saved: boolean }>(
    '/library/' + (task ? 'task' : 'notebook'),
    {
      method: task ? 'PATCH' : 'PUT',
      body: JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
    },
    { expectedOwner: owner, retrySignIn: true },
  );
  if (!result.saved) throw new Error('Couldn’t confirm your changes.');
}
const asText = (value: unknown) => (typeof value === 'string' ? value : '');
function taskDraft(row: LibraryRow) {
  const data = row.data as Record<string, unknown>;
  const date = new Date(asText(data.dueAt));
  const time = Number.isNaN(date.getTime())
    ? ''
    : new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return {
    title: asText(data.title),
    description: asText(data.description),
    priority: asText(data.priority),
    state: asText(data.state),
    day: time.slice(0, 10) || asText(data.dueOn),
    time: time.slice(11),
  };
}

export function TaskControls({
  owner,
  row,
  item,
  onReload,
}: {
  owner: string;
  row: LibraryRow;
  item: Record<string, unknown>;
  onReload(): void;
}) {
  const [edit, setEdit] = useState<LibraryRow>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const done = item.state === 'done';
  const changed = edit && edit.dataCid !== row.dataCid;
  async function update(changes: Record<string, unknown>) {
    if (!row.dataCid || busy || changed) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await save(owner, true, { changes, recordId: row.id, expectedDataCid: row.dataCid });
      setEdit(undefined);
      setNotice('Task saved.');
      onReload();
    } catch (problem) {
      setError(errorText(problem));
      if (!isConnectCancelledError(problem)) onReload();
    } finally {
      setBusy(false);
    }
  }
  if (!row.dataCid) return <p className="record-note">Refresh to get the latest version before editing this task.</p>;
  const initial = edit && taskDraft(edit);
  return (
    <div className="library-edit">
      {initial ? (
        <form
          onSubmit={e => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            const changes: Record<string, unknown> = {};
            for (const key of ['title', 'description', 'state', 'priority'] as const) {
              const raw = asText(form.get(key)).replace(/\r\n?/g, '\n');
              if (raw === initial[key].replace(/\r\n?/g, '\n')) continue;
              const value = key === 'description' && raw.trim() ? raw : raw.trim();
              if (value !== initial[key]) changes[key] = value || null;
            }
            const day = asText(form.get('day')),
              time = asText(form.get('time'));
            if (day !== initial.day || time !== initial.time) {
              if (time && !day) {
                setError('Choose a date for this time.');
                return;
              }
              if (time) {
                const instant = new Date(day + 'T' + time);
                if (
                  !Number.isFinite(instant.getTime()) ||
                  new Date(instant.getTime() - instant.getTimezoneOffset() * 60000).toISOString().slice(0, 16) !==
                    day + 'T' + time
                ) {
                  setError('That local time does not exist. Choose another time.');
                  return;
                }
              }
              changes.dueOn = day && !time ? day : null;
              changes.dueAt = day && time ? new Date(day + 'T' + time).toISOString() : null;
            }
            if (!Object.keys(changes).length) {
              setEdit(undefined);
              setError('');
              return;
            }
            void update(changes);
          }}
        >
          <fieldset disabled={busy}>
            <label className="wide">
              Task
              <input name="title" required maxLength={256} defaultValue={initial.title} />
            </label>
            <label>
              Status
              <select name="state" defaultValue={initial.state}>
                <option value="todo">To do</option>
                <option value="in-progress">In progress</option>
                <option value="done">Done</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
            <label>
              Priority
              <select name="priority" defaultValue={initial.priority}>
                <option value="">No priority</option>
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
            </label>
            <label>
              Due date
              <input type="date" name="day" defaultValue={initial.day} />
            </label>
            <label>
              Local time
              <input type="time" name="time" defaultValue={initial.time} />
            </label>
            <label className="wide">
              Description
              <textarea name="description" rows={3} maxLength={32768} defaultValue={initial.description} />
            </label>
            {changed && (
              <p className="inline-warning wide" role="alert">
                This task changed elsewhere. Cancel to see the latest version.
              </p>
            )}
            <div className="library-edit-buttons wide">
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setEdit(undefined);
                  setError('');
                }}
              >
                Cancel
              </button>
              <button type="submit" className="button primary" disabled={!!changed}>
                Save task
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <div className="library-edit-buttons">
          <button
            type="button"
            disabled={busy}
            className="button primary"
            onClick={() => void update({ state: done ? 'todo' : 'done' })}
          >
            {busy ? <LoaderCircle className="spin" size={16} /> : done ? <RotateCcw size={16} /> : <Check size={16} />}
            {done ? 'Reopen task' : 'Mark complete'}
          </button>
          <button
            type="button"
            disabled={busy}
            className="button secondary"
            onClick={() => {
              setEdit(row);
              setNotice('');
              setError('');
            }}
          >
            <Pencil size={15} /> Edit task
          </button>
          {notice && <span role="status">{notice}</span>}
        </div>
      )}
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function SeriesDates({ row }: { row: LibraryRow }) {
  const [more, setMore] = useState(false);
  if (row.scheduleUnavailable)
    return <p className="inline-warning">Couldn’t calculate the next dates for this event.</p>;
  const dates = row.occurrences ?? [];
  return (
    <section className="series-dates">
      <h4>
        <CalendarDays size={17} />
        Upcoming dates
      </h4>
      {!dates.length && <p>No dates in the next year.</p>}
      {dates.slice(0, more ? dates.length : 4).map(({ start, end, allDay, location }, i) => (
        <div key={start.getTime() + ':' + i}>
          <time dateTime={start.toISOString()}>
            {start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}
          </time>
          <span>
            {allDay ? 'All day' : start.toLocaleTimeString(undefined, { timeStyle: 'short' })}
            {end && !allDay && ' – ' + end.toLocaleTimeString(undefined, { timeStyle: 'short' })}
          </span>
          {location && <span>{location}</span>}
        </div>
      ))}
      {dates.length > 4 && (
        <button type="button" className="text-button" onClick={() => setMore(!more)}>
          {more ? 'Show less' : 'Show dates for the next 12 months'}
        </button>
      )}
    </section>
  );
}

export function NotebookBody({ owner, page, local }: { owner: string; page: string; local: boolean }) {
  const [text, setText] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const [base, setBase] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, reload] = useState(0);
  const afterSave = useRef<() => void>(undefined);
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    let controller: AbortController | undefined;
    async function read() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      try {
        const result = local
          ? await browserProtocols.notebookPage(owner, page, signal)
          : await backgroundApi<{ text: string }>(
              '/library/notebook?' + new URLSearchParams({ page }),
              { signal, cache: 'no-store' },
              { expectedOwner: owner },
            );
        if (signal.aborted) return;
        if (typeof result.text !== 'string') throw new Error('Couldn’t read this page.');
        setText(result.text);
        setDenied(false);
        setError('');
      } catch (problem) {
        if (signal.aborted) return;
        if ([401, 403, 404].includes(Number((problem as { status?: number }).status))) {
          setText(undefined);
          setDraft(undefined);
          setBase('');
          setDenied(true);
        }
        setError(errorText(problem));
      }
    }
    void read();
    const observer = observeRecords(owner, read);
    afterSave.current = observer.afterSave;
    return () => {
      controller?.abort();
      afterSave.current = undefined;
      observer.stop();
    };
  }, [owner, page, attempt, local]);
  async function submit() {
    if (draft === undefined || text !== base || busy) return;
    setBusy(true);
    try {
      if (new TextEncoder().encode(draft).byteLength > 1_048_576)
        throw new Error('This page is over the 1 MiB limit. Shorten it before saving.');
      await save(owner, false, { page, text: draft, expectedTextHash: await sha256Hex(base) });
      setText(draft);
      setDraft(undefined);
      setError('');
      afterSave.current?.();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="notebook-reader">
      {error && (
        <p className="inline-error" role="alert">
          {error}{' '}
          <button type="button" className="text-button" onClick={() => reload(n => n + 1)}>
            Reload page
          </button>
        </p>
      )}
      {text === undefined && !error && <p role="status">Opening page…</p>}
      {!denied &&
        text !== undefined &&
        (draft === undefined ? (
          <>
            <div className="markdown">
              {text ? <MarkdownContent notebook>{text}</MarkdownContent> : <p>This page is empty.</p>}
            </div>
            <button
              type="button"
              className="button secondary"
              onClick={() => {
                setDraft(text);
                setBase(text);
              }}
            >
              <Pencil size={15} /> Edit page
            </button>
          </>
        ) : (
          <>
            <label>
              Page text
              <textarea rows={10} value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} />
            </label>
            {base !== text && (
              <p className="inline-warning" role="alert">
                This page changed elsewhere. Copy your draft before cancelling to see the latest text.
              </p>
            )}
            <div className="library-edit-buttons">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => {
                  setDraft(undefined);
                  reload(n => n + 1);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button primary"
                disabled={busy || base !== text || draft === text}
                onClick={() => void submit()}
              >
                {busy ? 'Saving…' : 'Save page'}
              </button>
            </div>
          </>
        ))}
    </section>
  );
}
