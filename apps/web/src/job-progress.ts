import type { BackgroundJob } from '@briand/shared/background-jobs';

/**
 * What a running job is doing, in a few plain words. The server names each step as it starts
 * (`context.checkpoint(stage, …)`); this is the wording the owner sees for it. A stage without
 * an entry here shows the caller's general label instead, so new stages never leak as identifiers.
 */
const steps: Record<string, string> = {
  planning_app: 'Working out what to build',
  researching_sources: 'Looking for a data source',
  checking_sources: 'Checking a data source',
  repairing_app_plan: 'Rethinking the plan',
  needs_app_clarification: 'Waiting for your answers',
  module_changed: 'Catching up with a change to your data',
  app_specified: 'Writing the app',
  app_started: 'Writing the app',
  writing_app: 'Writing the app',
  source_generated: 'Checking that it works',
  checking_app: 'Checking that it works',
  reviewing_app_visuals: 'Checking how it looks',
  polishing_app_visuals: 'Polishing the layout',
  repairing_source: 'Fixing a problem it found',
  repairing_source_format: 'Fixing a problem it found',
  app_built: 'Saving your app',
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
  return base;
}

const APP_BUILD_STAGES = new Set([
  'app_specified',
  'app_started',
  'writing_app',
  'source_generated',
  'checking_app',
  'reviewing_app_visuals',
  'polishing_app_visuals',
  'repairing_source',
  'repairing_source_format',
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
