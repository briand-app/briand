import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bell, Check, Clock, ExternalLink, LoaderCircle, Play, Plus, Share2, Trash2, X } from 'lucide-react';
import type { RoutineBriefing, RoutineCadence, RoutineDefinition, RoutineKind } from '@briand/shared/routines';
import { safeWebSourceUrl } from '@briand/shared/web-sources';
import {
  backgroundApi,
  isConfidentialWorkspaceStopped,
  subscribeWorkspaceReady,
  WORKSPACE_STOPPED_MESSAGE,
} from '../background-client';
import { watchChanges } from '../change-stream';
import { BackgroundAccessInlineNotice, useKeyLockerLiveStatus } from '../confidential/KeyLockerSettingsSection';
import { browserData } from '../enbox';
import { copyTextToClipboard } from '../format';
import {
  getPushPermissionState,
  isWebPushSupported,
  loadPushConfigWithFocusRetry,
  subscribeToWebPush,
} from '../push-client';
import { canNativeShare, nativeShare } from '../pwa';
import { browserTimeZone } from '../shared/browser-utils';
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

// These are clock hours in the selected zone. Format without converting to this device’s zone.
const hourFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
const hourLabels = Array.from({ length: 24 }, (_, hour) => hourFormat.format(hour * 3_600_000));

function formatCadence(routine: RoutineDefinition): string {
  const base = CADENCE_LABELS[routine.cadence] ?? routine.cadence;
  if (routine.hourLocal === undefined || routine.cadence === 'hourly' || routine.cadence === 'every_6h') {
    return base;
  }
  const hour = hourLabels[routine.hourLocal];
  const tz = routine.timeZone ? ` ${routine.timeZone}` : '';
  return `${base} at ${hour}${tz}`;
}

const localTimeZone = () => browserTimeZone() ?? 'UTC';

