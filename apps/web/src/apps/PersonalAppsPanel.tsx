import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  ExternalLink,
  LoaderCircle,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import type { PersonalApp, PersonalAppSuggestion, PersonalAppVersion } from '@briand/shared/personal-apps';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import { browserProtocols, browserData } from '../enbox-client';
import { apiCredentials, apiUrl, authHeaders } from '../api';
import { backgroundApi, browserBackground } from '../background-client';
import { ensureGatewaySession, retrySignInNow } from '../inference-auth';
import { BriandMark } from '../shared/BriandMark';
import { appLibraryStatus, describeVerification } from '../job-progress';
import AppPreview from './AppPreview';
import { AppBuildCard } from './ContextApp';
import AppCreator, { draftFromApp, type AppDraft } from './AppCreator';
import AppDialog from '../shared/AppDialog';
import ShareAppDialog, { buildShareAppUrls } from './ShareAppDialog';
import { mergeJobs, watchChanges } from '../change-stream';
import { withApprovalReason } from '../wallet-approval';
import { InitialTile, errorCodeOf, errorText, isEntitlementErrorCode } from '../shared/ui';
import './apps.css';

function publishedHostname(url?: string): string | undefined {
  if (!url || !url.startsWith('https://')) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export default function PersonalAppsPanel({
  connected,
  ownerDid,
  onConnect,
  onActivity,
  onOpenSettings,
}: {
  connected: boolean;
  ownerDid?: string;
  onConnect(): void;
  onActivity(): void;
  onOpenSettings?(): void;
}) {
  const [apps, setApps] = useState<PersonalApp[]>([]);
  const [suggestions, setSuggestions] = useState<PersonalAppSuggestion[]>([]);
  const [modules, setModules] = useState<Array<{ protocol: string; label: string }>>([]);
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState<string | undefined>();
  const [previewError, setPreviewError] = useState('');
  const [loading, setLoading] = useState(true);
  const [accessRequired, setAccessRequired] = useState(false);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState<AppDraft>();
  const [selected, setSelected] = useState<PersonalApp>();
  const [sharingApp, setSharingApp] = useState<PersonalApp>();
  const [confirmDelete, setConfirmDelete] = useState<PersonalApp>();
  const [deleteError, setDeleteError] = useState('');
  const linkedApp = useRef(new URLSearchParams(location.search).get('app'));
  const linkedVersion = useRef(new URLSearchParams(location.search).get('version'));
  const [focusId, setFocusId] = useState<string | undefined>(() => {
    const params = new URLSearchParams(location.search);
    return params.get('view') === 'apps' ? (params.get('job') ?? undefined) : undefined;
  });
  const [initialJob, setInitialJob] = useState<BackgroundJob>();
  const focusJob = (id: string, job?: BackgroundJob) => {
    setInitialJob(job);
    setFocusId(id);
    const url = new URL(location.href);
    url.searchParams.set('view', 'apps');
    url.searchParams.set('job', id);
    url.searchParams.delete('app');
    url.searchParams.delete('version');
    history.replaceState(null, '', url);
  };
  const closePreview = () => {
    setSelected(undefined);
    setVersions([]);
    setPreviewVersion(undefined);
    setPreviewError('');
    setRefreshSchedule(null);
    setRefreshInterval('off');
    linkedVersion.current = null;
    const url = new URL(location.href);
    url.searchParams.delete('app');
    url.searchParams.delete('version');
    history.replaceState(null, '', url);
  };
  const [versions, setVersions] = useState<Array<Omit<PersonalAppVersion, 'sourceArchive' | 'source'>>>([]);
  const [previewVersion, setPreviewVersion] = useState<string>();
  const [refreshSchedule, setRefreshSchedule] = useState<BackgroundSchedule | null>(null);
  const [refreshInterval, setRefreshInterval] = useState('off');
  const refreshInFlightRef = useRef<Promise<PersonalApp[] | undefined> | undefined>(undefined);
  const refreshDirtyRef = useRef(false);
  const refresh = useCallback(async (): Promise<PersonalApp[] | undefined> => {
    if (!connected || !ownerDid) return undefined;
    if (refreshInFlightRef.current) {
      refreshDirtyRef.current = true;
      return refreshInFlightRef.current;
    }
    let promise!: Promise<PersonalApp[] | undefined>;
    promise = (async () => {
      let latestApps: PersonalApp[] | undefined;
      try {
        let first = true;
        while (first || refreshDirtyRef.current) {
          first = false;
          refreshDirtyRef.current = false;
          // Clear previous iteration's result so a failing trailing refresh never returns stale apps to openShare.
          latestApps = undefined;
          const [data, work] = await Promise.all([
            backgroundApi<{ apps: PersonalApp[]; suggestions: PersonalAppSuggestion[]; accessRequired?: boolean }>(
              '/apps',
            ),
            browserBackground.jobs(),
          ]);
          if (browserData.getSnapshot().did !== ownerDid) return undefined;
          const dismissed = (await browserData.readLocalState<string[]>(ownerDid, 'dismissed-app-suggestions')) ?? [];
          if (browserData.getSnapshot().did !== ownerDid) return undefined;
          latestApps = data.apps;
          setApps(data.apps);
          setSuggestions(data.suggestions.filter(suggestion => !dismissed.includes(suggestion.suggestionId)));
          setAccessRequired(data.accessRequired === true);
          setSelected(current => {
            if (!current) return undefined;
            const fresh = data.apps.find(item => item.appId === current.appId);
            if (!fresh) {
              setVersions([]);
              setPreviewVersion(undefined);
              setPreviewError('');
              setRefreshSchedule(null);
              setRefreshInterval('off');
              return undefined;
            }
            return fresh;
          });
          setSharingApp(current => {
            if (!current) return undefined;
            const fresh = data.apps.find(item => item.appId === current.appId);
            // Close if deleted, unpublished, or published version changed under the open dialog.
            return fresh &&
              fresh.publishedVersion &&
              fresh.publishedUrl &&
              fresh.publishedVersion === current.publishedVersion
              ? fresh
              : undefined;
          });
          setJobs(previous =>
            mergeJobs(
              previous.filter(job => work.some(item => item.id === job.id)),
              work,
            ),
          );
          setError('');
          setErrorCode(undefined);
          if (linkedApp.current && !data.accessRequired) {
            const requested = data.apps.find(app => app.appId === linkedApp.current);
            if (requested) setSelected(requested);
            else setError('This app is unavailable to the connected wallet.');
            linkedApp.current = null;
          }
        }
        return latestApps;
      } catch (error) {
        setError(errorText(error));
        setErrorCode(errorCodeOf(error));
        return undefined;
      } finally {
        setLoading(false);
        if (refreshInFlightRef.current === promise) refreshInFlightRef.current = undefined;
      }
    })();
    refreshInFlightRef.current = promise;
    return promise;
  }, [connected, ownerDid]);
  const openShare = async (app: PersonalApp) => {
    const freshApps = await refresh();
    const fresh = freshApps?.find(item => item.appId === app.appId);
    if (fresh && fresh.publishedVersion && fresh.publishedUrl && buildShareAppUrls(fresh.publishedUrl)) {
      setSharingApp(fresh);
    } else {
      setSharingApp(undefined);
    }
  };
  useEffect(() => {
    if (!connected || !ownerDid) return;
    let active = true;
    void browserProtocols
      .appModules()
      .then(directory => {
        if (active) setModules(directory);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connected, ownerDid]);
  // Stay current with both app library writes and live background build/publish job updates.
  useEffect(() => {
    void refresh();
    if (!connected || !ownerDid) return;
    const stopApps = watchChanges(ownerDid, 'apps', () => void refresh());
    const stopJobs = watchChanges(ownerDid, 'jobs', detail => {
      const pushed = detail?.jobs;
      if (!pushed) {
        void refresh();
        return;
      }
      setJobs(previous => mergeJobs(previous, pushed));
    });
    return () => {
      stopApps();
      stopJobs();
    };
  }, [refresh, connected, ownerDid]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void backgroundApi<{ versions: Array<Omit<PersonalAppVersion, 'sourceArchive' | 'source'>> }>(
      `/apps/${selected.appId}/versions`,
    )
      .then(result => {
        if (active) {
          setVersions(result.versions);
          const version = linkedVersion.current || selected.currentVersion || result.versions[0]?.versionId;
          if (version && result.versions.some(item => item.versionId === version)) setPreviewVersion(version);
          else setPreviewError('The requested version is unavailable.');
          linkedVersion.current = null;
        }
      })
      .catch(error => {
        if (active) setPreviewError(errorText(error));
      });
    if (selected.manifest.dataSources.length) {
      void backgroundApi<{ schedule: BackgroundSchedule | null }>(`/apps/${selected.appId}/refresh-schedule`)
        .then(({ schedule }) => {
          if (!active) return;
          setRefreshSchedule(schedule);
          setRefreshInterval(schedule?.enabled ? String(Math.round(schedule.intervalMs / 60000)) : 'off');
        })
        .catch(error => {
          if (active) setPreviewError(errorText(error));
        });
    } else {
      setRefreshSchedule(null);
      setRefreshInterval('off');
    }
    return () => {
      active = false;
    };
  }, [selected?.appId, selected?.currentVersion]);
  const action = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    if (selected) setPreviewError('');
    else {
      setError('');
      setErrorCode(undefined);
    }
    try {
      await work();
      await refresh();
    } catch (error) {
      if (selected) setPreviewError(errorText(error));
      else {
        setError(errorText(error));
        setErrorCode(errorCodeOf(error));
      }
    } finally {
      setBusy('');
    }
  };
  const dismiss = (id: string) =>
    action(id, async () => {
      if (!ownerDid) return;
      if (accessRequired) {
        const previous = (await browserData.readLocalState<string[]>(ownerDid, 'dismissed-app-suggestions')) ?? [];
        await browserData.writeLocalState(
          ownerDid,
          'dismissed-app-suggestions',
          [...new Set([...previous, id])].slice(-100),
        );
        return;
      }
      await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
      await backgroundApi(`/suggestions/${encodeURIComponent(id)}/dismiss`, {
        method: 'POST',
        body: JSON.stringify({ requestId: crypto.randomUUID() }),
      });
    });
  const created = (job: BackgroundJob) => {
    setForm(undefined);
    focusJob(job.id, job);
    void refresh();
  };
  const [confirmUnverifiedVersion, setConfirmUnverifiedVersion] = useState<string | undefined>(undefined);
  useEffect(() => {
    setConfirmUnverifiedVersion(undefined);
  }, [selected?.appId, previewVersion]);

  const publish = (app: PersonalApp, versionId: string, acknowledgeUnverifiedVersionId?: string) =>
    action('publish', async () => {
      await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
      if (browserData.getSnapshot().did !== ownerDid) throw new Error('The connected wallet changed.');
      const job = await browserBackground.submit('apps.publish', {
        appId: app.appId,
        versionId,
        expectedPublishedVersion: app.publishedVersion ?? null,
        ...(acknowledgeUnverifiedVersionId ? { acknowledgeUnverifiedVersionId } : {}),
      });
      setConfirmUnverifiedVersion(undefined);
      closePreview();
      focusJob(job.id, job);
    });
  const download = (app: PersonalApp, versionId: string) =>
    action('export', async () => {
      if (ownerDid) {
        const enbox = await browserData.localAccess(ownerDid);
        await ensureGatewaySession(enbox, { requireManagement: true });
      }
      const response = await fetch(apiUrl(`/background/apps/${app.appId}/versions/${versionId}/source.zip`), {
        credentials: apiCredentials(),
        headers: authHeaders(),
      });
      if (!response.ok) throw new Error('Source export is unavailable. Reconnect and retry.');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `${app.appId}-${versionId}.zip`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  const availableIdeas = suggestions.filter(item => item.status === 'available');
  const labels = new Map(modules.map(module => [module.protocol, module.label]));
  const revise = (app: PersonalApp) => {
    setForm(draftFromApp(app));
    closePreview();
  };
  const rebuildWithNewFields = (app: PersonalApp) =>
    action(`rebuild:${app.appId}`, async () => {
      await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
      if (browserData.getSnapshot().did !== ownerDid) throw new Error('The connected wallet changed.');
      const additiveUpdates = (app.schemaUpdates ?? []).filter(u => u.compatibility === 'additive');
      const updatedNames = additiveUpdates.map(u => u.label).join(', ');
      // Preserve explicit writeModules ceiling (including [] for read-only apps).
      const writeModules = app.manifest.bindings
        .filter(b => b.permissions.includes('write') || b.permissions.includes('delete'))
        .map(b => b.module);
      const job = await browserBackground.submit('apps.build', {
        appId: app.appId,
        modules: app.manifest.bindings.map(b => b.module),
        writeModules,
        request: `Rebuild to support the updated collection schema and newly added fields in ${updatedNames || 'bound collections'} while keeping the existing design and workflow.`,
      });
      closePreview();
      focusJob(job.id, job);
    });
  const scheduleRefresh = (appId: string, value: string) =>
    action('schedule', async () => {
      const enabled = value !== 'off';
      const result = await backgroundApi<{ schedule: BackgroundSchedule }>(`/apps/${appId}/refresh-schedule`, {
        method: 'POST',
        body: JSON.stringify({ intervalMinutes: enabled ? Number(value) : 1440, enabled }),
      });
      setRefreshSchedule(result.schedule);
      setRefreshInterval(value);
    });
  const deleteApp = async (app: PersonalApp) => {
    setBusy(`delete:${app.appId}`);
    setDeleteError('');
    try {
      await withApprovalReason(
        { purpose: `Delete “${app.name}” from your Briand library without deleting your saved Enbox data.` },
        () => browserBackground.ensureReady([APPS_PROTOCOL_URI], 'delete'),
      );
      if (browserData.getSnapshot().did !== ownerDid) throw new Error('The connected wallet changed.');
      await backgroundApi(`/apps/${encodeURIComponent(app.appId)}`, { method: 'DELETE' });
      setConfirmDelete(undefined);
      if (selected?.appId === app.appId) closePreview();
      if (sharingApp?.appId === app.appId) setSharingApp(undefined);
      await refresh();
    } catch (error) {
      setDeleteError(errorText(error));
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="background-page apps-page" aria-label="Personal apps">
      <header className="background-heading">
        <div>
          <h1>Your apps</h1>
          <p>Personal tools built from your own data — only accessing what your wallet allows.</p>
        </div>
        {connected && (
          <button className="button primary" onClick={() => setForm({ modules: [] })}>
            <Plus size={16} /> Create app
          </button>
        )}
      </header>
      {!connected ? (
        <div className="background-empty">
          <BriandMark className="lively" size={84} />
          <p>Connect your wallet to open or create apps.</p>
          <button className="button primary" onClick={onConnect}>
            Connect wallet
          </button>
        </div>
      ) : (
        <>
          {error && (
            <div className="background-error" role="alert">
              <p>{error}</p>
              <div className="app-card-actions">
                {isEntitlementErrorCode(errorCode) && onOpenSettings && (
                  <button type="button" className="button primary" onClick={onOpenSettings}>
                    Open Plan &amp; Credits
                  </button>
                )}
                <button
                  className="button secondary"
                  disabled={!!busy}
                  onClick={() => {
                    retrySignInNow();
                    void action('authorize', () => browserBackground.ensureReady());
                  }}
                >
                  Retry connection
                </button>
              </div>
            </div>
          )}
          {ownerDid && focusId && (
            <AppBuildCard
              key={focusId}
              owner={ownerDid}
              jobId={focusId}
              jobs={jobs}
              reload={() => void refresh()}
              initialJob={initialJob}
            />
          )}
          {accessRequired && (
            <button
              className="button secondary"
              disabled={!!busy}
              onClick={() => void action('read', () => browserBackground.ensureReady([APPS_PROTOCOL_URI], 'read'))}
            >
              Open saved apps
            </button>
          )}
          {loading && !apps.length && (
            <p role="status" className="background-muted">
              <LoaderCircle className="spin" size={16} /> Loading your apps…
            </p>
          )}
          {!apps.length && !loading && !accessRequired && !error && !focusId && !availableIdeas.length && (
            <div className="background-empty">
              <BriandMark className="lively" size={84} />
              <h2>No apps yet</h2>
              <p>Pick the collections you want and say what would help. Briand builds a private preview for you.</p>
            </div>
          )}
          {apps.length > 0 && (
            <div className="personal-app-library">
              {apps.map(app => {
                const job = jobs.find(job => job.id === app.buildJobId);
                const state = appLibraryStatus(app, job);
                const url = app.publishedUrl?.startsWith('https://') ? app.publishedUrl : undefined;
                const host = publishedHostname(url);
                const names = app.manifest.bindings.map(binding => labels.get(binding.module) ?? binding.module);
                const sourceCount = app.manifest.dataSources.length;
                const activeJob =
                  job &&
                  ['queued', 'running', 'waiting_review', 'waiting_permission', 'waiting_configuration'].includes(
                    job.status,
                  )
                    ? job
                    : undefined;
                const hasNewPreview = Boolean(app.publishedVersion && app.publishedVersion !== app.currentVersion);
                const hasBreakingSchema = Boolean(app.schemaUpdates?.some(u => u.compatibility === 'breaking'));
                const hasAdditiveSchema = Boolean(app.schemaUpdates?.some(u => u.compatibility === 'additive'));
                const hasUnknownSchema = Boolean(app.schemaUpdates?.some(u => u.compatibility === 'unknown'));
                return (
                  <article className="personal-app-row" key={app.appId}>
                    <InitialTile label={app.name} hueKey={app.appId} size="lg" />
                    <div className="personal-app-info">
                      <header>
                        <h2>{app.name}</h2>
                        <span className="background-status">{state}</span>
                        {host && <span className="app-published-host">{host}</span>}
                        {hasBreakingSchema ? (
                          <span className="pill" data-testid="schema-breaking-pill">
                            Breaking schema change
                          </span>
                        ) : hasAdditiveSchema ? (
                          <span className="pill" data-testid="schema-additive-pill">
                            Schema updated
                          </span>
                        ) : hasUnknownSchema ? (
                          <span className="pill" data-testid="schema-unknown-pill">
                            Schema status unknown
                          </span>
                        ) : null}
                      </header>
                      {app.description && <p>{app.description}</p>}
                      {hasBreakingSchema && (
                        <p className="field-hint">
                          A bound collection has incompatible schema changes; review versions before rebuilding.
                        </p>
                      )}
                      <div className="app-meta-line">
                        {names.length > 1 ? (
                          <details className="app-modules-used">
                            <summary>{names.length} modules</summary>
                            <p>{names.join(' · ')}</p>
                          </details>
                        ) : (
                          <small className="app-modules-used">{names[0]}</small>
                        )}
                        {sourceCount > 0 && (
                          <small className="app-modules-used">
                            {' '}
                            · {sourceCount} live {sourceCount === 1 ? 'source' : 'sources'}
                          </small>
                        )}
                      </div>
                    </div>
                    <div className="app-card-actions">
                      {activeJob && focusId !== activeJob.id && (
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() => focusJob(activeJob.id, activeJob)}
                        >
                          {activeJob.status === 'waiting_review' ? 'Answer questions' : 'View build'}
                        </button>
                      )}
                      {!activeJob && hasAdditiveSchema && !hasBreakingSchema && (
                        <button
                          type="button"
                          className="button secondary"
                          disabled={!!busy}
                          onClick={() => void rebuildWithNewFields(app)}
                        >
                          <RefreshCw size={14} aria-hidden="true" /> Rebuild with new fields
                        </button>
                      )}
                      {url && (
                        <a className="button primary" href={url} target="_blank" rel="noopener noreferrer">
                          Open app <ExternalLink size={14} />
                        </a>
                      )}
                      {url && app.publishedVersion && buildShareAppUrls(url) && (
                        <button type="button" className="button secondary" onClick={() => void openShare(app)}>
                          <QrCode size={14} aria-hidden="true" />{' '}
                          {hasNewPreview ? 'Share published version' : 'Share app'}
                        </button>
                      )}
                      {app.currentVersion ? (
                        <button
                          className={url && !hasNewPreview ? 'button secondary' : 'button primary'}
                          onClick={() => setSelected(app)}
                        >
                          {hasNewPreview ? 'Preview update' : 'Preview app'}
                        </button>
                      ) : (
                        app.buildJobId &&
                        !activeJob && (
                          <button className="button secondary" onClick={() => focusJob(app.buildJobId!, job)}>
                            Build details
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        className="button secondary"
                        aria-label={`Edit ${app.name}`}
                        disabled={!!busy}
                        onClick={() => revise(app)}
                      >
                        <Pencil size={14} /> Edit
                      </button>
                      <button
                        type="button"
                        className="icon-button app-delete-button"
                        aria-label={`Delete ${app.name}`}
                        title="Delete app"
                        disabled={!!busy}
                        onClick={() => {
                          setDeleteError('');
                          setConfirmDelete(app);
                        }}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
          {availableIdeas.length > 0 && (
            <details className="library-suggestions" open={!apps.length}>
              <summary>Suggested apps ({availableIdeas.length})</summary>
              {availableIdeas.map(suggestion => (
                <article className="app-suggestion" key={suggestion.suggestionId}>
                  <div>
                    <h3>{suggestion.name}</h3>
                    <p>{suggestion.description}</p>
                  </div>
                  <button
                    className="button secondary"
                    disabled={!!busy}
                    onClick={() => setForm({ modules: suggestion.modules, suggestionId: suggestion.suggestionId })}
                  >
                    Build this
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`Dismiss ${suggestion.name}`}
                    disabled={!!busy}
                    onClick={() => void dismiss(suggestion.suggestionId)}
                  >
                    <X size={16} />
                  </button>
                </article>
              ))}
            </details>
          )}
        </>
      )}
      {form && ownerDid && (
        <AppCreator
          owner={ownerDid}
          draft={form}
          intentKey={form.suggestionId ? 'suggested-app:' + form.suggestionId : undefined}
          onClose={() => setForm(undefined)}
          onCreated={created}
        />
      )}
      {selected && (
        <AppDialog
          title={selected.name}
          closeLabel="Close app preview"
          className="app-preview-modal"
          onClose={closePreview}
          busy={!!busy}
        >
          <div className="app-version-toolbar">
            {versions.length > 1 && (
              <label>
                Version
                <select
                  value={previewVersion ?? ''}
                  disabled={!!busy}
                  onChange={event => setPreviewVersion(event.target.value)}
                >
                  {versions.map(version => (
                    <option key={version.versionId} value={version.versionId}>
                      {new Date(version.createdAt).toLocaleString()}
                      {selected.publishedVersion === version.versionId ? ' · published' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button type="button" className="button secondary" disabled={!!busy} onClick={() => revise(selected)}>
              <Pencil size={14} /> Edit app
            </button>
            {selected.schemaUpdates?.some(u => u.compatibility === 'additive') &&
              !selected.schemaUpdates?.some(u => u.compatibility === 'breaking') && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={!!busy}
                  onClick={() => void rebuildWithNewFields(selected)}
                >
                  <RefreshCw size={14} aria-hidden="true" /> Rebuild with new fields
                </button>
              )}
            {(() => {
              const activeMeta = versions.find(item => item.versionId === previewVersion);
              const activeStatus = activeMeta?.verification?.status;
              if (
                previewVersion &&
                previewVersion === selected.publishedVersion &&
                selected.publishedUrl?.startsWith('https://')
              ) {
                return (
                  <>
                    <a
                      className="button primary"
                      href={selected.publishedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open app <ExternalLink size={14} />
                    </a>
                    {buildShareAppUrls(selected.publishedUrl) && (
                      <button type="button" className="button secondary" onClick={() => void openShare(selected)}>
                        <QrCode size={14} aria-hidden="true" />{' '}
                        {selected.currentVersion && selected.currentVersion !== selected.publishedVersion
                          ? 'Share published version'
                          : 'Share app'}
                      </button>
                    )}
                  </>
                );
              }
              const blocked = activeStatus === 'failed' || activeStatus === 'unavailable';
              const needsReviewConfirm = activeStatus === 'workflow_unverified';
              const publishingSelected =
                busy === 'publish' ||
                jobs.some(
                  j =>
                    j.kind === 'apps.publish' &&
                    ['queued', 'running'].includes(j.status) &&
                    Boolean(selected.buildJobId && j.appContext?.buildJobId === selected.buildJobId),
                );
              return (
                <button
                  className="button primary"
                  disabled={!previewVersion || !!busy || blocked || publishingSelected}
                  onClick={() => {
                    if (!previewVersion) return;
                    if (needsReviewConfirm) setConfirmUnverifiedVersion(previewVersion);
                    else void publish(selected, previewVersion);
                  }}
                >
                  <UploadCloud size={14} />
                  {publishingSelected
                    ? 'Publishing…'
                    : needsReviewConfirm
                      ? 'Publish after review'
                      : previewVersion && previewVersion !== selected.currentVersion
                        ? 'Publish this earlier version'
                        : selected.publishedVersion
                          ? 'Publish update'
                          : 'Publish'}
                </button>
              );
            })()}
          </div>
          {confirmUnverifiedVersion && previewVersion === confirmUnverifiedVersion && (
            <div className="app-verification-note is-warn" role="status">
              <span className="app-verification-pill">Confirm publish</span>
              <span>
                Automated workflow checks did not complete for this version. Confirm after inspecting the preview below.
              </span>
              <div className="app-card-actions" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="button secondary small"
                  disabled={!!busy}
                  onClick={() => setConfirmUnverifiedVersion(undefined)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="button primary small"
                  disabled={!!busy}
                  onClick={() => void publish(selected, confirmUnverifiedVersion, confirmUnverifiedVersion)}
                >
                  Confirm &amp; publish this version
                </button>
              </div>
            </div>
          )}
          {previewError && (
            <p className="background-error" role="alert">
              {previewError}
            </p>
          )}
          {(() => {
            const activeMeta = versions.find(item => item.versionId === previewVersion);
            const badge = describeVerification(activeMeta?.verification);
            if (!badge) return null;
            return (
              <div
                className={`app-verification-note is-${badge.tone}`}
                role={badge.tone === 'error' ? 'alert' : 'status'}
              >
                <span className="app-verification-pill">{badge.label}</span>
                {badge.detail && <span>{badge.detail}</span>}
              </div>
            );
          })()}
          {previewVersion ? (
            <AppPreview
              appId={selected.appId}
              versionId={previewVersion}
              appName={selected.name}
              publishedUrl={selected.publishedUrl}
              versionIsPublished={Boolean(selected.publishedUrl && selected.publishedVersion === previewVersion)}
            />
          ) : (
            !previewError && (
              <p role="status" className="background-muted">
                Loading preview…
              </p>
            )
          )}
          <details className="preview-options">
            <summary>App options</summary>
            <div className="preview-options-actions">
              <button
                className="button secondary"
                disabled={!previewVersion || !!busy}
                onClick={() => previewVersion && void download(selected, previewVersion)}
              >
                <Download size={14} /> Export source
              </button>
              <button
                type="button"
                className="button destructive"
                disabled={!!busy}
                onClick={() => {
                  setDeleteError('');
                  setConfirmDelete(selected);
                }}
              >
                <Trash2 size={14} /> Delete app
              </button>
            </div>
            {selected.manifest.dataSources.length > 0 && (
              <div className="app-refresh-settings" data-testid="app-refresh-controls">
                <label>
                  Background refresh
                  <select
                    value={refreshInterval}
                    disabled={!!busy}
                    onChange={event => setRefreshInterval(event.target.value)}
                  >
                    <option value="off">Off</option>
                    <option value="5">Every 5 minutes (requested)</option>
                    <option value="60">Every hour</option>
                    <option value="1440">Every day</option>
                    <option value="10080">Every week</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="button primary small"
                  disabled={!!busy}
                  onClick={() => void scheduleRefresh(selected.appId, refreshInterval)}
                >
                  Save schedule
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={!!busy}
                  onClick={() =>
                    void action('refresh-app', async () => {
                      await browserBackground.submit('apps.refresh', { appId: selected.appId });
                      onActivity();
                    })
                  }
                >
                  <RefreshCw size={14} /> Refresh now
                </button>
                <div className="field-hint" style={{ width: '100%' }}>
                  {selected.lastRefreshedAt && (
                    <span>Last completed: {new Date(selected.lastRefreshedAt).toLocaleString()}. </span>
                  )}
                  {refreshSchedule?.enabled && refreshSchedule.nextRunAt && (
                    <span>Estimated next refresh: {new Date(refreshSchedule.nextRunAt).toLocaleString()}. </span>
                  )}
                  {refreshInterval === '5' && (
                    <span>5 minutes is a requested cadence; idle background wakes run every 15 minutes. </span>
                  )}
                  <span>
                    This schedule belongs to your Briand account and continues even if external AI tools disconnect.
                  </span>
                </div>
              </div>
            )}
          </details>
        </AppDialog>
      )}
      {sharingApp && ownerDid && sharingApp.publishedUrl && (
        <ShareAppDialog
          ownerDid={ownerDid}
          appName={sharingApp.name}
          publishedUrl={sharingApp.publishedUrl}
          supportsDemo={(sharingApp.manifest.runtimeVersion ?? 1) >= 1}
          hasNewerDraft={Boolean(
            sharingApp.publishedVersion &&
              sharingApp.currentVersion &&
              sharingApp.publishedVersion !== sharingApp.currentVersion,
          )}
          onClose={() => setSharingApp(undefined)}
        />
      )}
      {confirmDelete && (
        <AppDialog
          title={`Delete ${confirmDelete.name}?`}
          closeLabel="Cancel delete"
          className="app-delete-modal"
          busy={busy === `delete:${confirmDelete.appId}`}
          onClose={() => {
            if (busy !== `delete:${confirmDelete.appId}`) {
              setConfirmDelete(undefined);
              setDeleteError('');
            }
          }}
        >
          <p className="app-delete-copy">This removes the app and its versions from your Briand library.</p>
          {publishedHostname(confirmDelete.publishedUrl) && (
            <p className="app-delete-copy">
              Its published link (<code>{publishedHostname(confirmDelete.publishedUrl)}</code>) will be taken offline
              immediately.
            </p>
          )}
          <p className="app-delete-note">
            Your saved Enbox data (tasks, collections, and records) will not be deleted.
          </p>
          {deleteError && (
            <p className="background-error" role="alert">
              {deleteError}
            </p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={busy === `delete:${confirmDelete.appId}`}
              onClick={() => {
                setConfirmDelete(undefined);
                setDeleteError('');
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button destructive"
              disabled={busy === `delete:${confirmDelete.appId}`}
              onClick={() => void deleteApp(confirmDelete)}
            >
              <Trash2 size={14} />
              {busy === `delete:${confirmDelete.appId}` ? 'Deleting…' : 'Delete app'}
            </button>
          </div>
        </AppDialog>
      )}
    </section>
  );
}
