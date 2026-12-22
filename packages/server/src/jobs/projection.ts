import { sanitizeAppVerificationSummary } from '@briand/shared/app-artifacts';
import type { AppPublicationState, BackgroundJob, TurnPlanPreview } from '@briand/shared/background-jobs';
import { sanitizeWebSources } from '@briand/shared/web-sources';
import { listJobSteerings } from './decisions.js';
import { iso, type JobLedgerContext, type JobRow } from './types.js';

export function projectPublicJob(ctx: JobLedgerContext, row: JobRow): BackgroundJob {
  const payload = ctx.unseal(row.owner_did, row.id, 'payload', row.payload);
  const checkpoint =
    row.kind === 'assistant.turn' && row.checkpoint
      ? ctx.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint)
      : undefined;
  const appCheckpoint =
    row.kind === 'apps.build' && row.checkpoint && row.stage !== 'forgotten'
      ? (ctx.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint) as
          | {
              sourceRepairs?: unknown;
              repairs?: unknown;
              formatRepairs?: unknown;
              visualRepairs?: unknown;
              moduleLabels?: unknown;
              manifest?: { name?: unknown };
              verification?: unknown;
            }
          | undefined)
      : undefined;
  const rawSourceRepairs =
    typeof appCheckpoint?.sourceRepairs === 'number'
      ? appCheckpoint.sourceRepairs
      : typeof appCheckpoint?.repairs === 'number'
        ? appCheckpoint.repairs
        : undefined;
  const appRepairs = rawSourceRepairs !== undefined && rawSourceRepairs > 0 ? Math.floor(rawSourceRepairs) : undefined;
  const appFormatRepairs =
    typeof appCheckpoint?.formatRepairs === 'number' && appCheckpoint.formatRepairs > 0
      ? Math.floor(appCheckpoint.formatRepairs)
      : undefined;
  const appVisualRepairs =
    typeof appCheckpoint?.visualRepairs === 'number' && appCheckpoint.visualRepairs > 0
      ? Math.floor(appCheckpoint.visualRepairs)
      : undefined;
  const appName =
    typeof appCheckpoint?.manifest?.name === 'string' && appCheckpoint.manifest.name.trim()
      ? appCheckpoint.manifest.name.trim().slice(0, 80)
      : undefined;
  const moduleLabels = Array.isArray(appCheckpoint?.moduleLabels)
    ? appCheckpoint.moduleLabels
        .filter((label): label is string => typeof label === 'string' && label.trim().length > 0)
        .map(label => label.trim().slice(0, 60))
        .slice(0, 12)
    : undefined;
  const checkpointVerification = sanitizeAppVerificationSummary(appCheckpoint?.verification);
  const failedTurnInput =
    row.kind === 'assistant.turn' &&
    row.stage !== 'forgotten' &&
    ['failed', 'waiting_configuration'].includes(row.status) &&
    payload.input &&
    typeof payload.input === 'object'
      ? (payload.input as { conversationId?: unknown; text?: unknown })
      : undefined;
  const conversationProgress = checkpoint?.conversation?.id
    ? { ...checkpoint.conversation.data, id: checkpoint.conversation.id }
    : typeof failedTurnInput?.conversationId === 'string' && failedTurnInput.conversationId
      ? { id: failedTurnInput.conversationId }
      : undefined;
  const userMessageProgress = checkpoint?.userMessage?.id
    ? { ...checkpoint.userMessage.data, id: checkpoint.userMessage.id }
    : typeof failedTurnInput?.text === 'string' && failedTurnInput.text.trim()
      ? {
          id: `pending-${row.id}`,
          logicalId: `${row.id}-user`,
          role: 'user',
          content: failedTurnInput.text,
          createdAt: iso(row.created_at),
        }
      : undefined;
  const result = ctx.unseal(row.owner_did, row.id, 'result', row.result);
  let publicationJob: BackgroundJob | undefined;
  let publicationState: AppPublicationState | undefined;
  if (row.kind === 'apps.build' && row.status === 'succeeded' && result?.app) {
    const publication =
      ctx.db
        .prepare(
          "SELECT * FROM background_jobs WHERE owner_did=? AND parent_job_id=? AND kind='apps.publish' ORDER BY created_at DESC,rowid DESC LIMIT 1",
        )
        .get(row.owner_did, row.id) ??
      (payload.input?.publish
        ? ctx.db
            .prepare("SELECT * FROM background_jobs WHERE owner_did=? AND idempotency_key=? AND kind='apps.publish'")
            .get(row.owner_did, `publish:${row.id}`)
        : undefined);
    if (publication) publicationJob = projectPublicJob(ctx, publication as JobRow);
    const held = result.publicationState === 'held' && !publication;
    if (publication) {
      publicationState =
        publicationJob!.status === 'succeeded'
          ? 'published'
          : publicationJob!.status === 'failed'
            ? 'failed'
            : publicationJob!.status === 'cancelled'
              ? 'not_requested'
              : 'pending';
      result.publicationRequested = publicationJob!.status !== 'cancelled';
      result.publicationJobId = publication.id;
      result.publicationState = publicationState;
    } else if (held) {
      publicationState = 'held';
      result.publicationRequested = false;
      result.publicationState = 'held';
    } else if (
      payload.input?.publish &&
      result.publicationRequested !== false &&
      result.publicationState !== 'not_requested'
    ) {
      publicationState = 'pending';
      result.publicationRequested = true;
      result.publicationState = 'pending';
    } else {
      publicationState = 'not_requested';
      result.publicationRequested = false;
      result.publicationState = 'not_requested';
    }
  }
  const resultVerification = sanitizeAppVerificationSummary(result?.verification ?? result?.app?.verification);
  const verification = resultVerification ?? checkpointVerification;
  const isWaitingOnOwner = row.status === 'waiting_permission' || row.status === 'waiting_review';
  const waitingDraftText =
    isWaitingOnOwner && typeof checkpoint?.draft?.content === 'string' && checkpoint.draft.content.trim()
      ? checkpoint.draft.content.slice(0, 24_000)
      : undefined;
  const waitingDraftSources =
    waitingDraftText && Array.isArray(checkpoint?.draft?.sources) && checkpoint.draft.sources.length
      ? sanitizeWebSources(checkpoint.draft.sources)
      : undefined;
  const steerings =
    row.stage !== 'forgotten' && (row.kind === 'assistant.turn' || row.kind === 'apps.build')
      ? listJobSteerings(ctx, row.owner_did, row.id)
      : [];
  const planPreview =
    row.stage !== 'forgotten' &&
    row.kind === 'assistant.turn' &&
    checkpoint?.plan &&
    typeof checkpoint.plan === 'object' &&
    !Array.isArray(checkpoint.plan) &&
    typeof checkpoint.plan.summary === 'string' &&
    Array.isArray(checkpoint.plan.steps)
      ? (checkpoint.plan as TurnPlanPreview)
      : undefined;
  const progress =
    checkpoint ||
    conversationProgress ||
    userMessageProgress ||
    appName ||
    (moduleLabels && moduleLabels.length > 0) ||
    appRepairs !== undefined ||
    appFormatRepairs !== undefined ||
    appVisualRepairs !== undefined ||
    verification ||
    publicationState ||
    steerings.length > 0 ||
    planPreview
      ? {
          ...(typeof checkpoint?.partialText === 'string' ? { text: checkpoint.partialText } : {}),
          ...(waitingDraftText ? { draftText: waitingDraftText } : {}),
          ...(waitingDraftSources?.length ? { draftSources: waitingDraftSources } : {}),
          ...(checkpoint?.answerReady === true ? { answerReady: true } : {}),
          ...(typeof checkpoint?.activity === 'string' && checkpoint.activity.trim()
            ? { activity: checkpoint.activity.slice(0, 120) }
            : {}),
          ...(Array.isArray(checkpoint?.steps) ? { steps: checkpoint.steps.slice(-12) } : {}),
          ...(steerings.length ? { steerings } : {}),
          ...(planPreview ? { plan: planPreview } : {}),
          ...(conversationProgress ? { conversation: conversationProgress } : {}),
          ...(userMessageProgress ? { userMessage: userMessageProgress } : {}),
          ...(appName ? { appName } : {}),
          ...(moduleLabels?.length ? { moduleLabels } : {}),
          ...(appRepairs !== undefined ? { repairs: appRepairs, maxRepairs: 3 } : {}),
          ...(appFormatRepairs !== undefined ? { formatRepairs: appFormatRepairs, maxFormatRepairs: 2 } : {}),
          ...(appVisualRepairs !== undefined ? { visualRepairs: appVisualRepairs, maxVisualRepairs: 1 } : {}),
          ...(verification ? { verification } : {}),
          ...(publicationState ? { publicationState } : {}),
        }
      : undefined;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    title: payload.title,
    stage: row.stage,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    nextAttemptAt: iso(row.available_at),
    ...(row.completed_at !== null ? { completedAt: iso(row.completed_at) } : {}),
    ...(row.error !== null ? { error: ctx.unseal(row.owner_did, row.id, 'error', row.error) } : {}),
    ...(row.result !== null ? { result } : {}),
    ...((row.kind === 'apps.build' || row.kind === 'apps.publish') && payload.input?.context
      ? { appContext: payload.input.context }
      : {}),
    ...(publicationJob ? { publicationJob } : {}),
    ...(progress ? { progress } : {}),
    ...(payload.origin ? { origin: payload.origin } : {}),
  };
}
