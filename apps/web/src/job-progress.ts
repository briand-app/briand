import type { AppVerificationSummary } from '@briand/shared/app-artifacts';
import type { AppPublicationState, BackgroundJob } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';

/**
 * What a running job is doing, in a few plain words. The server names each step as it starts
 * (`context.checkpoint(stage, …)`); this is the wording the owner sees for it. A stage without
 * an entry here shows the caller's general label instead, so new stages never leak as identifiers.
 */
const steps: Record<string, string> = {
  planning_app: 'Planning your app',
  researching_sources: 'Checking data sources',
  checking_sources: 'Checking data sources',
  repairing_app_plan: 'Refining the plan',
  needs_app_clarification: 'Waiting for your answers',
  module_changed: 'Catching up with a change to your data',
  app_specified: 'Writing the app',
  app_started: 'Writing the app',
  writing_app: 'Writing the app',
  source_generated: 'Testing your app',
  checking_app: 'Testing your app',
  verification_interrupted: 'Testing interrupted',
  reviewing_app_visuals: 'Reviewing visuals',
  polishing_app_visuals: 'Polishing the layout',
  repairing_source: 'Fixing a problem it found',
  repairing_source_format: 'Fixing a problem it found',
  saving_app: 'Saving your app',
  app_built: 'Saving your app',
  applying_steering: 'Applying your guidance',
  retrying: 'Retrying',
  interrupted: 'Resuming',
  publishing: 'Publishing',
  published: 'Publishing',
  refreshing_sources: 'Refreshing its data',
};

export function jobStep(job: Pick<BackgroundJob, 'status' | 'stage' | 'progress'> | undefined): string | undefined {
  if (job?.status !== 'running') return undefined;
  const base = steps[job.stage];
  if (!base) return undefined;
  if (job.stage === 'repairing_source' && typeof job.progress?.repairs === 'number' && job.progress.repairs > 0) {
    return `${base} (attempt ${job.progress.repairs} of ${job.progress.maxRepairs ?? 3})`;
  }
  if (job.stage === 'repairing_source_format' && typeof job.progress?.formatRepairs === 'number' && job.progress.formatRepairs > 0) {
    return `${base} (retry ${job.progress.formatRepairs} of ${job.progress.maxFormatRepairs ?? 2})`;
  }
  if (job.stage === 'polishing_app_visuals' && typeof job.progress?.visualRepairs === 'number' && job.progress.visualRepairs > 0) {
    return `${base} (pass ${job.progress.visualRepairs} of ${job.progress.maxVisualRepairs ?? 1})`;
  }
  return base;
}

export type AppBuildStepId =
  | 'plan'
  | 'questions'
  | 'sources'
  | 'write'
  | 'test'
  | 'repair'
  | 'visual'
  | 'save'
  | 'publish';

export interface AppBuildStepItem {
  id: AppBuildStepId;
  label: string;
  state: 'done' | 'current' | 'pending' | 'warning';
}

export function extractJobVerification(job: Pick<BackgroundJob, 'progress' | 'result'> | undefined): AppVerificationSummary | undefined {
  if (!job) return undefined;
  if (job.progress?.verification) return job.progress.verification;
  if (isRecord(job.result)) {
    if (isRecord(job.result.verification) && typeof job.result.verification.status === 'string') {
      return job.result.verification as unknown as AppVerificationSummary;
    }
    if (isRecord(job.result.app) && isRecord(job.result.app.verification) && typeof job.result.app.verification.status === 'string') {
      return job.result.app.verification as unknown as AppVerificationSummary;
    }
  }
  return undefined;
}

export function extractPublicationState(
  build: Pick<BackgroundJob, 'status' | 'progress' | 'result' | 'publicationJob'> | undefined,
  publication?: Pick<BackgroundJob, 'status'> | undefined,
): AppPublicationState {
  const pub = publication ?? build?.publicationJob;
  if (pub) {
    if (pub.status === 'succeeded') return 'published';
    if (pub.status === 'failed') return 'failed';
    if (pub.status === 'cancelled') return 'not_requested';
    return 'pending';
  }
  const fromProgress = build?.progress?.publicationState;
  if (fromProgress) return fromProgress;
  const result = isRecord(build?.result) ? build.result : undefined;
  if (
    result?.publicationState === 'not_requested' ||
    result?.publicationState === 'pending' ||
    result?.publicationState === 'held' ||
    result?.publicationState === 'published' ||
    result?.publicationState === 'failed'
  ) {
    return result.publicationState;
  }
  if (result?.publicationRequested === true) return 'pending';
  return 'not_requested';
}

export interface VerificationBadge {
  tone: 'ok' | 'warn' | 'error';
  label: string;
  detail?: string;
}

