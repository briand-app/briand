import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, LoaderCircle, Pencil, Plus, RefreshCw, Trash2, UploadCloud } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { gatewayFetch } from '../approval-service';
import { backgroundApi, browserBackground } from '../background-client';
import { browserProtocols } from '../enbox';
import { httpsHostname } from '../format';
import { retrySignInNow } from '../inference-auth';
import { appLibraryStatus } from '../job-progress';
import { BriandMark } from '../shared/BriandMark';
import { downloadBlob } from '../shared/browser-utils';
import { InitialTile, Modal, PageHeader, errorCodeOf, errorText, isEntitlementErrorCode } from '../shared/ui';
import { refreshSharedApps, useSharedApps } from '../workspace-stores';
import { AppBuildCard } from './ContextApp';
import { PublishedAppLinks, hasUnpublishedDraft, isShareableApp } from './ShareAppDialog';
import {
  AppActionModals,
  AppVerificationNote,
  ensureAppsAccess,
  isVerificationBlocked,
  useAppActions,
} from './useAppActions';
import './apps.css';

export default function PersonalAppsPanel({
  connected,
  ownerDid,
  jobs,
  onReloadJobs,
  onConnect,
  onOpenSettings,
}: {
  connected: boolean;
  ownerDid?: string;
  jobs: BackgroundJob[];
  onReloadJobs(): void;
  onConnect(): void;
  onOpenSettings?(): void;
}) {
  const sharedApps = useSharedApps(ownerDid, connected && Boolean(ownerDid));
  const apps = sharedApps.apps;
  const accessRequired = sharedApps.accessRequired;
  const loading = !sharedApps.loaded;
  const appsConfirmed = sharedApps.loaded && !sharedApps.error && !sharedApps.accessRequired;
  const [modules, setModules] = useState<Array<{ protocol: string; label: string }>>([]);
  const [actionError, setActionError] = useState('');
  const [actionErrorCode, setActionErrorCode] = useState<string | undefined>();
  const error = actionError || sharedApps.error;
  const errorCode = actionError ? actionErrorCode : sharedApps.errorCode;
  const [previewError, setPreviewError] = useState('');
  const [busy, setBusy] = useState('');
  const [selected, setSelected] = useState<PersonalApp>();
  const [confirmDelete, setConfirmDelete] = useState<PersonalApp>();
  const [deleteError, setDeleteError] = useState('');
  const linkedApp = useRef(new URLSearchParams(location.search).get('app'));
  const linkedVersion = useRef(new URLSearchParams(location.search).get('version'));
  const [focusId, setFocusId] = useState<string | undefined>(() => {
    const params = new URLSearchParams(location.search);
    return params.get('view') === 'apps' ? (params.get('job') ?? undefined) : undefined;
  });
  const [initialJob, setInitialJob] = useState<BackgroundJob>();
  const [versions, setVersions] = useState<Array<Omit<PersonalAppVersion, 'source'>>>([]);
  const [previewVersion, setPreviewVersion] = useState<string>();

  const actions = useAppActions({
    ownerDid,
    apps: sharedApps.apps,
    appsConfirmed,
    onError: message => {
      setActionError(message);
      setActionErrorCode(undefined);
    },
  });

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
    linkedVersion.current = null;
    const url = new URL(location.href);
    url.searchParams.delete('app');
    url.searchParams.delete('version');
    history.replaceState(null, '', url);
  };

  const refresh = useCallback(async () => {
    if (!connected || !ownerDid) return undefined;
    onReloadJobs();
    return refreshSharedApps(ownerDid);
  }, [connected, ownerDid, onReloadJobs]);

  useEffect(() => {
    if (!sharedApps.loaded || sharedApps.error) return;
    setSelected(current => (current ? sharedApps.apps.find(item => item.appId === current.appId) : undefined));
    if (linkedApp.current && !sharedApps.accessRequired) {
      const requested = sharedApps.apps.find(app => app.appId === linkedApp.current);
      if (requested) setSelected(requested);
      else setActionError('This app is unavailable to the connected wallet.');
      linkedApp.current = null;
    }
  }, [sharedApps.apps, sharedApps.loaded, sharedApps.accessRequired, sharedApps.error]);

  const openShare = async (app: PersonalApp) => {
    if (!ownerDid) return;
    setActionError('');
    setActionErrorCode(undefined);
    await actions.openShare(app.appId);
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

  useEffect(() => {
    if (!selected) {
      setVersions([]);
      setPreviewVersion(undefined);
      setPreviewError('');
      return;
    }
    let active = true;
    void backgroundApi<{ versions: Array<Omit<PersonalAppVersion, 'source'>> }>(
      `/apps/${encodeURIComponent(selected.appId)}/versions`,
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
      .catch(err => {
        if (active) setPreviewError(errorText(err));
      });
    return () => {
      active = false;
    };
  }, [selected?.appId, selected?.currentVersion]);

  const action = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    if (selected) setPreviewError('');
    else {
      setActionError('');
      setActionErrorCode(undefined);
    }
    try {
      await work();
      await refresh();
    } catch (err) {
      if (selected) setPreviewError(errorText(err));
      else {
        setActionError(errorText(err));
        setActionErrorCode(errorCodeOf(err));
      }
    } finally {
      setBusy('');
    }
  };

  const created = (job: BackgroundJob) => {
    actions.closeEdit();
    focusJob(job.id, job);
    void refresh();
  };

  const publish = (app: PersonalApp, versionId: string) =>
    action('publish', async () => {
      const job = await actions.publish({
        appId: app.appId,
        versionId,
        appName: app.name,
        expectedPublishedVersion: app.publishedVersion ?? null,
      });
      closePreview();
      focusJob(job.id, job);
    });

  const download = (app: PersonalApp, versionId: string) =>
    action('export', async () => {
      const response = await gatewayFetch(
        `/background/apps/${encodeURIComponent(app.appId)}/versions/${encodeURIComponent(versionId)}/source.zip`,
        {},
        { expectedOwner: ownerDid, requireConnectedPhase: false },
      );
      if (!response.ok) throw new Error('Source export is unavailable. Reconnect and retry.');
      downloadBlob(await response.blob(), `${app.appId}-${versionId}.zip`);
    });

  const labels = new Map(modules.map(module => [module.protocol, module.label]));
  const revise = (app: PersonalApp) => {
    actions.openEdit(app);
    closePreview();
  };

  const rebuildWithNewFields = (app: PersonalApp) =>
    action(`rebuild:${app.appId}`, async () => {
      await ensureAppsAccess(ownerDid, 'write', `Rebuild “${app.name}” with updated collection fields.`);
      const updatedNames = (app.schemaUpdates ?? []).map(u => u.label).join(', ');
      // Keep each existing binding's exact permissions (including read-only and delete-only)
      // without passing writeModules, which would promote delete-only bindings to write.
      const job = await browserBackground.submit('apps.build', {
        appId: app.appId,
        modules: app.manifest.bindings.map(b => b.module),
        request: `Rebuild to support the updated collection schema and newly added fields in ${updatedNames || 'bound collections'} while keeping the existing design and workflow.`,
      });
      closePreview();
      focusJob(job.id, job);
    });

  const deleteApp = async (app: PersonalApp) => {
    setBusy(`delete:${app.appId}`);
    setDeleteError('');
    try {
      await ensureAppsAccess(
        ownerDid,
        'delete',
        `Delete “${app.name}” from your Briand library without deleting your saved Enbox data.`,
      );
      await backgroundApi(`/apps/${encodeURIComponent(app.appId)}`, { method: 'DELETE' });
      setConfirmDelete(undefined);
      if (selected?.appId === app.appId) closePreview();
      if (actions.sharingApp?.appId === app.appId) actions.closeShare();
      await refresh();
    } catch (err) {
      setDeleteError(errorText(err));
    } finally {
      setBusy('');
    }
  };

  const activeMeta = selected ? versions.find(item => item.versionId === previewVersion) : undefined;
  const previewTarget = selected
    ? {
        appId: selected.appId,
        versionId: previewVersion,
        appName: selected.name,
        publishedUrl: selected.publishedUrl,
        versionIsPublished: Boolean(selected.publishedUrl && selected.publishedVersion === previewVersion),
      }
    : undefined;

  return (
    <section className="page apps-page" aria-label="Personal apps">
      <PageHeader
        section="apps"
        title="Your apps"
        description="Build personal tools using only the collections you approve."
        action={
          connected && (
            <button type="button" className="button primary" onClick={() => actions.openCreate({ modules: [] })}>
              <Plus size={16} /> Create app
            </button>
          )
        }
      />
      {!connected ? (
        <div className="empty-box">
          <BriandMark className="lively" size={84} />
          <p>Connect your wallet to open or create apps.</p>
          <button type="button" className="button primary" onClick={onConnect}>
            Connect wallet
          </button>
        </div>
      ) : (
        <>
          {error && (
            <div className="inline-error" role="alert">
              <p>{error}</p>
              <div className="app-card-actions">
                {isEntitlementErrorCode(errorCode) && onOpenSettings && (
                  <button type="button" className="button primary" onClick={onOpenSettings}>
                    Open Plan &amp; Credits
                  </button>
                )}
                <button
                  type="button"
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
              type="button"
              className="button secondary"
              disabled={!!busy}
              onClick={() =>
                void action('read', () => ensureAppsAccess(ownerDid, 'read', 'View your saved personal apps.'))
              }
            >
              Open saved apps
            </button>
          )}
          {loading && !apps.length && (
            <p role="status" className="muted">
              <LoaderCircle className="spin" size={16} /> Loading your apps…
            </p>
          )}
          {!apps.length && !loading && !accessRequired && !error && !focusId && (
            <div className="empty-box">
              <BriandMark className="lively" size={84} />
              <h2>No apps yet</h2>
              <p>
                Try a meal planner for your recipes or a dashboard for your tasks. You’ll get a private preview first.
              </p>
            </div>
          )}
          {apps.length > 0 && (
            <div className="personal-app-library">
              {apps.map(app => {
                const job = jobs.find(j => j.id === app.buildJobId);
                const state = appLibraryStatus(app, job);
                const url = app.publishedUrl?.startsWith('https://') ? app.publishedUrl : undefined;
                const host = httpsHostname(url);
                const names = app.manifest.bindings.map(binding => labels.get(binding.module) ?? binding.module);
                const sourceCount = app.manifest.dataSources.length;
                const activeJob =
                  job &&
                  ['queued', 'running', 'waiting_review', 'waiting_permission', 'waiting_configuration'].includes(
                    job.status,
                  )
                    ? job
                    : undefined;
                const hasNewPreview = hasUnpublishedDraft(app);
                const hasSchemaUpdates = Boolean(app.schemaUpdates?.length);
                return (
                  <article className="personal-app-row" key={app.appId}>
                    <InitialTile label={app.name} hueKey={app.appId} size="lg" />
                    <div className="personal-app-info">
                      <header>
                        <h2>{app.name}</h2>
                        <span className="pill">{state}</span>
                        {host && <span className="app-published-host">{host}</span>}
                        {hasSchemaUpdates && (
                          <span className="pill" data-testid="schema-updated-pill">
                            Schema updated
                          </span>
                        )}
                      </header>
                      {app.description && <p>{app.description}</p>}
                      <div className="app-meta-line">
                        {names.length > 1 ? (
                          <details className="app-modules-used">
                            <summary>{names.length} collections</summary>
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
                      {!activeJob && hasSchemaUpdates && (
                        <button
                          type="button"
                          className="button secondary"
                          disabled={!!busy}
                          onClick={() => void rebuildWithNewFields(app)}
                        >
                          <RefreshCw size={14} aria-hidden="true" /> Rebuild app
                        </button>
                      )}
                      <PublishedAppLinks
                        url={url}
                        canShare={isShareableApp(app)}
                        hasNewerDraft={hasNewPreview}
                        onShare={() => void openShare(app)}
                      />
                      {app.currentVersion ? (
                        <button
                          type="button"
                          className={url && !hasNewPreview ? 'button secondary' : 'button primary'}
                          onClick={() => setSelected(app)}
                        >
                          {hasNewPreview ? 'Preview update' : 'Preview app'}
                        </button>
                      ) : (
                        app.buildJobId &&
                        !activeJob && (
                          <button
                            type="button"
                            className="button secondary"
                            onClick={() => focusJob(app.buildJobId!, job)}
                          >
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
        </>
      )}
      <AppActionModals
        ownerDid={ownerDid}
        actions={actions}
        preview={previewTarget}
        previewCloseLabel="Close app preview"
        previewCloseDisabled={!!busy}
        previewLoading={!previewError}
        onClosePreview={closePreview}
        onCreated={created}
        previewHeader={
          selected && (
            <>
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
                {Boolean(selected.schemaUpdates?.length) && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!!busy}
                    onClick={() => void rebuildWithNewFields(selected)}
                  >
                    <RefreshCw size={14} aria-hidden="true" /> Rebuild app
                  </button>
                )}
                {(() => {
                  if (
                    previewVersion &&
                    previewVersion === selected.publishedVersion &&
                    selected.publishedUrl?.startsWith('https://')
                  ) {
                    return (
                      <PublishedAppLinks
                        url={selected.publishedUrl}
                        canShare={isShareableApp(selected)}
                        hasNewerDraft={hasUnpublishedDraft(selected)}
                        onShare={() => void openShare(selected)}
                      />
                    );
                  }
                  const blocked = isVerificationBlocked(activeMeta?.verification);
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
                      type="button"
                      className="button primary"
                      disabled={!previewVersion || !!busy || blocked || publishingSelected}
                      onClick={() => {
                        if (previewVersion) void publish(selected, previewVersion);
                      }}
                    >
                      <UploadCloud size={14} />
                      {publishingSelected
                        ? 'Publishing…'
                        : previewVersion && previewVersion !== selected.currentVersion
                          ? 'Publish this earlier version'
                          : selected.publishedVersion
                            ? 'Publish update'
                            : 'Publish'}
                    </button>
                  );
                })()}
              </div>
              {previewError && (
                <p className="inline-error" role="alert">
                  {previewError}
                </p>
              )}
              <AppVerificationNote verification={activeMeta?.verification} />
            </>
          )
        }
        previewFooter={
          selected && (
            <details className="preview-options">
              <summary>App options</summary>
              <div className="preview-options-actions">
                <button
                  type="button"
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
            </details>
          )
        }
      />
      {confirmDelete && (
        <Modal
          workspace
          title={`Delete ${confirmDelete.name}?`}
          closeLabel="Cancel delete"
          className="app-delete-modal"
          closeDisabled={busy === `delete:${confirmDelete.appId}`}
          onClose={() => {
            if (busy !== `delete:${confirmDelete.appId}`) {
              setConfirmDelete(undefined);
              setDeleteError('');
            }
          }}
        >
          <p className="app-delete-copy">This removes the app and its versions from your Briand library.</p>
          {httpsHostname(confirmDelete.publishedUrl) && (
            <p className="app-delete-copy">
              Its published link (<code>{httpsHostname(confirmDelete.publishedUrl)}</code>) will be taken offline
              immediately.
            </p>
          )}
          <p className="app-delete-note">
            Your saved Enbox data (tasks, collections, and records) will not be deleted.
          </p>
          {deleteError && (
            <p className="inline-error" role="alert">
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
        </Modal>
      )}
    </section>
  );
}
