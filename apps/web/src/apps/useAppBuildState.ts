import { useEffect, useRef, useState } from 'react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { jobPermission } from '../job-access';
import { appBuildSteps, extractJobVerification, extractPublicationState, jobStep } from '../job-progress';
import { errorText } from '../shared/ui';
import { useBackgroundJobs } from '../use-background-jobs';
import { ensureFreshSharedApps, useSharedApps } from '../workspace-stores';
import { hasUnpublishedDraft, isShareableApp } from './ShareAppDialog';
import { assertOwnerDid, useAppActions } from './useAppActions';

export type JobViewProps = { owner: string; jobs: BackgroundJob[]; reload: () => void };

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
  const initialJobRef = useRef(initialJob);
  initialJobRef.current = initialJob;
  useEffect(() => {
    setActiveJobId(jobId);
    setActiveInitial(initialJobRef.current);
  }, [jobId]);
  useEffect(() => {
    if (initialJob && initialJob.id === activeJobId) {
      setActiveInitial(initialJob);
    }
  }, [initialJob, activeJobId]);

  const recent = jobs.find(job => job.id === activeJobId);
  const lookup = useBackgroundJobs(owner, !recent, activeJobId);
  const build = recent ?? lookup.jobs[0] ?? activeInitial;
  const [submitted, setSubmitted] = useState<BackgroundJob>();
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');

  const result = isRecord(build?.result) ? build.result : undefined;
  const app = isRecord(result?.app) ? result.app : undefined;
  const appId = typeof app?.appId === 'string' ? app.appId : undefined;
  const publication =
    build?.kind === 'apps.publish'
      ? build
      : (build?.publicationJob ??
        jobs.find(job => job.kind === 'apps.publish' && job.appContext?.buildJobId === activeJobId) ??
        submitted);
  const publicationResult = isRecord(publication?.result) ? publication.result : undefined;
  const deployment = isRecord(publicationResult?.publication) ? publicationResult.publication : undefined;
  const str = (record: Record<string, unknown> | undefined, key: string) =>
    typeof record?.[key] === 'string' && record[key] ? (record[key] as string) : undefined;
  const version =
    str(result, 'versionId') ??
    str(deployment, 'versionId') ??
    str(app, 'publishedVersion') ??
    str(app, 'currentVersion');
  const name = typeof app?.name === 'string' ? app.name : build?.progress?.appName || 'Your app';
  const moduleLabels = build?.progress?.moduleLabels;
  const description = typeof app?.description === 'string' ? app.description.trim() : '';
  const jobUrl =
    publication?.status === 'succeeded' && typeof deployment?.url === 'string' && deployment.url.startsWith('https://')
      ? deployment.url
      : undefined;

  // Observe SSE-backed owner-scoped apps store directly whenever this card identifies an app.
  const sharedApps = useSharedApps(owner, Boolean(appId));
  const liveAppRecord = appId ? sharedApps.apps.find(item => item.appId === appId) : undefined;
  const [verifiedFor, setVerifiedFor] = useState<{ appId: string; owner: string; minSeq: number } | null>(null);
  const liveAppRecordRef = useRef(liveAppRecord);
  liveAppRecordRef.current = liveAppRecord;
  const completedSeqRef = useRef(sharedApps.completedSeq);
  completedSeqRef.current = sharedApps.completedSeq;

  useEffect(() => {
    if (!appId || !owner) {
      setVerifiedFor(null);
      return;
    }
    if (liveAppRecordRef.current) {
      setVerifiedFor({ appId, owner, minSeq: completedSeqRef.current });
      return;
    }
    setVerifiedFor({ appId, owner, minSeq: ensureFreshSharedApps(owner) });
  }, [owner, appId]);

  const editableApp =
    liveAppRecord ??
    (app && isRecord(app.manifest) && Array.isArray(app.manifest.bindings)
      ? (app as unknown as PersonalApp)
      : undefined);
  const appsStateConfirmed = sharedApps.loaded && !sharedApps.accessRequired && !sharedApps.error;
  const appsFreshForApp = Boolean(
    appsStateConfirmed &&
      verifiedFor &&
      verifiedFor.appId === appId &&
      verifiedFor.owner === owner &&
      sharedApps.completedSeq >= verifiedFor.minSeq,
  );
  const confirmedDeleted = Boolean(appId && appsFreshForApp && !liveAppRecord);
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
  const shareUrl = appsStateConfirmed && isShareableApp(liveAppRecord) ? liveAppRecord.publishedUrl : undefined;
  const actions = useAppActions({
    ownerDid: owner,
    apps: sharedApps.apps,
    appsConfirmed: appsStateConfirmed,
    onError: setError,
  });

  const onAppDeletedRef = useRef(onAppDeleted);
  onAppDeletedRef.current = onAppDeleted;
  useEffect(() => {
    if (confirmedDeleted) {
      setPreview(false);
      actions.closeAll();
      if (appId) onAppDeletedRef.current?.(appId);
    }
  }, [confirmedDeleted, appId, actions.closeAll]);

  const openShareDialog = async () => {
    if (!appId) return;
    setError('');
    await actions.openShare(appId);
  };

  const openEditDialog = () => {
    if (editableApp) actions.openEdit(editableApp, build?.appContext);
  };

  const shareHasNewerDraft = hasUnpublishedDraft(liveAppRecord);
  const publicationState = extractPublicationState(build, publication);
  const verification = extractJobVerification(build);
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
      assertOwnerDid(owner);
      await work();
      reloadAll();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const publish = () =>
    action(async () => {
      if (!appId || !version) return;
      const job = await actions.publish({
        appId,
        versionId: version,
        appName: name,
        context: { buildJobId: activeJobId },
        requestId: `publish-app:${activeJobId}:${version}${publication?.status === 'cancelled' ? ':' + publication.id : ''}`,
      });
      setSubmitted(job);
    });

  const status = stageText(active, !!publication || waitingForPublish, url, {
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
    actions.closeEdit();
    setActiveJobId(nextJob.id);
    setActiveInitial(nextJob);
    setSubmitted(undefined);
    reload();
  };

  const previewTarget =
    preview && appId && version
      ? { appId, versionId: version, appName: name, publishedUrl: url, versionIsPublished }
      : undefined;

  return {
    build,
    publication,
    active,
    appId,
    version,
    name,
    description,
    editableApp,
    confirmedDeleted,
    confirmedUnpublished,
    url,
    shareUrl,
    shareHasNewerDraft,
    verification,
    permission,
    publishInProgress,
    working,
    status,
    buildMeta,
    question,
    decisionKey,
    showSteps,
    stepsList,
    previewTarget,
    setPreview,
    actions,
    openEditDialog,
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
