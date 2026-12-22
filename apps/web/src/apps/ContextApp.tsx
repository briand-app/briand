import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ExternalLink,
  LoaderCircle,
  MessageCircleQuestion,
  Pencil,
  QrCode,
  Share2,
  Sparkles,
} from 'lucide-react';
import type { AppArtifact, AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { AppBuildProposal, AppBuildQuestion, PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground, steerJob } from '../background-client';
import { browserData } from '../enbox-client';
import { approveJobAccess, cancelJob, jobPermission, needsRenewal, renewJobAccess } from '../job-access';
import { JobAccessCard, RenewAccessCard } from '../inbox/JobAccessCard';
import AppPreview from './AppPreview';
import AppCreator, { draftFromApp, type AppDraft } from './AppCreator';
import ShareAppDialog, { buildShareAppUrls } from './ShareAppDialog';
import { useBackgroundJobs } from '../use-background-jobs';
import {
  appBuildSteps,
  describeVerification,
  extractJobVerification,
  extractPublicationState,
  jobStep,
} from '../job-progress';
import { useAppAb } from '../app-ab';
import { refreshSharedApps, useSharedApps } from '../workspace-stores';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { Modal, errorText } from '../shared/ui';
import './apps.css';

type JobViewProps = { owner: string; jobs: BackgroundJob[]; reload: () => void };

export function messageAppJobs(message: { appBuildJobIds?: unknown; appPublishJobIds?: unknown }): string[] {
  const refs = [message.appBuildJobIds, message.appPublishJobIds].flatMap(value => (Array.isArray(value) ? value : []));
  return [
    ...new Set(refs.filter((id): id is string => typeof id === 'string' && /^job-[a-zA-Z0-9_-]{1,100}$/.test(id))),
  ].slice(0, 8);
}

function waitingReviewLabel(job: BackgroundJob): string {
  const result = isRecord(job.result) ? job.result : undefined;
  if (result && Array.isArray(result.sharingApprovals) && result.sharingApprovals.length > 0)
    return 'Sharing approval needed';
  if (result && Array.isArray(result.questions) && result.questions.length > 0) return 'A few quick questions';
  return 'Your input is needed';
}

function stageText(
  job: BackgroundJob | undefined,
  publishing: boolean,
  url?: string,
  options?: {
    publicationHeld?: boolean;
    verificationStatus?: string;
    confirmedDeleted?: boolean;
    confirmedUnpublished?: boolean;
  },
) {
  if (options?.confirmedDeleted) return 'App deleted';
  if (url) return 'Published';
  if (!job || job.status === 'running' || job.status === 'queued') {
    const step = jobStep(job);
    return step ? step + '…' : publishing ? 'Publishing…' : 'Building your app…';
  }
  if (job.status === 'cancelled') return publishing ? 'Publication cancelled' : 'Build cancelled';
  if (job.status === 'succeeded') {
    if (options?.publicationHeld) return 'Preview ready · publish held';
    if (options?.verificationStatus === 'workflow_unverified') return 'Preview ready · workflow not verified';
    if (options?.confirmedUnpublished) return 'Preview ready';
    return publishing ? 'Waiting for the publication link…' : 'Preview ready';
  }
  if (job.status === 'waiting_permission') return 'Wallet access needed';
  if (job.status === 'waiting_review') return waitingReviewLabel(job);
  return job.error?.message ?? 'This request needs attention.';
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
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
  const [activeJobId, setActiveJobId] = useState(jobId);
  const [activeInitial, setActiveInitial] = useState(initialJob);
  useEffect(() => {
    setActiveJobId(jobId);
    setActiveInitial(initialJob);
  }, [jobId, initialJob]);

  const recent = jobs.find(job => job.id === activeJobId);
  const lookup = useBackgroundJobs(owner, !recent, activeJobId);
  const build = recent ?? lookup.jobs[0] ?? activeInitial;
  const [submitted, setSubmitted] = useState<BackgroundJob>();
  const [preview, setPreview] = useState(false);
  const [reviewingHeldVersion, setReviewingHeldVersion] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [sharingVersion, setSharingVersion] = useState<string | undefined>(undefined);
  const checkingShareRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [steerDraft, setSteerDraft] = useState('');
  const [steeringBusy, setSteeringBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  const [heroPreview, setHeroPreview] = useState<AppPreviewScreenshot | undefined>(undefined);
  const result = isRecord(build?.result) ? build.result : undefined;
  const app = isRecord(result?.app) ? result.app : undefined;
  const appId = typeof app?.appId === 'string' ? app.appId : undefined;
  const version = typeof result?.versionId === 'string' ? result.versionId : undefined;
  const name = typeof app?.name === 'string' ? app.name : build?.progress?.appName || 'Your app';
  const moduleLabels = build?.progress?.moduleLabels;
  const description = typeof app?.description === 'string' ? app.description.trim() : '';
  const editableApp =
    app && isRecord(app.manifest) && Array.isArray(app.manifest.bindings) ? (app as unknown as PersonalApp) : undefined;
  const publication =
    build?.kind === 'apps.publish'
      ? build
      : (build?.publicationJob ??
        jobs.find(job => job.kind === 'apps.publish' && job.appContext?.buildJobId === activeJobId) ??
        submitted);
  const publicationResult = isRecord(publication?.result) ? publication.result : undefined;
  const deployment = isRecord(publicationResult?.publication) ? publicationResult.publication : undefined;
  const jobUrl =
    publication?.status === 'succeeded' && typeof deployment?.url === 'string' && deployment.url.startsWith('https://')
      ? deployment.url
      : undefined;
  // Observe the shared owner-scoped apps store whenever this card identifies an app (one shared
  // GET + SSE watcher across all mounted cards) so deleted drafts and published apps stay closed
  // across dialog closes, navigation, and reload.
  const sharedApps = useSharedApps(owner, Boolean(appId));
  const [deletedConfirmed, setDeletedConfirmed] = useState(false);
  useEffect(() => {
    setDeletedConfirmed(false);
  }, [owner, appId]);
  const liveAppRecord = appId ? sharedApps.apps.find(item => item.appId === appId) : undefined;
  const appsStateConfirmed = sharedApps.loaded && !sharedApps.accessRequired && !sharedApps.error;
  useEffect(() => {
    if (!appsStateConfirmed || !appId) return;
    setDeletedConfirmed(!liveAppRecord);
  }, [appsStateConfirmed, appId, liveAppRecord]);
  const confirmedDeleted = (appsStateConfirmed && !liveAppRecord) || deletedConfirmed;
  const confirmedUnpublished = Boolean(
    appsStateConfirmed &&
      liveAppRecord &&
      (!liveAppRecord.publishedVersion || !liveAppRecord.publishedUrl?.startsWith('https://')),
  );
  const openUrl = (() => {
    if (confirmedDeleted || confirmedUnpublished) return undefined;
    if (appsStateConfirmed && liveAppRecord?.publishedVersion && liveAppRecord.publishedUrl?.startsWith('https://')) {
      return liveAppRecord.publishedUrl;
    }
    if (sharedApps.error) return undefined;
    return jobUrl;
  })();
  const shareUrl = (() => {
    if (!appsStateConfirmed || !liveAppRecord) return undefined;
    if (!liveAppRecord.publishedVersion || !liveAppRecord.publishedUrl) return undefined;
    return buildShareAppUrls(liveAppRecord.publishedUrl)?.ownWalletUrl ? liveAppRecord.publishedUrl : undefined;
  })();
  useEffect(() => {
    if (!sharingVersion) return;
    if (!shareUrl || liveAppRecord?.publishedVersion !== sharingVersion) {
      setSharingVersion(undefined);
    }
  }, [sharingVersion, shareUrl, liveAppRecord?.publishedVersion]);
  const onAppDeletedRef = useRef(onAppDeleted);
  onAppDeletedRef.current = onAppDeleted;
  useEffect(() => {
    if (confirmedDeleted) {
      setPreview(false);
      setReviewingHeldVersion(undefined);
      setEditing(false);
      setSharingVersion(undefined);
      if (appId) onAppDeletedRef.current?.(appId);
      return;
    }
    if (
      reviewingHeldVersion &&
      appsStateConfirmed &&
      liveAppRecord?.currentVersion &&
      liveAppRecord.currentVersion !== reviewingHeldVersion
    ) {
      setReviewingHeldVersion(undefined);
    }
  }, [confirmedDeleted, appId, appsStateConfirmed, liveAppRecord?.currentVersion, reviewingHeldVersion]);
  const openShareDialog = async () => {
    if (!appId || checkingShareRef.current) return;
    checkingShareRef.current = true;
    setError('');
    try {
      const fresh = await refreshSharedApps(owner);
      if (!fresh || fresh.error || fresh.accessRequired) {
        setSharingVersion(undefined);
        if (fresh?.error) setError(fresh.error);
        return;
      }
      const current = fresh.apps.find(item => item.appId === appId);
      if (current?.publishedVersion && current.publishedUrl && buildShareAppUrls(current.publishedUrl)?.ownWalletUrl) {
        setSharingVersion(current.publishedVersion);
      } else {
        setSharingVersion(undefined);
      }
    } finally {
      checkingShareRef.current = false;
    }
  };
  const url = openUrl;
  const shareHasNewerDraft = Boolean(
    liveAppRecord?.publishedVersion &&
      liveAppRecord.currentVersion &&
      liveAppRecord.publishedVersion !== liveAppRecord.currentVersion,
  );
  const shareSupportsDemo = (liveAppRecord?.manifest.runtimeVersion ?? editableApp?.manifest.runtimeVersion ?? 1) >= 1;
  const publicationState = extractPublicationState(build, publication);
  const publicationHeld = publicationState === 'held' && !publication;
  const verification = extractJobVerification(build);
  const verificationBadge = describeVerification(verification);
  const active = publication ?? build;
  const permission = active && jobPermission(active);
  const waitingForPublish = build?.status === 'succeeded' && publicationState === 'pending' && !publication;
  const publishInProgress = Boolean(
    waitingForPublish ||
      (publication &&
        ['queued', 'running', 'waiting_permission', 'waiting_review', 'waiting_configuration'].includes(
          publication.status,
        )),
  );
  const working = !active || ['queued', 'running'].includes(active.status) || waitingForPublish;

  useEffect(() => {
    if (!appId || !version) {
      setHeroPreview(undefined);
      return;
    }
    let activeFetch = true;
    void backgroundApi<Omit<AppArtifact, 'sourceArchive'>>(
      `/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(version)}/artifact?preview=1`,
    )
      .then(artifact => {
        if (!activeFetch) return;
        const shots = Array.isArray(artifact.previews) ? artifact.previews : [];
        const preferred = shots.find(s => s.id === 'desktop-overview') ?? shots[0];
        setHeroPreview(preferred);
      })
      .catch(() => {
        if (activeFetch) setHeroPreview(undefined);
      });
    return () => {
      activeFetch = false;
    };
  }, [appId, version]);

  const action = async (work: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      await work();
      reload();
      lookup.reload();
    } catch (error) {
      setError(errorText(error));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  useEffect(() => {
    setReviewingHeldVersion(undefined);
  }, [appId, version]);

  const publish = (acknowledgeUnverifiedVersionId?: string) =>
    action(async () => {
      if (!appId || !version) return;
      if (verification?.status === 'workflow_unverified' && acknowledgeUnverifiedVersionId !== version) {
        setReviewingHeldVersion(version);
        return;
      }
      await browserBackground.ensureReady([APPS_PROTOCOL_URI], 'write');
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      const job = await browserBackground.submit(
        'apps.publish',
        {
          appId,
          versionId: version,
          ...(acknowledgeUnverifiedVersionId ? { acknowledgeUnverifiedVersionId } : {}),
          context: { buildJobId: activeJobId },
        },
        `publish-app:${activeJobId}:${version}${publication?.status === 'cancelled' ? ':' + publication.id : ''}`,
      );
      setReviewingHeldVersion(undefined);
      setSubmitted(job);
    });
  const status = stageText(active, !!publication || waitingForPublish, url, {
    publicationHeld,
    verificationStatus: verification?.status,
    confirmedDeleted,
    confirmedUnpublished,
  });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isRunning = active?.status === 'running';
  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [isRunning]);
  const startedMs = active?.createdAt ? Date.parse(active.createdAt) : Number.NaN;
  const elapsedMs = isRunning && Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
  const metaParts: string[] = [];
  if (moduleLabels?.length && !description) metaParts.push(moduleLabels.join(' · '));
  if (isRunning && elapsedMs >= 5_000 && elapsedMs < 12 * 3_600_000)
    metaParts.push(`Elapsed ${formatElapsed(elapsedMs)}`);
  if (isRunning && active && active.attempts > 1) metaParts.push(`Attempt ${active.attempts} of ${active.maxAttempts}`);
  const buildMeta = metaParts.join(' · ');
  const ab = useAppAb();
  const buildModels =
    isRecord(result?.buildModels) &&
    typeof result.buildModels.appPlanning === 'string' &&
    typeof result.buildModels.appCode === 'string'
      ? (result.buildModels as { appPlanning: string; appCode: string })
      : undefined;
  const resultVariantId = typeof result?.modelVariant === 'string' ? result.modelVariant : undefined;
  const variantLabel = resultVariantId
    ? (ab.variants.find(v => v.id === resultVariantId)?.label ?? resultVariantId)
    : 'Server default';
  const question =
    active?.status === 'waiting_review' && isRecord(active.result) && typeof active.result.question === 'string'
      ? active.result.question
      : undefined;
  const decisionKey =
    question &&
    JSON.stringify([
      active?.id,
      question,
      isRecord(active?.result) && active.result.questions,
      isRecord(active?.result) && active.result.sharingApprovals,
    ]);
  const showSteps = active && ['queued', 'running', 'waiting_review'].includes(active.status);
  const stepsList = showSteps ? appBuildSteps(build, publication) : [];
  const resolvedPublishedVersion =
    liveAppRecord?.publishedVersion ??
    (typeof deployment?.versionId === 'string' ? deployment.versionId : url ? version : undefined);
  const openPreview = () => {
    if (!appId || !version) return;
    if (onOpenInPane) {
      onOpenInPane({
        appId,
        versionId: version,
        name,
        publishedUrl: url,
        publishedVersion: resolvedPublishedVersion,
        buildJobId: build?.kind === 'apps.build' ? build.id : build?.appContext?.buildJobId,
        editableApp,
        openedAt: new Date().toISOString(),
      });
      return;
    }
    setPreview(true);
  };
  const versionIsPublished = Boolean(url && resolvedPublishedVersion === version);
  if (build && build.kind !== 'apps.build' && build.kind !== 'apps.publish')
    return <p role="alert">This request is unavailable.</p>;
  return (
    <article className="context-app-card" aria-label="App build">
      <header>
        {working ? <LoaderCircle className="spin" size={18} /> : <Sparkles size={18} />}
        <strong>{name}</strong>
        <span role="status">{status}</span>
      </header>
      {showSteps && (
        <ol className="app-build-steps" aria-label="App build progress">
          {stepsList.map((step, index) => {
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
      {buildMeta && <p className="app-build-meta">{buildMeta}</p>}
      {description && <p className="field-hint">{description}</p>}
      {verificationBadge && !working && (
        <div
          className={`app-verification-note is-${verificationBadge.tone}`}
          role={verificationBadge.tone === 'error' ? 'alert' : 'status'}
        >
          <span className="app-verification-pill">{verificationBadge.label}</span>
          {publicationHeld && <span>Automatic publishing was held so you can inspect the preview first.</span>}
          {!publicationHeld && verificationBadge.detail && <span>{verificationBadge.detail}</span>}
        </div>
      )}
      {heroPreview && appId && version && !confirmedDeleted && (
        <div className="app-card-preview-strip">
          <button
            type="button"
            className="app-card-preview-thumb"
            onClick={openPreview}
            aria-label={`Preview ${name} (sample data)`}
          >
            <img src={`data:${heroPreview.mimeType};base64,${heroPreview.data}`} alt={heroPreview.caption} />
            <span className="app-card-preview-badge">Sample data</span>
          </button>
        </div>
      )}
      {ab.enabled && buildModels && (
        <p className="field-hint">
          A/B: {variantLabel} ({buildModels.appPlanning} / {buildModels.appCode})
        </p>
      )}
      {error || lookup.error ? (
        <p role="alert" className="background-error">
          {error || lookup.error}
        </p>
      ) : null}
      {permission && active && (
        <JobAccessCard
          permission={permission}
          busy={busy}
          onApprove={() => void action(() => approveJobAccess(active))}
          onDecline={() => void action(() => cancelJob(active.id))}
        />
      )}
      {!permission && active && needsRenewal(active) && (
        <RenewAccessCard
          title={name}
          busy={busy}
          onRenew={() => void action(() => renewJobAccess(active))}
          onCancel={() => void action(() => cancelJob(active.id))}
        />
      )}
      {question && active && (
        <AppDecision
          key={decisionKey}
          job={active}
          question={question}
          busy={busy}
          onAnswer={(answer, approveSharing) =>
            void action(() =>
              backgroundApi(`/jobs/${encodeURIComponent(active.id)}/answer`, {
                method: 'POST',
                body: JSON.stringify({ answer, approveSharing }),
              }),
            )
          }
        />
      )}
      {active &&
        active.kind === 'apps.build' &&
        ['queued', 'running'].includes(active.status) &&
        !permission &&
        !needsRenewal(active) && (
          <div className="app-steer-box">
            {active.progress?.steerings && active.progress.steerings.length > 0 && (
              <div className="steering-pills">
                {active.progress.steerings.map(note => (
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
                setError('');
                void steerJob(active.id, trimmed)
                  .then(() => {
                    setSteerDraft('');
                    reload();
                    lookup.reload();
                  })
                  .catch(err => setError(errorText(err)))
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
        )}
      <div className="app-card-actions">
        {active && ['queued', 'running'].includes(active.status) && !permission && !needsRenewal(active) && (
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void action(() => cancelJob(active.id))}
          >
            Cancel
          </button>
        )}
        {appId && version && !confirmedDeleted && (
          <button className={publicationHeld ? 'button primary' : 'button secondary'} onClick={openPreview}>
            {onOpenInPane && url ? 'Open beside chat' : 'Preview app'}
          </button>
        )}
        {editableApp && version && !working && !confirmedDeleted && (
          <button type="button" className="button secondary" disabled={busy} onClick={() => setEditing(true)}>
            <Pencil size={14} /> Edit app
          </button>
        )}
        {appId &&
          version &&
          !confirmedDeleted &&
          !working &&
          !publishInProgress &&
          (!publication || publication.status === 'cancelled' || confirmedUnpublished) &&
          verification?.status !== 'failed' &&
          verification?.status !== 'unavailable' && (
            <button
              className={
                publicationHeld || verification?.status === 'workflow_unverified'
                  ? 'button secondary'
                  : 'button primary'
              }
              disabled={busy}
              onClick={() => {
                if (verification?.status === 'workflow_unverified') setReviewingHeldVersion(version);
                else void publish();
              }}
            >
              {busy
                ? 'Publishing…'
                : publicationHeld || verification?.status === 'workflow_unverified'
                  ? 'Publish after review'
                  : 'Publish app'}
            </button>
          )}
        {url && (
          <a className="button primary" href={url} target="_blank" rel="noopener noreferrer">
            Open app <ExternalLink size={14} />
          </a>
        )}
        {shareUrl && (
          <button type="button" className="button secondary" onClick={() => void openShareDialog()}>
            <QrCode size={14} aria-hidden="true" /> {shareHasNewerDraft ? 'Share published version' : 'Share app'}
          </button>
        )}
        {restart && build?.status === 'succeeded' && !working && (
          <button type="button" className="button secondary" disabled={busy} onClick={restart}>
            Create another app
          </button>
        )}
        {restart && build?.status === 'cancelled' && (
          <button className="button secondary" disabled={busy} onClick={restart}>
            Create again
          </button>
        )}
        {active && ['failed', 'waiting_configuration'].includes(active.status) && (
          <button
            className="button secondary"
            disabled={busy}
            onClick={() =>
              void action(() => backgroundApi(`/jobs/${encodeURIComponent(active.id)}/retry`, { method: 'POST' }))
            }
          >
            Retry
          </button>
        )}
      </div>
      {preview && appId && version && (
        <Modal
          workspace
          title={name}
          className="app-preview-modal"
          closeLabel="Close preview"
          onClose={() => setPreview(false)}
        >
          <AppPreview
            appId={appId}
            versionId={version}
            appName={name}
            publishedUrl={url}
            versionIsPublished={versionIsPublished}
          />
        </Modal>
      )}
      {reviewingHeldVersion && appId && version === reviewingHeldVersion && (
        <Modal
          workspace
          title={`Review ${name} before publishing`}
          subtitle="Automated workflow verification could not match a control. Inspect the sample preview before publishing this version."
          className="app-preview-modal"
          closeLabel="Cancel publish review"
          closeDisabled={busy}
          onClose={() => setReviewingHeldVersion(undefined)}
        >
          {verification?.failedChecks.length ? (
            <div className="app-verification-note is-warn" role="status">
              <span className="app-verification-pill">Workflow not verified</span>
              <span>{verification.failedChecks[0]!.summary}</span>
            </div>
          ) : null}
          <AppPreview
            appId={appId}
            versionId={version}
            appName={name}
            publishedUrl={url}
            versionIsPublished={versionIsPublished}
          />
          <div className="app-card-actions" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => setReviewingHeldVersion(undefined)}
            >
              Cancel
            </button>
            <button type="button" className="button primary" disabled={busy} onClick={() => void publish(version)}>
              Confirm &amp; publish this version
            </button>
          </div>
        </Modal>
      )}
      {sharingVersion && shareUrl && liveAppRecord?.publishedVersion === sharingVersion && (
        <ShareAppDialog
          ownerDid={owner}
          appName={liveAppRecord?.name ?? name}
          publishedUrl={shareUrl}
          supportsDemo={shareSupportsDemo}
          hasNewerDraft={shareHasNewerDraft}
          onClose={() => setSharingVersion(undefined)}
        />
      )}
      {editing && editableApp && (
        <AppCreator
          owner={owner}
          draft={draftFromApp(editableApp)}
          context={build?.appContext}
          onClose={() => setEditing(false)}
          onCreated={nextJob => {
            setEditing(false);
            setActiveJobId(nextJob.id);
            setActiveInitial(nextJob);
            setSubmitted(undefined);
            reload();
          }}
        />
      )}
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
      .then(id => {
        if (current) setStoredId(id);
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
          intentKey={
            effectiveDraft.suggestionId ? `suggested-app:${effectiveDraft.suggestionId}` : id ? key + ':' + id : key
          }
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

type Sharing = { field: string; collection: string; host: string; url?: string; purpose?: string };

function parseProposal(raw: unknown): AppBuildProposal | undefined {
  if (!isRecord(raw) || typeof raw.summary !== 'string' || !raw.summary.trim()) return undefined;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined;
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;
  return { ...(name ? { name } : {}), summary: raw.summary.trim(), ...(highlights?.length ? { highlights } : {}) };
}

function parseQuestions(raw: unknown): AppBuildQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is AppBuildQuestion =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      typeof item.prompt === 'string' &&
      ['single', 'multi', 'text'].includes(String(item.kind)),
  );
}

/**
 * What the app builder needs from the owner: consent to share a field with an outside
 * service (two buttons, with exactly what would leave the wallet), structured post-analysis
 * choices, or the answer to a single question.
 */
function AppDecision({
  job,
  question,
  busy,
  onAnswer,
}: {
  job: BackgroundJob;
  question: string;
  busy: boolean;
  onAnswer(answer: string, approveSharing: boolean): void;
}) {
  const [answer, setAnswer] = useState('');
  const [other, setOther] = useState(false);
  const result = isRecord(job.result) ? job.result : {};
  const consent = Array.isArray(result.sharingApprovals) && result.sharingApprovals.length > 0;
  const sharing = (Array.isArray(result.sharing) ? result.sharing : []).filter(
    (item): item is Sharing => isRecord(item) && typeof item.field === 'string' && typeof item.host === 'string',
  );
  const proposal = parseProposal(result.proposal);
  const structuredQuestions = parseQuestions(result.questions);

  const [singleChoices, setSingleChoices] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const q of structuredQuestions) {
      if (q.kind === 'single' && q.options?.length) {
        const rec = q.options.find(opt => opt.recommended);
        if (rec) initial[q.id] = rec.label;
      }
    }
    return initial;
  });
  const [multiChoices, setMultiChoices] = useState<Record<string, string[]>>(() => {
    const initial: Record<string, string[]> = {};
    for (const q of structuredQuestions) {
      if (q.kind === 'multi' && q.options?.length) {
        const recs = q.options.filter(opt => opt.recommended).map(opt => opt.label);
        if (recs.length) initial[q.id] = recs;
      }
    }
    return initial;
  });
  const [customAnswers, setCustomAnswers] = useState<Record<string, string>>({});
  const [extraNote, setExtraNote] = useState('');
  const [step, setStep] = useState(0);
  const [showHighlights, setShowHighlights] = useState(false);
  const [showCustomFor, setShowCustomFor] = useState<Record<string, boolean>>({});
  const [showExtraNote, setShowExtraNote] = useState(false);

  const typed = (
    <form
      className="app-decision-answer"
      onSubmit={event => {
        event.preventDefault();
        if (answer.trim()) onAnswer(answer.trim(), false);
      }}
    >
      <textarea
        value={answer}
        onChange={event => setAnswer(event.target.value)}
        maxLength={4000}
        rows={2}
        aria-label={consent ? 'Another approach' : question}
        placeholder={consent ? 'For example: skip live prices and just list my stocks.' : 'Your answer'}
      />
      <button className="button secondary" disabled={busy || !answer.trim()}>
        Continue build <ArrowRight size={14} />
      </button>
    </form>
  );

  if (consent) {
    const hosts = [...new Set(sharing.map(item => item.host))];
    return (
      <section className="app-decision is-consent" aria-label="Sharing decision">
        <h4>
          <Share2 size={16} aria-hidden="true" />
          {hosts.length ? `Share with ${new Intl.ListFormat('en').format(hosts)}?` : 'Share with an outside service?'}
        </h4>
        {sharing.length ? (
          <>
            <p>
              To work, this app would send these details to an outside service. Other collections won’t be sent to it.
            </p>
            <ul>
              {sharing.map(item => (
                <li key={item.field + item.host} className="sharing-row">
                  <div className="sharing-row-main">
                    <strong>{item.field[0].toUpperCase() + item.field.slice(1)}</strong> from {item.collection}
                    <ArrowRight size={13} aria-hidden="true" />
                    <span className="sharing-host">{item.host}</span>
                    {item.url && item.url !== item.host && <code className="sharing-url">{item.url}</code>}
                  </div>
                  {item.purpose && <div className="sharing-purpose">Used for: {item.purpose}</div>}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>{question}</p>
        )}
        <div className="app-decision-actions">
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => onAnswer('Allow sharing.', true)}
          >
            Allow
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => onAnswer('Keep that information in my Enbox Node and build without that service.', false)}
          >
            Keep it private
          </button>
          {!other && (
            <button type="button" className="text-button" disabled={busy} onClick={() => setOther(true)}>
              Suggest another approach
            </button>
          )}
        </div>
        {other && typed}
      </section>
    );
  }

  if (structuredQuestions.length > 0) {
    const total = structuredQuestions.length;
    const safeStep = Math.min(step, total - 1);
    const current = structuredQuestions[safeStep]!;
    const isLast = safeStep >= total - 1;
    const answerBlocks = structuredQuestions.flatMap(q => {
      const custom = (customAnswers[q.id] ?? '').trim();
      let chosen = '';
      if (q.kind === 'single') {
        const picked = singleChoices[q.id]?.trim();
        chosen = picked && custom ? `${picked} (${custom})` : picked || custom;
      } else if (q.kind === 'multi') {
        const picked = multiChoices[q.id] ?? [];
        const parts = [...picked, ...(custom ? [custom] : [])];
        chosen = parts.join(', ');
      } else {
        chosen = custom;
      }
      return chosen ? [`Q: ${q.prompt}\nA: ${chosen}`] : [];
    });
    const note = extraNote.trim();
    const formatted = [...answerBlocks, ...(note ? [`Additional notes: ${note}`] : [])].join('\n\n').slice(0, 4000);
    const customVisible = current.kind === 'text' || showCustomFor[current.id] || Boolean(customAnswers[current.id]);
    const noteVisible = showExtraNote || Boolean(extraNote);

    return (
      <section className="app-decision is-questions" aria-label="App planning questions">
        {proposal && (
          <div className="app-proposal-banner">
            <div className="app-proposal-head">
              <strong>
                <Sparkles size={14} aria-hidden="true" /> {proposal.name ? `Plan: ${proposal.name}` : 'Briand’s plan'}
              </strong>
              {proposal.highlights && proposal.highlights.length > 0 && (
                <button
                  type="button"
                  className="text-button"
                  aria-expanded={showHighlights}
                  onClick={() => setShowHighlights(v => !v)}
                >
                  {showHighlights ? 'Hide details' : 'Details'}
                </button>
              )}
            </div>
            <p>{proposal.summary}</p>
            {showHighlights && proposal.highlights && proposal.highlights.length > 0 && (
              <ul className="app-proposal-highlights">
                {proposal.highlights.map(item => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="app-question-stepper-head">
          <h4>
            <MessageCircleQuestion size={16} aria-hidden="true" />
            {total > 1 ? `Question ${safeStep + 1} of ${total}` : 'Quick question'}
          </h4>
          {total > 1 && (
            <div className="app-question-dots" aria-hidden="true">
              {structuredQuestions.map((q, idx) => (
                <span key={q.id} className={idx === safeStep ? 'is-current' : idx < safeStep ? 'is-done' : ''} />
              ))}
            </div>
          )}
        </div>
        <form
          className="app-question-list"
          onSubmit={event => {
            event.preventDefault();
            if (!isLast) {
              setStep(s => Math.min(total - 1, s + 1));
              return;
            }
            if (formatted) onAnswer(formatted, false);
          }}
        >
          <fieldset key={current.id} className="app-question-group">
            <legend>{current.prompt}</legend>
            {current.kind !== 'text' && current.options && current.options.length > 0 && (
              <div className="app-question-options">
                {current.options.map(option => {
                  const isSelected =
                    current.kind === 'single'
                      ? singleChoices[current.id] === option.label
                      : (multiChoices[current.id] ?? []).includes(option.label);
                  return (
                    <button
                      key={option.label}
                      type="button"
                      className="app-question-option"
                      aria-pressed={isSelected}
                      disabled={busy}
                      onClick={() => {
                        if (current.kind === 'single') {
                          setSingleChoices(cur => ({
                            ...cur,
                            [current.id]: cur[current.id] === option.label ? '' : option.label,
                          }));
                        } else {
                          setMultiChoices(cur => {
                            const existing = cur[current.id] ?? [];
                            return {
                              ...cur,
                              [current.id]: existing.includes(option.label)
                                ? existing.filter(x => x !== option.label)
                                : [...existing, option.label],
                            };
                          });
                        }
                      }}
                    >
                      <span
                        className={`app-option-indicator${current.kind === 'multi' ? ' is-multi' : ''}`}
                        aria-hidden="true"
                      >
                        {isSelected && <Check size={12} />}
                      </span>
                      <span className="app-option-copy">
                        <span className="app-option-title">
                          <strong>{option.label}</strong>
                          {option.recommended && <em className="app-recommended-badge">Recommended</em>}
                        </span>
                        {option.detail && <small>{option.detail}</small>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {current.allowCustom !== false &&
              (customVisible ? (
                <input
                  type="text"
                  className="app-question-custom"
                  disabled={busy}
                  maxLength={500}
                  aria-label={current.kind === 'text' ? current.prompt : `${current.prompt} — custom preference`}
                  value={customAnswers[current.id] ?? ''}
                  onChange={event => setCustomAnswers(cur => ({ ...cur, [current.id]: event.target.value }))}
                  placeholder={
                    current.placeholder || (current.kind === 'text' ? 'Your answer' : 'Or type your own preference…')
                  }
                />
              ) : (
                <button
                  type="button"
                  className="text-button app-question-other"
                  disabled={busy}
                  onClick={() => setShowCustomFor(cur => ({ ...cur, [current.id]: true }))}
                >
                  Other…
                </button>
              ))}
          </fieldset>
          {isLast &&
            (noteVisible ? (
              <label className="app-question-extra">
                Anything else to add? (optional)
                <textarea
                  rows={2}
                  maxLength={1000}
                  disabled={busy}
                  value={extraNote}
                  onChange={event => setExtraNote(event.target.value)}
                  placeholder="Any extra behavior or preferences…"
                />
              </label>
            ) : (
              <button
                type="button"
                className="text-button app-question-other"
                disabled={busy}
                onClick={() => setShowExtraNote(true)}
              >
                Add a note
              </button>
            ))}
          <div className="app-decision-actions">
            {safeStep > 0 && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => setStep(s => Math.max(0, s - 1))}
              >
                Back
              </button>
            )}
            {!isLast ? (
              <button
                key="step-next"
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => setStep(s => Math.min(total - 1, s + 1))}
              >
                Next <ArrowRight size={14} />
              </button>
            ) : (
              <button key="step-submit" type="submit" className="button primary" disabled={busy || !formatted}>
                Build with these choices <ArrowRight size={14} />
              </button>
            )}
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => onAnswer(formatted || 'Use your best judgement and build it.', false)}
            >
              {safeStep > 0 && formatted ? 'Skip rest & build' : 'Skip & decide for me'}
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <section className="app-decision" aria-label="App question">
      <h4>
        <MessageCircleQuestion size={16} aria-hidden="true" />
        One question before building
      </h4>
      <p>{question}</p>
      {typed}
      <button
        type="button"
        className="text-button"
        disabled={busy}
        onClick={() => onAnswer('Use your best judgement and build it.', false)}
      >
        Decide for me
      </button>
    </section>
  );
}
