import { useEffect, useState } from 'react';
import { AlertTriangle, Check, ExternalLink, LoaderCircle, Pencil, QrCode, Sparkles } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { backgroundApi } from '../background-client';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { browserData } from '../enbox-client';
import { JobAccessCard, RenewAccessCard } from '../inbox/JobAccessCard';
import { approveJobAccess, cancelJob, needsRenewal, renewJobAccess } from '../job-access';
import { AppBuildModals, AppBuildSteerBox } from './AppBuildExtras';
import AppCreator, { type AppDraft } from './AppCreator';
import { AppDecision } from './AppDecision';
import './apps.css';
import { type JobViewProps, useAppBuildState } from './useAppBuildState';

export { messageAppJobs } from './useAppBuildState';

export function AppBuildCard({
  owner,
  jobId,
  jobs,
  reload,
  initialJob,
  restart,
  onOpenInPane,
  onAppDeleted,
}: JobViewProps & {
  jobId: string;
  initialJob?: BackgroundJob;
  restart?: () => void;
  onOpenInPane?: (pane: ActiveAppPane) => void;
  onAppDeleted?: (appId: string) => void;
}) {
  const s = useAppBuildState({ owner, jobId, jobs, reload, initialJob, onOpenInPane, onAppDeleted });

  if (s.build && s.build.kind !== 'apps.build' && s.build.kind !== 'apps.publish')
    return <p role="alert">This request is unavailable.</p>;

  return (
    <article className="context-app-card" aria-label="App build">
      <header>
        {s.working ? <LoaderCircle className="spin" size={18} /> : <Sparkles size={18} />}
        <strong>{s.name}</strong>
        <span role="status">{s.status}</span>
      </header>
      {s.showSteps && (
        <ol className="app-build-steps" aria-label="App build progress">
          {s.stepsList.map((step, index) => {
            const cls =
              step.state === 'done'
                ? 'is-done'
                : step.state === 'current'
                  ? 'is-current'
                  : step.state === 'warning'
                    ? 'is-warn'
                    : '';
            return (
              <li key={step.id} className={cls}>
                {step.state === 'done' ? (
                  <Check size={12} aria-hidden="true" />
                ) : step.state === 'warning' ? (
                  <AlertTriangle size={12} aria-hidden="true" />
                ) : (
                  <span>{index + 1}</span>
                )}
                {step.label}
              </li>
            );
          })}
        </ol>
      )}
      {s.buildMeta && <p className="app-build-meta">{s.buildMeta}</p>}
      {s.description && <p className="field-hint">{s.description}</p>}
      {s.verificationBadge && !s.working && (
        <div
          className={`app-verification-note is-${s.verificationBadge.tone}`}
          role={s.verificationBadge.tone === 'error' ? 'alert' : 'status'}
        >
          <span className="app-verification-pill">{s.verificationBadge.label}</span>
          {s.publicationHeld && <span>Automatic publishing was held so you can inspect the preview first.</span>}
          {!s.publicationHeld && s.verificationBadge.detail && <span>{s.verificationBadge.detail}</span>}
        </div>
      )}
      {s.heroPreview && s.appId && s.version && !s.confirmedDeleted && (
        <div className="app-card-preview-strip">
          <button
            type="button"
            className="app-card-preview-thumb"
            onClick={s.openPreview}
            aria-label={`Preview ${s.name} (sample data)`}
          >
            <img src={`data:${s.heroPreview.mimeType};base64,${s.heroPreview.data}`} alt={s.heroPreview.caption} />
            <span className="app-card-preview-badge">Sample data</span>
          </button>
        </div>
      )}
      {s.error ? (
        <p role="alert" className="background-error">
          {s.error}
        </p>
      ) : null}
      {s.permission && s.active && (
        <JobAccessCard
          permission={s.permission}
          busy={s.busy}
          onApprove={() => void s.action(() => approveJobAccess(s.active!))}
          onDecline={() => void s.action(() => cancelJob(s.active!.id))}
        />
      )}
      {!s.permission && s.active && needsRenewal(s.active) && (
        <RenewAccessCard
          title={s.name}
          busy={s.busy}
          onRenew={() => void s.action(() => renewJobAccess(s.active!))}
          onCancel={() => void s.action(() => cancelJob(s.active!.id))}
        />
      )}
      {s.question && s.active && (
        <AppDecision
          key={s.decisionKey}
          job={s.active}
          question={s.question}
          busy={s.busy}
          onAnswer={(answer, approveSharing) =>
            void s.action(() =>
              backgroundApi(`/jobs/${encodeURIComponent(s.active!.id)}/answer`, {
                method: 'POST',
                body: JSON.stringify({ answer, approveSharing }),
              }),
            )
          }
        />
      )}
      {s.active &&
        s.active.kind === 'apps.build' &&
        ['queued', 'running'].includes(s.active.status) &&
        !s.permission &&
        !needsRenewal(s.active) && (
          <AppBuildSteerBox
            jobId={s.active.id}
            steerings={s.active.progress?.steerings}
            onSteered={s.reloadAll}
            onError={s.setError}
          />
        )}
      <div className="app-card-actions">
        {s.active && ['queued', 'running'].includes(s.active.status) && !s.permission && !needsRenewal(s.active) && (
          <button
            type="button"
            className="button secondary"
            disabled={s.busy}
            onClick={() => void s.action(() => cancelJob(s.active!.id))}
          >
            Cancel
          </button>
        )}
        {s.appId && s.version && !s.confirmedDeleted && (
          <button className={s.publicationHeld ? 'button primary' : 'button secondary'} onClick={s.openPreview}>
            {onOpenInPane && s.url ? 'Open beside chat' : 'Preview app'}
          </button>
        )}
        {s.editableApp && s.version && !s.working && !s.confirmedDeleted && (
          <button type="button" className="button secondary" disabled={s.busy} onClick={() => s.setEditing(true)}>
            <Pencil size={14} /> Edit app
          </button>
        )}
        {s.appId &&
          s.version &&
          !s.confirmedDeleted &&
          !s.working &&
          !s.publishInProgress &&
          (!s.publication || s.publication.status === 'cancelled' || s.confirmedUnpublished) &&
          s.verification?.status !== 'failed' &&
          s.verification?.status !== 'unavailable' && (
            <button
              className={
                s.publicationHeld || s.verification?.status === 'workflow_unverified'
                  ? 'button secondary'
                  : 'button primary'
              }
              disabled={s.busy}
              onClick={() => {
                if (s.verification?.status === 'workflow_unverified') s.setReviewingHeldVersion(s.version);
                else void s.publish();
              }}
            >
              {s.busy
                ? 'Publishing…'
                : s.publicationHeld || s.verification?.status === 'workflow_unverified'
                  ? 'Publish after review'
                  : 'Publish app'}
            </button>
          )}
        {s.url && (
          <a className="button primary" href={s.url} target="_blank" rel="noopener noreferrer">
            Open app <ExternalLink size={14} />
          </a>
        )}
        {s.shareUrl && (
          <button type="button" className="button secondary" onClick={() => void s.openShareDialog()}>
            <QrCode size={14} aria-hidden="true" /> {s.shareHasNewerDraft ? 'Share published version' : 'Share app'}
          </button>
        )}
        {restart && s.build?.status === 'succeeded' && !s.working && (
          <button type="button" className="button secondary" disabled={s.busy} onClick={restart}>
            Create another app
          </button>
        )}
        {restart && s.build?.status === 'cancelled' && (
          <button className="button secondary" disabled={s.busy} onClick={restart}>
            Create again
          </button>
        )}
        {s.active && ['failed', 'waiting_configuration'].includes(s.active.status) && (
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() =>
              void s.action(() => backgroundApi(`/jobs/${encodeURIComponent(s.active!.id)}/retry`, { method: 'POST' }))
            }
          >
            Retry
          </button>
        )}
      </div>
      <AppBuildModals
        owner={owner}
        appId={s.appId}
        version={s.version}
        name={s.name}
        url={s.url}
        versionIsPublished={s.versionIsPublished}
        preview={s.preview}
        onClosePreview={() => s.setPreview(false)}
        reviewingHeldVersion={s.reviewingHeldVersion}
        onCloseHeldReview={() => s.setReviewingHeldVersion(undefined)}
        verification={s.verification}
        busy={s.busy}
        onConfirmHeldPublish={versionId => void s.publish(versionId)}
        sharingVersion={s.sharingVersion}
        shareUrl={s.shareUrl}
        liveAppRecord={s.liveAppRecord}
        shareSupportsDemo={s.shareSupportsDemo}
        shareHasNewerDraft={s.shareHasNewerDraft}
        onCloseShare={() => s.setSharingVersion(undefined)}
        editing={s.editing}
        editableApp={s.editableApp}
        appContext={s.build?.appContext}
        onCloseEdit={() => s.setEditing(false)}
        onEditCreated={s.handleEditCreated}
      />
    </article>
  );
}