export function RoutinesPanel({
  ownerDid,
  connected,
  keyLockerReady,
  onUnreadChange,
}: {
  ownerDid?: string;
  connected: boolean;
  keyLockerReady?: boolean;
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
  const { sessionReady: confidentialSessionReady } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);

  const isCurrentOwner = () => Boolean(ownerDid && browserData.getSnapshot().did === ownerDid);

  const load = useCallback(async () => {
    if (!connected || !ownerDid) return;
    if (isConfidentialWorkspaceStopped(ownerDid)) {
      if (browserData.getSnapshot().did === ownerDid) {
        setError(WORKSPACE_STOPPED_MESSAGE);
        setLoading(false);
      }
      return;
    }
    try {
      const res = await backgroundApi<{
        routines: RoutineDefinition[];
        briefings: RoutineBriefing[];
        unreadCount: number;
      }>('/routines');
      if (browserData.getSnapshot().did !== ownerDid) return;
      setRoutines(res.routines);
      setBriefings(res.briefings);
      onUnreadChange?.(res.unreadCount);
      setError('');
    } catch (err) {
      if (browserData.getSnapshot().did === ownerDid) setError(errorText(err));
    } finally {
      if (browserData.getSnapshot().did === ownerDid) setLoading(false);
    }
  }, [connected, ownerDid, onUnreadChange]);

  useEffect(() => {
    if (!connected || !ownerDid) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void load();
    const unwatch = watchChanges(ownerDid, 'routines', () => {
      if (active) void load();
    });
    const unwatchBg = subscribeWorkspaceReady(ownerDid, () => {
      if (active) void load();
    });
    return () => {
      active = false;
      unwatch();
      unwatchBg();
    };
  }, [connected, ownerDid, load]);

  useEffect(() => {
    if (!connected || !ownerDid || !confidentialSessionReady) return;
    return loadPushConfigWithFocusRetry({
      isCurrentOwner: () => browserData.getSnapshot().did === ownerDid,
      onLoaded: cfg => {
        setPushVapidKey(cfg.vapidPublicKey);
        setPushCount(cfg.subscriptions.length);
      },
    });
  }, [connected, ownerDid, confidentialSessionReady]);

  const showPushBanner =
    isWebPushSupported() && getPushPermissionState() !== 'denied' && Boolean(pushVapidKey) && pushCount === 0;

  async function enablePush() {
    if (!pushVapidKey || !isCurrentOwner()) return;
    setPushBusy(true);
    setError('');
    setPushNotice('');
    try {
      await subscribeToWebPush(pushVapidKey);
      if (!isCurrentOwner()) return;
      setPushCount(1);
      setPushNotice('Notifications enabled for this device.');
    } catch (err) {
      if (isCurrentOwner()) setError(errorText(err));
    } finally {
      setPushBusy(false);
    }
  }

  async function act(key: string, work: () => Promise<unknown>) {
    if (!isCurrentOwner()) return;
    setBusy(key);
    setError('');
    try {
      await work();
      if (isCurrentOwner()) await load();
    } catch (err) {
      if (isCurrentOwner()) setError(errorText(err));
    } finally {
      setBusy('');
    }
  }

  function createRoutine(event: FormEvent) {
    event.preventDefault();
    return act('create', async () => {
      await backgroundApi('/routines', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          kind,
          prompt: prompt.trim(),
          cadence,
          ...(cadence === 'daily' || cadence === 'weekdays' || cadence === 'weekly'
            ? { hourLocal, timeZone: localTimeZone() }
            : {}),
          allowWebSearch,
          stageReviews,
          notifyPush,
          enabled: true,
        }),
      });
      if (!isCurrentOwner()) return;
      setName('');
      setPrompt('');
      setCreating(false);
    });
  }

  return (
    <div className="routines-workspace">
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {pushNotice && (
        <p className="inline-notice" role="status">
          {pushNotice}
        </p>
      )}
      <BackgroundAccessInlineNotice
        ownerDid={ownerDid}
        keyLockerReady={keyLockerReady}
        featureLabel="scheduled routines"
        pausedTestId="routines-key-locker-paused"
        pausedCopy="Background access is paused in Settings. Scheduled routines only run while a Private Briand tab is open."
      />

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
          <p className="muted">Loading briefings…</p>
        ) : briefings.length === 0 ? (
          <p className="muted">
            To get started, create a routine or ask Briand in chat, “Every weekday at 8 am, show me my events and
            tasks.”
          </p>
        ) : (
          <div className="background-job-list">
            {briefings.map(brief => {
              const sources = (brief.sources ?? []).slice(0, 6).flatMap(src => {
                const url = safeWebSourceUrl(src.url);
                return url ? [{ title: src.title, url }] : [];
              });
              return (
                <article className={`routine-briefing-card${brief.readAt ? '' : ' is-unread'}`} key={brief.id}>
                  <header className="routine-briefing-header">
                    <div>
                      <span className={`pill${brief.kind === 'watch' ? ' is-watch' : ''}`}>
                        {brief.kind === 'watch' ? 'Watch alert' : 'Briefing'}
                      </span>
                      {!brief.readAt && <span className="routine-unread-dot" aria-label="Unread" />}
                      <h3>{brief.headline}</h3>
                      <small>
                        {brief.routineName} · {new Date(brief.createdAt).toLocaleString()}
                      </small>
                    </div>
                    <div className="job-actions">
                      {canNativeShare({ title: brief.headline, text: brief.markdown }) && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Share ${brief.headline}`}
                          title="Share briefing"
                          onClick={() =>
                            void nativeShare({ title: brief.headline, text: brief.markdown }).then(result => {
                              if (result === 'unsupported') void copyTextToClipboard(brief.markdown);
                            })
                          }
                        >
                          <Share2 size={14} aria-hidden="true" />
                        </button>
                      )}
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
                  {sources.length > 0 && (
                    <ul className="routine-sources">
                      {sources.map(src => (
                        <li key={src.url}>
                          <a href={src.url} target="_blank" rel="noopener noreferrer">
                            {src.title} <ExternalLink size={11} />
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="activity-grouping">
        <div className="routines-section-head">
          <h2>Routines</h2>
          <button type="button" className="button secondary small" onClick={() => setCreating(prev => !prev)}>
            {creating ? <X size={14} /> : <Plus size={14} />} {creating ? 'Close' : 'New routine'}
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
                  <option value="watch">Alert me when something changes</option>
                </select>
              </label>
              <label>
                How often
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
                  Time ({localTimeZone().replaceAll('_', ' ')})
                  <select value={hourLocal} onChange={e => setHourLocal(Number(e.target.value))}>
                    {hourLabels.map((label, hour) => (
                      <option key={hour} value={hour}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            <label>
              Instructions
              <textarea
                required
                rows={3}
                maxLength={2000}
                placeholder={
                  kind === 'watch'
                    ? 'Let me know when a task is overdue.'
                    : 'Check my events and tasks and write a short plan for the day.'
                }
                value={prompt}
                onChange={e => setPrompt(e.target.value)}
              />
            </label>
            <div className="routine-form-checks">
              <label className="background-check">
                <input type="checkbox" checked={allowWebSearch} onChange={e => setAllowWebSearch(e.target.checked)} />
                <span>Let Briand search the web</span>
              </label>
              <label className="background-check">
                <input type="checkbox" checked={stageReviews} onChange={e => setStageReviews(e.target.checked)} />
                <span>Suggest changes in my Inbox for me to approve</span>
              </label>
              <label className="background-check">
                <input type="checkbox" checked={notifyPush} onChange={e => setNotifyPush(e.target.checked)} />
                <span>Notify me on my device</span>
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
          <p className="muted">
            Routines check the information you allow on a schedule. You review any changes before they’re saved.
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
                    {rt.name} <span className="pill">{rt.kind === 'watch' ? 'Watch' : 'Briefing'}</span>
                    {rt.lastStatus === 'paused_limit' && (
                      <span className="pill warn" data-testid={`routine-status-${rt.id}`}>
                        Paused — weekly limit
                        {rt.nextRunAt ? ` · Resumes ${new Date(rt.nextRunAt).toLocaleString()}` : ''}
                      </span>
                    )}
                    {rt.lastStatus === 'paused_expired' && (
                      <span className="pill warn" data-testid={`routine-status-${rt.id}`}>
                        Paused — plan ended
                      </span>
                    )}
                  </h3>
                  <p>
                    <span>
                      {!rt.enabled
                        ? 'Paused'
                        : rt.lastStatus === 'paused_limit'
                          ? 'Paused until reset'
                          : rt.lastStatus === 'paused_expired'
                            ? 'Paused (plan ended)'
                            : 'Active'}
                    </span>{' '}
                    · {formatCadence(rt)}
                    {rt.nextRunAt && rt.enabled && rt.lastStatus !== 'paused_expired'
                      ? ` · Next: ${new Date(rt.nextRunAt).toLocaleString()}`
                      : ''}
                  </p>
                  <p className="muted">{rt.prompt}</p>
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