export function describeVerification(verification: AppVerificationSummary | undefined): VerificationBadge | undefined {
  if (!verification || verification.status === 'skipped') return undefined;
  if (verification.status === 'verified') {
    const requested = verification.requestedCheckIds.length;
    const passed = verification.passedCheckIds.length;
    const visualSuffix =
      verification.visualQaStatus === 'failed'
        ? ' · visual polish reverted to verified build'
        : verification.visualQaStatus === 'timeout'
          ? ' · visual review timed out'
          : verification.visualQaStatus === 'skipped'
            ? ' · visual review skipped'
            : '';
    return {
      tone: 'ok',
      label: requested > 0 ? `Verified (${passed}/${requested} checks)` : 'Verified preview',
      ...(visualSuffix ? { detail: `Core checks passed${visualSuffix}.` } : {}),
    };
  }
  if (verification.status === 'workflow_unverified') {
    return {
      tone: 'warn',
      label: 'Workflow not verified',
      detail: 'The preview rendered cleanly, but an automated workflow check could not match a control. Review the preview before publishing.',
    };
  }
  if (verification.status === 'unavailable') {
    return {
      tone: 'warn',
      label: verification.timedOut ? 'Verification timed out' : 'Verification interrupted',
      detail: verification.infrastructureError?.message || 'App verification could not complete. Retry to finish checking the existing build.',
    };
  }
  return {
    tone: 'error',
    label: 'Verification failed',
    detail: verification.failedChecks[0]?.summary || 'Automated checks found a problem with this build.',
  };
}

/**
 * Compute truthful build steps showing only stages that apply or actually ran.
 * Never implies optional steps (questions, sources, repairs, visual review, publication) ran.
 */
export function appBuildSteps(
  build: Pick<BackgroundJob, 'status' | 'stage' | 'progress' | 'result' | 'publicationJob'> | undefined,
  publication?: Pick<BackgroundJob, 'status' | 'stage'> | undefined,
): AppBuildStepItem[] {
  const stage = build?.stage ?? 'queued';
  const verification = extractJobVerification(build);
  const pub = publication ?? build?.publicationJob;
  const pubState = extractPublicationState(build, pub);
  const result = isRecord(build?.result) ? build.result : undefined;
  const appManifest = isRecord(result?.app) && isRecord(result.app.manifest) ? result.app.manifest : undefined;
  const usedSources =
    stage === 'researching_sources' ||
    stage === 'checking_sources' ||
    (Array.isArray(appManifest?.dataSources) && appManifest.dataSources.length > 0);
  const usedQuestions =
    build?.status === 'waiting_review' || stage === 'needs_app_clarification';
  const sourceRepairs = build?.progress?.repairs ?? 0;
  const formatRepairs = build?.progress?.formatRepairs ?? 0;
  const repairsCount = sourceRepairs + formatRepairs;
  const usedRepairs =
    repairsCount > 0 || stage === 'repairing_source' || stage === 'repairing_source_format';
  const formatOnlyRepair = stage === 'repairing_source_format' && sourceRepairs === 0;
  const visualQaStatus = verification?.visualQaStatus;
  const usedVisual =
    stage === 'reviewing_app_visuals' ||
    stage === 'polishing_app_visuals' ||
    (build?.progress?.visualRepairs ?? 0) > 0 ||
    (visualQaStatus !== undefined && visualQaStatus !== 'not_run' && visualQaStatus !== 'skipped');
  const includePublish = pub !== undefined || pubState === 'pending' || pubState === 'published' || pubState === 'failed';

  const repairItem = { id: 'repair' as const, label: repairsCount > 0 ? `Fixing (${repairsCount})` : 'Fixing' };
  const ordered: Array<{ id: AppBuildStepId; label: string }> = [
    { id: 'plan', label: 'Planning' },
    ...(usedQuestions ? [{ id: 'questions' as const, label: 'Questions' }] : []),
    ...(usedSources ? [{ id: 'sources' as const, label: 'Sources' }] : []),
    { id: 'write', label: 'Writing' },
    // Format repair happens before compilation/testing, so place it before Testing (never mark Testing done before it ran).
    ...(usedRepairs && formatOnlyRepair ? [repairItem] : []),
    { id: 'test', label: 'Testing your app' },
    ...(usedRepairs && !formatOnlyRepair ? [repairItem] : []),
    ...(usedVisual ? [{ id: 'visual' as const, label: 'Visual review' }] : []),
    { id: 'save', label: 'Saving' },
    ...(includePublish ? [{ id: 'publish' as const, label: 'Publishing' }] : []),
  ];

  const currentId = ((): AppBuildStepId | 'done' => {
    if (pub) {
      if (pub.status === 'succeeded') return 'done';
      return 'publish';
    }
    if (build?.status === 'succeeded') {
      return pubState === 'pending' ? 'publish' : 'done';
    }
    if (build?.status === 'waiting_review' || stage === 'needs_app_clarification') return 'questions';
    if (stage === 'researching_sources' || stage === 'checking_sources') return 'sources';
    if (stage === 'app_specified' || stage === 'app_started' || stage === 'writing_app') return 'write';
    if (stage === 'source_generated' || stage === 'checking_app' || stage === 'verification_interrupted') return 'test';
    if (stage === 'repairing_source' || stage === 'repairing_source_format') return 'repair';
    if (stage === 'reviewing_app_visuals' || stage === 'polishing_app_visuals') return 'visual';
    if (stage === 'saving_app' || stage === 'app_built') return 'save';
    if (stage === 'publishing' || stage === 'published') return 'publish';
    if (stage === 'retrying' || stage === 'interrupted') {
      if (usedRepairs) return 'repair';
      if (usedVisual) return 'visual';
      if (verification?.status === 'unavailable' || verification?.status === 'failed') return 'test';
      if (build?.progress?.moduleLabels?.length) return 'write';
    }
    return 'plan';
  })();

  const currentIndex = currentId === 'done' ? ordered.length : ordered.findIndex(item => item.id === currentId);
  return ordered.map((item, idx) => {
    if (currentId === 'done') {
      if (item.id === 'test' && verification?.status === 'workflow_unverified') {
        return { ...item, state: 'warning' };
      }
      if (item.id === 'visual' && (visualQaStatus === 'failed' || visualQaStatus === 'timeout' || visualQaStatus === 'skipped')) {
        return { ...item, state: 'warning' };
      }
      return { ...item, state: 'done' };
    }
    if (idx < currentIndex) {
      // During source/runtime repair — or a format repair following a failed source repair —
      // Testing failed and triggered the repair; never mark it green/done.
      if (item.id === 'test' && (stage === 'repairing_source' || (stage === 'repairing_source_format' && sourceRepairs > 0))) {
        return { ...item, state: 'warning' };
      }
      if (item.id === 'test' && verification?.status === 'workflow_unverified') {
        return { ...item, state: 'warning' };
      }
      if (item.id === 'visual' && (visualQaStatus === 'failed' || visualQaStatus === 'timeout' || visualQaStatus === 'skipped')) {
        return { ...item, state: 'warning' };
      }
      return { ...item, state: 'done' };
    }
    if (idx === currentIndex) {
      if (stage === 'verification_interrupted' || build?.status === 'failed') {
        return { ...item, state: 'warning' };
      }
      return { ...item, state: 'current' };
    }
    return { ...item, state: 'pending' };
  });
}