export function CollectionApp({
  owner,
  jobs,
  reload,
  modules,
  messageId,
  conversationId,
  onStart,
  externalDraft,
  onExternalDraftHandled,
}: JobViewProps & {
  modules: string[];
  messageId?: string;
  conversationId?: string;
  onStart?: () => void;
  externalDraft?: AppDraft;
  onExternalDraftHandled?(): void;
}) {
  const originModule = modules.length === 1 ? modules[0] : undefined;
  const context = {
    ...(originModule ? { module: originModule } : {}),
    ...(messageId ? { messageId } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
  const key = `collection-app:${messageId ?? 'collection'}:${originModule ?? [...modules].sort().join(',')}`;
  const [accepted, setAccepted] = useState<BackgroundJob>();
  const [storedId, setStoredId] = useState<string>();
  const [composing, setComposing] = useState(false);
  const [activeDraft, setActiveDraft] = useState<AppDraft | undefined>(undefined);
  const recent = jobs.find(
    job =>
      job.kind === 'apps.build' &&
      (messageId ? job.appContext?.messageId === messageId : job.appContext?.module === originModule),
  );
  const id = accepted?.id ?? recent?.id ?? storedId;
  useEffect(() => {
    let current = true;
    void browserData
      .readLocalState<string>(owner, key)
      .then(value => {
        if (current) setStoredId(value);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [owner, key]);
  useEffect(() => {
    if (!externalDraft) return;
    setActiveDraft(externalDraft);
    setComposing(true);
    onExternalDraftHandled?.();
  }, [externalDraft, onExternalDraftHandled]);
  const created = (job: BackgroundJob) => {
    setAccepted(job);
    setComposing(false);
    setActiveDraft(undefined);
    onStart?.();
    reload();
    // Keep the accepted build reachable after it ages out of the recent-work list.
    void browserData.writeLocalState(owner, key, job.id).catch(() => {});
  };
  const effectiveDraft = activeDraft ?? { modules };
  return (
    <>
      {id ? (
        <AppBuildCard
          key={id}
          owner={owner}
          jobs={jobs}
          reload={reload}
          jobId={id}
          initialJob={accepted}
          restart={() => {
            setActiveDraft(undefined);
            setComposing(true);
          }}
        />
      ) : (
        <div className="collection-app-action">
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              setActiveDraft(undefined);
              setComposing(true);
            }}
          >
            <Sparkles size={14} /> {messageId ? 'Create app' : 'Create an app'}
          </button>
        </div>
      )}
      {composing && (
        <AppCreator
          owner={owner}
          draft={effectiveDraft}
          context={context}
          intentKey={id ? key + ':' + id : key}
          onClose={() => {
            setComposing(false);
            setActiveDraft(undefined);
          }}
          onCreated={created}
        />
      )}
    </>
  );
}
