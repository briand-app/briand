import { useEffect, useRef, useState } from 'react';
import type { AppArtifact, AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { backgroundApi, browserBackground } from '../background-client';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { browserData } from '../enbox-client';
import { jobPermission } from '../job-access';
import {
  appBuildSteps,
  describeVerification,
  extractJobVerification,
  extractPublicationState,
  jobStep,
} from '../job-progress';
import { errorText } from '../shared/ui';
import { useBackgroundJobs } from '../use-background-jobs';
import { refreshSharedApps, useSharedApps } from '../workspace-stores';
import { buildShareAppUrls, resolveShareableApp } from './ShareAppDialog';

export type JobViewProps = { owner: string; jobs: BackgroundJob[]; reload: () => void };

export function messageAppJobs(message: { appBuildJobIds?: unknown; appPublishJobIds?: unknown }): string[] {
  const refs = [message.appBuildJobIds, message.appPublishJobIds].flatMap(value => (Array.isArray(value) ? value : []));
  return [
    ...new Set(refs.filter((id): id is string => typeof id === 'string' && /^job-[a-zA-Z0-9_-]{1,100}$/.test(id))),
  ].slice(0, 8);
}

export function waitingReviewLabel(job: BackgroundJob): string {
  const result = isRecord(job.result) ? job.result : undefined;
  if (result && Array.isArray(result.sharingApprovals) && result.sharingApprovals.length > 0)
    return 'Sharing approval needed';
  if (result && Array.isArray(result.questions) && result.questions.length > 0) return 'A few quick questions';
  return 'Your input is needed';
}

export function stageText(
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

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
}

export function useAppBuildState({
  owner,
  jobId,
  jobs,
  reload,
  initialJob,
  onOpenInPane,
  onAppDeleted,
}: JobViewProps & {
  jobId: string;
  initialJob?: BackgroundJob;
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
  const appKey = appId ? `${owner}:${appId}` : undefined;
  const [deletedConfirmed, setDeletedConfirmed] = useState(false);
  const [verifiedAppKey, setVerifiedAppKey] = useState<string | undefined>(undefined);
  useEffect(() => {
    setDeletedConfirmed(false);
    setVerifiedAppKey(undefined);
  }, [owner, appId]);
  const liveAppRecord = appId ? sharedApps.apps.find(item => item.appId === appId) : undefined;
  const appsStateConfirmed = sharedApps.loaded && !sharedApps.accessRequired && !sharedApps.error;
  useEffect(() => {
    if (!appId || !appKey || !appsStateConfirmed) return;
    if (liveAppRecord) {
      setVerifiedAppKey(appKey);
      setDeletedConfirmed(false);
      return;
    }
    if (verifiedAppKey === appKey) {
      setDeletedConfirmed(true);
      return;
    }
    // Never latch deletedConfirmed / call onAppDeleted from a pre-build apps cache snapshot:
    // require a refreshSharedApps triggered AFTER this appId appeared to complete first.
    let active = true;
    void refreshSharedApps(owner, { markDirtyIfInFlight: true }).then(fresh => {
      if (!active || !fresh || fresh.ownerDid !== owner) return;
      if (fresh.accessRequired || fresh.error) return;
      setVerifiedAppKey(appKey);
      setDeletedConfirmed(!fresh.apps.some(item => item.appId === appId));
    });
    return () => {
      active = false;
    };
  }, [owner, appId, appKey, appsStateConfirmed, liveAppRecord, verifiedAppKey]);
  const confirmedDeleted = Boolean(
    appKey && verifiedAppKey === appKey && ((appsStateConfirmed && !liveAppRecord) || deletedConfirmed),
  );
  const confirmedUnpublished = Boolean(
    appsStateConfirmed &&
      liveAppRecord &&
      (!liveAppRecord.publishedVersion || !liveAppRecord.publishedUrl?.startsWith('https://')),
  );
  const url = (() => {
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
      const { app: current, error: shareError } = await resolveShareableApp(owner, appId);
      if (shareError) setError(shareError);
      setSharingVersion(current?.publishedVersion);
    } finally {
      checkingShareRef.current = false;
    }
  };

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
    void backgroundApi<AppArtifact>(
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

  const reloadAll = () => {
    reload();
    lookup.reload();
  };

  const action = async (work: () => Promise<unknown>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      await work();
      reloadAll();
    } catch (problem) {
      setError(errorText(problem));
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
  const versionIsPublished = Boolean(url && resolvedPublishedVersion === version);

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

  const handleEditCreated = (nextJob: BackgroundJob) => {
    setEditing(false);
    setActiveJobId(nextJob.id);
    setActiveInitial(nextJob);
    setSubmitted(undefined);
    reload();
  };

  return {
    build,
    publication,
    active,
    appId,
    version,
    name,
    description,
    editableApp,
    liveAppRecord,
    confirmedDeleted,
    confirmedUnpublished,
    url,
    shareUrl,
    shareHasNewerDraft,
    shareSupportsDemo,
    publicationHeld,
    verification,
    verificationBadge,
    permission,
    publishInProgress,
    working,
    heroPreview,
    status,
    buildMeta,
    question,
    decisionKey,
    showSteps,
    stepsList,
    versionIsPublished,
    preview,
    setPreview,
    reviewingHeldVersion,
    setReviewingHeldVersion,
    editing,
    setEditing,
    sharingVersion,
    setSharingVersion,
    busy,
    error: error || lookup.error,
    setError,
    action,
    publish,
    openPreview,
    openShareDialog,
    reloadAll,
    handleEditCreated,
  };
}
