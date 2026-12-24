import { useEffect, useState } from 'react';
import { AlertTriangle, Check, LoaderCircle, Pencil, Sparkles } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { backgroundApi, steerJob } from '../background-client';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { browserData } from '../enbox';
import { JobAccessCard, RenewAccessCard } from '../inbox/JobAccessCard';
import { approveJobAccess, cancelJob, needsRenewal, renewJobAccess } from '../job-access';
import { errorText } from '../shared/ui';
import AppCreator, { type AppDraft } from './AppCreator';
import { AppDecision } from './AppDecision';
import { PublishedAppLinks } from './ShareAppDialog';
import { AppActionModals, AppVerificationNote, isVerificationBlocked } from './useAppActions';
import './apps.css';
import { type JobViewProps, useAppBuildState } from './useAppBuildState';

export { messageAppJobs } from './useAppBuildState';

function AppBuildSteerBox({
  jobId,
  steerings,
  onSteered,
  onError,
}: {
  jobId: string;
  steerings?: ReadonlyArray<{ id: string; text: string; status: string }>;
  onSteered(): void;
  onError(message: string): void;
}) {
  const [steerDraft, setSteerDraft] = useState('');
  const [steeringBusy, setSteeringBusy] = useState(false);

  return (
    <div className="app-steer-box">
      {steerings && steerings.length > 0 && (
        <div className="steering-pills">
          {steerings.map(note => (
            <span key={note.id} className={`steering-pill is-${note.status}`}>
              {note.status === 'applied' ? 'Applied' : 'Queued'}: {note.text}
            </span>
          ))}
        </div>
      )}
      <form
        className="app-steer-form"
        onSubmit={event => {
          event.preventDefault();
          const trimmed = steerDraft.trim();
          if (!trimmed || steeringBusy) return;
          setSteeringBusy(true);
          onError('');
          void steerJob(jobId, trimmed)
            .then(() => {
              setSteerDraft('');
              onSteered();
            })
            .catch(err => onError(errorText(err)))
            .finally(() => setSteeringBusy(false));
        }}
      >
        <input
          type="text"
          value={steerDraft}
          maxLength={1500}
          disabled={steeringBusy}
          aria-label="Guide this app build"
          placeholder="Guide this build mid-flight (e.g. make it mobile-first)…"
          onChange={event => setSteerDraft(event.target.value)}
        />
        <button type="submit" className="button secondary small" disabled={steeringBusy || !steerDraft.trim()}>
          {steeringBusy ? <LoaderCircle size={13} className="spin" /> : 'Steer'}
        </button>
      </form>
    </div>
  );
}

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
      {!s.working && <AppVerificationNote verification={s.verification} />}
      {s.error ? (
        <p role="alert" className="inline-error">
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
          <button type="button" className="button secondary" onClick={s.openPreview}>
            {onOpenInPane && s.url ? 'Open beside chat' : 'Preview app'}
          </button>
        )}
        {s.editableApp && s.version && !s.working && !s.confirmedDeleted && (
          <button type="button" className="button secondary" disabled={s.busy} onClick={s.openEditDialog}>
            <Pencil size={14} /> Edit app
          </button>
        )}
        {s.appId &&
          s.version &&
          !s.confirmedDeleted &&
          !s.working &&
          !s.publishInProgress &&
          (!s.publication || s.publication.status === 'cancelled' || s.confirmedUnpublished) &&
          !isVerificationBlocked(s.verification) && (
            <button type="button" className="button primary" disabled={s.busy} onClick={() => void s.publish()}>
              {s.busy ? 'Publishing…' : 'Publish app'}
            </button>
          )}
        <PublishedAppLinks
          url={s.url}
          canShare={Boolean(s.shareUrl)}
          hasNewerDraft={s.shareHasNewerDraft}
          onShare={() => void s.openShareDialog()}
        />
        {restart && s.build?.status === 'succeeded' && !s.working && (
          <button type="button" className="button secondary" disabled={s.busy} onClick={restart}>
            Create another app
          </button>
        )}
        {restart && s.build?.status === 'cancelled' && (
          <button type="button" className="button secondary" disabled={s.busy} onClick={restart}>
            Create again
          </button>
        )}
        {s.active && ['failed', 'waiting_configuration'].includes(s.active.status) && (
          <button
            type="button"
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
      <AppActionModals
        ownerDid={owner}
        actions={s.actions}
        preview={s.previewTarget}
        onClosePreview={() => s.setPreview(false)}
        onCreated={s.handleEditCreated}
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
      (messageId
        ? job.appContext?.messageId === messageId
        : Boolean(originModule && job.appContext?.module === originModule)),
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
