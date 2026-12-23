import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Bell, Check, Clock, ExternalLink, LoaderCircle, Play, Plus, Trash2 } from 'lucide-react';
import type { RoutineBriefing, RoutineCadence, RoutineDefinition, RoutineKind } from '@briand/shared/routines';
import { safeWebSourceUrl } from '@briand/shared/web-sources';
import { backgroundApi } from '../background-client';
import { watchChanges } from '../change-stream';
import { browserData } from '../enbox-client';
import { fetchPushConfig, getPushPermissionState, isWebPushSupported, subscribeToWebPush } from '../push-client';
import { MarkdownContent } from '../shared/markdown';
import { errorText } from '../shared/ui';
import './activity.css';

const CADENCE_LABELS: Record<RoutineCadence, string> = {
  hourly: 'Every hour',
  every_6h: 'Every 6 hours',
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
};

function formatCadence(routine: RoutineDefinition): string {
  const base = CADENCE_LABELS[routine.cadence] ?? routine.cadence;
  if (routine.hourLocal === undefined || routine.cadence === 'hourly' || routine.cadence === 'every_6h') {
    return base;
  }
  const hour = String(routine.hourLocal).padStart(2, '0');
  const tz = routine.timeZone ? ` ${routine.timeZone}` : '';
  return `${base} at ${hour}:00${tz}`;
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function RoutinesPanel({
  ownerDid,
  connected,
  onUnreadChange,
}: {
  ownerDid?: string;
  connected: boolean;
  onUnreadChange?: (count: number) => void;
}) {
  const [routines, setRoutines] = useState<RoutineDefinition[]>([]);
  const [briefings, setBriefings] = useState<RoutineBriefing[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [creating, setCreating] = useState(false);

  // Create form state
  const [name, setName] = useState('');
  const [kind, setKind] = useState<RoutineKind>('briefing');
  const [prompt, setPrompt] = useState('');
  const [cadence, setCadence] = useState<RoutineCadence>('weekdays');
  const [hourLocal, setHourLocal] = useState(8);
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const [stageReviews, setStageReviews] = useState(false);
  const [notifyPush, setNotifyPush] = useState(true);

  // Lightweight push prompt state
  const [pushVapidKey, setPushVapidKey] = useState('');
  const [pushCount, setPushCount] = useState(0);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState('');

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const loadGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current++;
    };
  }, []);

  const load = useCallback(async () => {
    if (!connected || !ownerDid) return;
    const expected = ownerDid;
    const gen = ++loadGenRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      loadGenRef.current === gen &&
      ownerRef.current === expected &&
      browserData.getSnapshot().did === expected;
    try {
      const res = await backgroundApi<{
        routines: RoutineDefinition[];
        briefings: RoutineBriefing[];
        unreadCount: number;
      }>('/routines');
      if (!isCurrent()) return;
      setRoutines(res.routines);
      setBriefings(res.briefings);
      onUnreadChange?.(res.unreadCount);
      setError('');
    } catch (err) {
      if (isCurrent()) setError(errorText(err));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [connected, ownerDid, onUnreadChange]);

  useEffect(() => {
    loadGenRef.current++;
    setRoutines([]);
    setBriefings([]);
    setError('');
    setPushVapidKey('');
    setPushCount(0);
    setPushNotice('');
    setBusy('');
    setPushBusy(false);
    if (!connected || !ownerDid) {
      setLoading(false);
      return;
    }
    setLoading(true);
    const expected = ownerDid;
    let active = true;
    void load();
    void fetchPushConfig()
      .then(cfg => {
        if (
          !active ||
          !mountedRef.current ||
          ownerRef.current !== expected ||
          browserData.getSnapshot().did !== expected
        ) {
          return;
        }
        setPushVapidKey(cfg.vapidPublicKey);
        setPushCount(cfg.subscriptions.length);
      })
      .catch(() => {});
    const unwatch = watchChanges(expected, 'routines', () => {
      if (active && ownerRef.current === expected && browserData.getSnapshot().did === expected) {
        void load();
      }
    });
    return () => {
      active = false;
      unwatch();
    };
  }, [connected, ownerDid, load]);

  const showPushBanner =
    isWebPushSupported() && getPushPermissionState() !== 'denied' && Boolean(pushVapidKey) && pushCount === 0;

  async function enablePush() {
    const expected = ownerDid;
    if (!pushVapidKey || !expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setPushBusy(true);
    setError('');
    setPushNotice('');
    try {
      await subscribeToWebPush(pushVapidKey);
      if (!isSameOwner()) return;
      setPushCount(1);
      setPushNotice('Notifications enabled for this device.');
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setPushBusy(false);
    }
  }

  async function createRoutine(event: FormEvent) {
    event.preventDefault();
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setBusy('create');
    setError('');
    try {
      await backgroundApi('/routines', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          kind,
          prompt: prompt.trim(),
          cadence,
          ...(cadence === 'daily' || cadence === 'weekdays' || cadence === 'weekly'
            ? { hourLocal, timeZone: browserTimeZone() }
            : {}),
          allowWebSearch,
          stageReviews,
          notifyPush,
          enabled: true,
        }),
      });
      if (!isSameOwner()) return;
      setName('');
      setPrompt('');
      setCreating(false);
      await load();
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setBusy('');
    }
  }

  async function act(key: string, work: () => Promise<unknown>) {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setBusy(key);
    setError('');
    try {
      await work();
      if (!isSameOwner()) return;
      await load();
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setBusy('');
    }
  }

  return (
    <div className="routines-workspace">
      {error && (
        <p className="background-error" role="alert">
          {error}
        </p>
      )}
      {pushNotice && (
        <p className="background-notice" role="status">
          {pushNotice}
        </p>
      )}

      {showPushBanner && (
        <div className="routines-push-banner">
          <div className="routines-push-copy">
            <Bell size={16} />
            <span>
              Get browser notifications when a routine posts a briefing, a watch triggers, or a request needs you.
            </span>
          </div>
          <button
            type="button"
            className="button secondary small"
            disabled={pushBusy}
            onClick={() => void enablePush()}
          >
            {pushBusy ? <LoaderCircle size={13} className="spin" /> : null}
            Enable notifications
          </button>
        </div>
      )}

      <section className="review-section">
        <h2>Briefings &amp; alerts</h2>
        {loading && !briefings.length ? (
          <p className="background-muted">Loading briefings…</p>
        ) : briefings.length === 0 ? (
          <p className="background-muted">
            No briefings yet. Create a routine below or ask Briand in chat (for example: &ldquo;Every weekday at 8am,
            review my Events and Tasks&rdquo;).
          </p>
        ) : (
          <div className="background-job-list">
            {briefings.map(brief => (
              <article className={`routine-briefing-card${brief.readAt ? '' : ' is-unread'}`} key={brief.id}>
                <header className="routine-briefing-header">
                  <div>
                    <span className={`background-status${brief.kind === 'watch' ? ' is-watch' : ''}`}>
                      {brief.kind === 'watch' ? 'Watch alert' : 'Briefing'}
                    </span>
                    {!brief.readAt && <span className="routine-unread-dot" aria-label="Unread" />}
                    <h3>{brief.headline}</h3>
                    <small>
                      {brief.routineName} · {new Date(brief.createdAt).toLocaleString()}
                    </small>
                  </div>
                  <div className="job-actions">
                    {!brief.readAt && (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={!!busy}
                        onClick={() =>
                          void act(`read:${brief.id}`, () =>
                            backgroundApi(`/briefings/${encodeURIComponent(brief.id)}/read`, { method: 'POST' }),
                          )
                        }
                      >
                        <Check size={13} /> Mark read
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Dismiss ${brief.headline}`}
                      disabled={!!busy}
                      onClick={() =>
                        void act(`del-b:${brief.id}`, () =>
                          backgroundApi(`/briefings/${encodeURIComponent(brief.id)}`, { method: 'DELETE' }),
                        )
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </header>
                <div className="routine-briefing-body">
                  <MarkdownContent>{brief.markdown}</MarkdownContent>
                </div>
                {(() => {
                  const safeSources = (brief.sources ?? [])
                    .slice(0, 6)
                    .map(src => ({ ...src, safeUrl: safeWebSourceUrl(src.url) }))
                    .filter((src): src is typeof src & { safeUrl: string } => Boolean(src.safeUrl));
                  if (!safeSources.length) return null;
                  return (
                    <ul className="routine-sources">
                      {safeSources.map(src => (
                        <li key={src.safeUrl}>
                          <a href={src.safeUrl} target="_blank" rel="noopener noreferrer">
                            {src.title} <ExternalLink size={11} />
                          </a>
                        </li>
                      ))}
                    </ul>
                  );
                })()}
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="activity-grouping">
        <div className="routines-section-head">
          <h2>Routines</h2>
          <button type="button" className="button secondary small" onClick={() => setCreating(prev => !prev)}>
            <Plus size={14} /> {creating ? 'Close' : 'New routine'}
          </button>
        </div>

        {creating && (
          <form className="routine-form" onSubmit={event => void createRoutine(event)}>
            <div className="routine-form-grid">
              <label>
                Name
                <input
                  type="text"
                  required
                  maxLength={80}
                  placeholder="Morning briefing"
                  value={name}
                  onChange={e => setName(e.target.value)}
                />
              </label>
              <label>
                Type
                <select value={kind} onChange={e => setKind(e.target.value as RoutineKind)}>
                  <option value="briefing">Scheduled briefing</option>
                  <option value="watch">Condition watch</option>
                </select>
              </label>
              <label>
                Cadence
                <select value={cadence} onChange={e => setCadence(e.target.value as RoutineCadence)}>
                  <option value="hourly">Every hour</option>
                  <option value="every_6h">Every 6 hours</option>
                  <option value="daily">Daily</option>
                  <option value="weekdays">Weekdays</option>
                  <option value="weekly">Weekly</option>
                </select>
              </label>
              {(cadence === 'daily' || cadence === 'weekdays' || cadence === 'weekly') && (
                <label>
                  Hour ({browserTimeZone()})
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={hourLocal}
                    onChange={e => setHourLocal(Math.max(0, Math.min(23, Number(e.target.value) || 0)))}
                  />
                </label>
              )}
            </div>
            <label>
              Instructions
              <textarea
                required
                rows={3}
                maxLength={2000}
                placeholder="Check my upcoming events and due tasks and write a concise 5-bullet plan."
                value={prompt}
                onChange={e => setPrompt(e.target.value)}
              />
            </label>
            <div className="routine-form-checks">
              <label className="background-check">
                <input type="checkbox" checked={allowWebSearch} onChange={e => setAllowWebSearch(e.target.checked)} />
                <span>Allow read-only web checks</span>
              </label>
              <label className="background-check">
                <input type="checkbox" checked={stageReviews} onChange={e => setStageReviews(e.target.checked)} />
                <span>Allow staging Inbox review cards (never auto-writes)</span>
              </label>
              <label className="background-check">
                <input type="checkbox" checked={notifyPush} onChange={e => setNotifyPush(e.target.checked)} />
                <span>Send push notification</span>
              </label>
            </div>
            <div className="routine-form-actions">
              <button type="submit" className="button primary" disabled={busy === 'create'}>
                {busy === 'create' ? <LoaderCircle size={14} className="spin" /> : null}
                Save routine
              </button>
              <button type="button" className="button secondary" onClick={() => setCreating(false)}>
                Cancel
              </button>
            </div>
          </form>
        )}

        {routines.length === 0 && !loading ? (
          <p className="background-muted">
            No routines configured yet. Routines only read your authorized data, optionally check the web, and never
            auto-save records without your approval.
          </p>
        ) : (
          <div className="background-job-list">
            {routines.map(rt => (
              <article className="background-job" key={rt.id}>
                <div className="job-state-icon">
                  <Clock size={18} />
                </div>
                <div className="job-description">
                  <h3>
                    {rt.name} <span className="background-status">{rt.kind === 'watch' ? 'Watch' : 'Briefing'}</span>
                  </h3>
                  <p>
                    <span>{rt.enabled ? 'Active' : 'Paused'}</span> · {formatCadence(rt)}
                    {rt.nextRunAt && rt.enabled ? ` · Next: ${new Date(rt.nextRunAt).toLocaleString()}` : ''}
                  </p>
                  <p className="background-muted">{rt.prompt}</p>
                  {rt.lastSummary && (
                    <small>
                      Last run{rt.lastRunAt ? ` (${new Date(rt.lastRunAt).toLocaleString()})` : ''}: {rt.lastSummary}
                    </small>
                  )}
                </div>
                <div className="job-actions">
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={!!busy}
                    onClick={() =>
                      void act(`run:${rt.id}`, () =>
                        backgroundApi(`/routines/${encodeURIComponent(rt.id)}/run`, {
                          method: 'POST',
                          body: JSON.stringify({}),
                        }),
                      )
                    }
                  >
                    {busy === `run:${rt.id}` ? <LoaderCircle size={13} className="spin" /> : <Play size={13} />} Run now
                  </button>
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={!!busy}
                    onClick={() =>
                      void act(`toggle:${rt.id}`, () =>
                        backgroundApi(`/routines/${encodeURIComponent(rt.id)}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ enabled: !rt.enabled }),
                        }),
                      )
                    }
                  >
                    {rt.enabled ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete ${rt.name}`}
                    disabled={!!busy}
                    onClick={() =>
                      void act(`del:${rt.id}`, () =>
                        backgroundApi(`/routines/${encodeURIComponent(rt.id)}`, { method: 'DELETE' }),
                      )
                    }
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
