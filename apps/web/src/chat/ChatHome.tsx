import { useState } from 'react';
import {
  ArrowUpRight,
  CalendarDays,
  ClipboardList,
  ChevronRight,
  Inbox,
  LayoutGrid,
  LockKeyhole,
  MessageCircle,
  Settings2,
  Sparkles,
  Sun,
  Sunrise,
  Moon,
} from 'lucide-react';
import { browserBackground } from '../background-client';
import { withApprovalReason } from '../wallet-approval';
import { InitialTile, Modal } from '../shared/ui';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { chatDayLabel, dayNumber } from './chat-dates';
import { collections, type HomeOptions, type HomeState } from './useHome';
import './home.css';

const labels = {
  minimal: 'Minimal home',
  greeting: 'Personal greeting',
  tasks: 'Tasks and deadlines',
  events: 'Calendar events',
  reviews: 'Inbox review count',
  chats: 'Recent chats',
  apps: 'Personal apps',
};
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });

function CustomizeHome({ home, initial, close }: { home: HomeState; initial: HomeOptions; close(): void }) {
  const [options, setOptions] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function run(action: () => Promise<void>, message: string) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch {
      setError(message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Customize home"
      description="Choose what appears on this device for this wallet."
      className="home-settings"
      onClose={close}
      closeDisabled={busy}
    >
      {(Object.keys(labels) as (keyof HomeOptions)[]).map(key => {
        const disabled = key !== 'minimal' && options.minimal;
        const locked = (key === 'tasks' || key === 'events') && home.ready && !home.access[key];
        return (
          <div className="home-setting" key={key}>
            <label>
              <input
                type="checkbox"
                disabled={disabled || busy}
                checked={!disabled && options[key]}
                onChange={e => setOptions({ ...options, [key]: e.target.checked })}
              />
              <span>
                {labels[key]}
                {key === 'minimal' && <small>Keep just the welcome and message box.</small>}
              </span>
            </label>
            {locked && !disabled && options[key] && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                aria-label={`Allow read access to ${labels[key]}`}
                onClick={() =>
                  void run(
                    () =>
                      withApprovalReason({ purpose: `Show ${labels[key].toLowerCase()} on your home screen.` }, () =>
                        browserBackground.authorize([collections[key].module], true, 'read'),
                      ),
                    'Access was not confirmed. You can keep using home without it.',
                  )
                }
              >
                <LockKeyhole size={14} /> Allow access
              </button>
            )}
          </div>
        );
      })}
      <p className="field-hint">
        Only approved collections can appear. Allowing access opens your wallet. Hiding a section keeps its permissions
        unchanged.
      </p>
      {error && (
        <p className="error-banner" role="alert">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" disabled={busy} className="button secondary" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          className="button primary"
          onClick={() =>
            void run(async () => {
              await home.save(options);
              close();
            }, 'Couldn’t save these settings. Try again.')
          }
        >
          Save changes
        </button>
      </div>
    </Modal>
  );
}

function scheduleLabel(entry: HomeState['entries'][number], now: Date) {
  const delta = dayNumber(entry.start) - dayNumber(now);
  if (entry.kind === 'tasks' && (delta < 0 || (!entry.allDay && entry.start < now))) return 'Overdue';
  if (delta > 0) return delta === 1 ? 'Tomorrow' : weekday.format(entry.start);
  if (entry.allDay) return entry.kind === 'tasks' ? 'Today' : 'All day';
  if (entry.start < now) return 'Now';
  return clock.format(entry.start);
}

function Agenda({ app, home }: { app: WorkspaceAppState; home: HomeState }) {
  const [expanded, setExpanded] = useState(false);
  const { entries, now } = home;
  function plan(routine = false) {
    const sources = [
      entries.some(entry => entry.kind === 'events') && 'calendar events',
      entries.some(entry => entry.kind === 'tasks') && 'saved tasks',
    ]
      .filter(Boolean)
      .join(' and ');
    const request = routine
      ? `Set up a daily briefing at 8 am local time using only my ${sources}. Highlight today’s priorities and anything I should prepare for.`
      : `Brief me on my day using only my ${sources}. Highlight today’s priorities and anything I should prepare for. Don’t change anything.`;
    app.chat.setDraft(request);
    app.chat.composerRef.current?.focus();
  }
  return (
    <section className="home-card" aria-label="Your week">
      <header>
        <h2>Your week</h2>
        {entries.length > 3 && (
          <button className="text-button" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Show less' : `Show all (${entries.length})`}
          </button>
        )}
      </header>
      {entries.slice(0, expanded ? entries.length : 3).map(item => {
        const Icon = item.kind === 'tasks' ? ClipboardList : CalendarDays;
        const label = scheduleLabel(item, now);
        const collection = collections[item.kind];
        return (
          <button
            type="button"
            className="home-row"
            key={item.kind + item.id + item.start.getTime()}
            title={item.title}
            onClick={() =>
              app.nav.openModuleRecord({ moduleUri: collection.module, path: collection.path, recordId: item.id })
            }
          >
            <Icon size={17} className={item.kind} aria-label={item.kind === 'tasks' ? 'Task' : 'Event'} />
            <span>{item.title}</span>
            <small className={label === 'Overdue' ? 'late' : ''}>{label}</small>
          </button>
        );
      })}
      <footer>
        <button type="button" className="text-button" onClick={() => plan()}>
          <Sparkles size={15} /> Brief me
        </button>
        <button type="button" className="text-button" onClick={() => plan(true)}>
          <Sunrise size={15} /> Set up daily briefing
        </button>
      </footer>
    </section>
  );
}

export function ChatHome({ app, home }: { app: WorkspaceAppState; home: HomeState }) {
  const [customize, setCustomize] = useState(false);
  const { now, options, pending, recent, apps, entries } = home;
  const Period = now.getHours() < 12 ? Sunrise : now.getHours() < 18 ? Sun : Moon;
  if (home.failed)
    return <p className="home-closed">Personal details are hidden because home settings couldn’t load.</p>;
  if (!options) return null;
  return (
    <div className="chat-home">
      <div className="home-bar">
        {!options.minimal && (
          <span>
            <Period size={17} />
            {dateFormat.format(now)}
          </span>
        )}
        <button type="button" className="text-button" aria-haspopup="dialog" onClick={() => setCustomize(true)}>
          <Settings2 size={16} />
          Customize home
        </button>
      </div>
      {pending > 0 && (
        <button type="button" className="home-inbox" onClick={() => app.nav.openActivity()}>
          <Inbox size={18} />
          {pending === 1 ? '1 item needs your review' : `${pending} items need your review`}
          <ChevronRight size={16} />
        </button>
      )}
      {home.populated && (
        <div className="home-grid">
          {entries.length > 0 && <Agenda app={app} home={home} />}
          {(recent.length > 0 || apps.length > 0) && (
            <section className="home-card home-resume" aria-label="Continue where you left off">
              {recent.length > 0 && (
                <>
                  <header>
                    <h2>Recent chats</h2>
                  </header>
                  {recent.map(c => (
                    <button
                      type="button"
                      className="home-row"
                      aria-label={`Resume ${c.title}`}
                      title={c.title}
                      key={c.id}
                      onClick={() => void app.chat.selectConversation(c.id)}
                    >
                      <MessageCircle size={16} />
                      <span>{c.title}</span>
                      <small>{chatDayLabel(new Date(c.updatedAt), dayNumber(now))}</small>
                    </button>
                  ))}
                </>
              )}
              {apps.length > 0 && (
                <div className="home-apps">
                  <header>
                    <h2>Your apps</h2>
                    <button type="button" className="text-button" onClick={() => app.nav.navigate('apps')}>
                      <LayoutGrid size={14} />
                      All apps
                    </button>
                  </header>
                  <div>
                    {apps.map(item => (
                      <button
                        type="button"
                        key={item.appId}
                        title={item.name}
                        aria-label={`Open ${item.name}`}
                        onClick={() => app.nav.openApp(item.appId)}
                      >
                        <InitialTile label={item.name} hueKey={item.appId} />
                        <span>{item.name}</span>
                        <ArrowUpRight size={14} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {customize && <CustomizeHome home={home} initial={options} close={() => setCustomize(false)} />}
    </div>
  );
}
