import { useEffect, useRef, useState } from 'react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { ActiveAppPane } from '../chat/ResponseDetails';
import { jobPermission } from '../job-access';
import { appBuildSteps, extractJobVerification, jobStep } from '../job-progress';
import { errorText } from '../shared/ui';
import { useBackgroundJobs } from '../use-background-jobs';
import { ensureFreshSharedApps, useSharedApps } from '../workspace-stores';
import { assertOwnerDid, useAppActions } from './useAppActions';

export type JobViewProps = { owner: string; jobs: BackgroundJob[]; reload: () => void };

export function messageAppJobs(message: { appBuildJobIds?: unknown }): string[] {
  const refs = Array.isArray(message.appBuildJobIds) ? message.appBuildJobIds : [];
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

function stageText(job: BackgroundJob | undefined, options?: { confirmedDeleted?: boolean }) {
  if (options?.confirmedDeleted) return 'App deleted';
  if (!job || job.status === 'running' || job.status === 'queued') {
    const step = jobStep(job);
    return step ? step + '…' : 'Building your app…';
  }
  if (job.status === 'cancelled') return 'Build cancelled';
  if (job.status === 'succeeded') return 'Preview ready';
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
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');

  const result = isRecord(build?.result) ? build.result : undefined;
  const app = isRecord(result?.app) ? result.app : undefined;
  const appId = typeof app?.appId === 'string' ? app.appId : undefined;
  const str = (record: Record<string, unknown> | undefined, key: string) =>
    typeof record?.[key] === 'string' && record[key] ? (record[key] as string) : undefined;
  const version = str(result, 'versionId') ?? str(app, 'currentVersion');
  const name = typeof app?.name === 'string' ? app.name : build?.progress?.appName || 'Your app';
  const moduleLabels = build?.progress?.moduleLabels;
  const description = typeof app?.description === 'string' ? app.description.trim() : '';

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
  const actions = useAppActions({ ownerDid: owner });

  const onAppDeletedRef = useRef(onAppDeleted);
  onAppDeletedRef.current = onAppDeleted;
  useEffect(() => {
    if (confirmedDeleted) {
      setPreview(false);
      actions.closeAll();
      if (appId) onAppDeletedRef.current?.(appId);
    }
  }, [confirmedDeleted, appId, actions.closeAll]);

  const openEditDialog = () => {
    if (editableApp) actions.openEdit(editableApp, build?.appContext);
  };

  const verification = extractJobVerification(build);
  const active = build;
  const permission = active && jobPermission(active);
  const working = !active || ['queued', 'running'].includes(active.status);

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

  const status = stageText(active, { confirmedDeleted });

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
  const stepsList = showSteps ? appBuildSteps(build) : [];

  const openPreview = () => {
    if (!appId || !version) return;
    if (onOpenInPane) {
      onOpenInPane({
        appId,
        versionId: version,
        name,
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
    reload();
  };

  const previewTarget = preview && appId && version ? { appId, versionId: version, appName: name } : undefined;

  return {
    build,
    active,
    appId,
    version,
    name,
    description,
    editableApp,
    confirmedDeleted,
    verification,
    permission,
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
    openPreview,
    reloadAll,
    handleEditCreated,
  };
}