export function appLibraryStatus(app: PersonalApp, job: BackgroundJob | undefined): string {
  if (job?.status === 'failed') return 'Build needs attention';
  if (job?.status === 'cancelled') return 'Build cancelled';
  if (job?.status === 'waiting_review') return 'Needs your review';
  if (job?.status === 'waiting_permission') return 'Wallet access needed';
  if (job?.status === 'waiting_configuration') return 'Service setup needed';
  if (app.status === 'building' || (job && ['queued', 'running'].includes(job.status))) {
    const step = jobStep(job);
    return step ? `${step}…` : 'Building…';
  }
  if (app.status === 'failed') return 'Build needs attention';
  if (app.verification?.status === 'workflow_unverified') {
    return app.publishedVersion && app.publishedVersion !== app.currentVersion
      ? 'Update · workflow not verified'
      : 'Workflow not verified';
  }
  if (app.publishedVersion && app.publishedVersion !== app.currentVersion) return 'New preview';
  if (app.publishedUrl) return 'Published';
  return 'Preview ready';
}

const APP_BUILD_STAGES = new Set([
  'app_specified',
  'app_started',
  'writing_app',
  'source_generated',
  'checking_app',
  'verification_interrupted',
  'reviewing_app_visuals',
  'polishing_app_visuals',
  'repairing_source',
  'repairing_source_format',
  'saving_app',
  'app_built',
  'publishing',
  'published',
]);

export function appBuildPhase(
  job: Pick<BackgroundJob, 'status' | 'stage' | 'result'> | undefined,
): 'plan' | 'questions' | 'build' | 'ready' {
  if (job?.status === 'succeeded') return 'ready';
  if (job?.status === 'waiting_review' || job?.stage === 'needs_app_clarification') return 'questions';
  if (job?.stage && APP_BUILD_STAGES.has(job.stage)) return 'build';
  return 'plan';
}

/** A chat turn that is working on your request: saving records, thinking, or finishing up. */
const turnSteps: Record<string, string> = {
  queued: 'Starting workspace',
  preparing: 'Preparing request',
  conversation_saved: 'Preparing request',
  attachments_analyzed: 'Reviewing files',
  user_message_prepared: 'Preparing request',
  message_saved: 'Gathering context',
  saving_requested_records: 'Saving to Enbox',
  requested_records_saved: 'Saved',
  direct_request_completed: 'Saved',
  planning_turn: 'Drafting plan',
  plan_preview: 'Waiting for plan review',
  plan_approved: 'Starting plan',
  applying_steering: 'Applying your guidance',
  module_proposal_prepared: 'Preparing collection proposal',
  verifying_private_module: 'Checking your new collection',
  module_proposal_resumed: 'Preparing initial records',
  app_queued: 'Starting app',
  publication_queued: 'Starting app',
  answering: 'Thinking',
  answer_generated: 'Generating response',
  reply_prepared: 'Generating response',
  reply_saved: 'Generating response',
  conversation_updated: 'Generating response',
};
export function turnStep(job: Pick<BackgroundJob, 'status' | 'stage' | 'progress'>): string {
  if (job.status === 'queued') return 'Starting workspace';
  if (job.status !== 'running') return 'Thinking';
  return job.progress?.activity || turnSteps[job.stage] || 'Thinking';
}
