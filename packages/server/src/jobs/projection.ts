import type { DatabaseSync } from 'node:sqlite';
import { sanitizeAppVerificationSummary } from '@briand/shared/app-artifacts';
import type { BackgroundJob, JobSteeringNote, TurnPlanPreview } from '@briand/shared/background-jobs';
import { projectPendingMedia, type MediaJobProgress, type PendingMediaCheckpoint } from '@briand/shared/external-media';
import { sanitizeWebSources } from '@briand/shared/web-sources';
import { iso, type JobRow } from './types.js';

export interface JobProjectionContext {
  readonly db: DatabaseSync;
  unseal(owner: string, id: string, field: string, value: string | null): any;
  listSteerings(owner: string, jobId: string): JobSteeringNote[];
}

export function projectPublicJob(ctx: JobProjectionContext, row: JobRow): BackgroundJob {
  const payload = ctx.unseal(row.owner_did, row.id, 'payload', row.payload);
  const notForgotten = row.stage !== 'forgotten';
  const rawCheckpoint =
    row.checkpoint &&
    (row.kind === 'assistant.turn' || ((row.kind === 'apps.build' || row.kind === 'media.generate') && notForgotten))
      ? ctx.unseal(row.owner_did, row.id, 'checkpoint', row.checkpoint)
      : undefined;
  const checkpoint = row.kind === 'assistant.turn' ? rawCheckpoint : undefined;
  const appCheckpoint = row.kind === 'apps.build' ? rawCheckpoint : undefined;
  const mediaCheckpoint = row.kind === 'media.generate' ? rawCheckpoint : undefined;

  const posInt = (v: unknown) => (typeof v === 'number' && v > 0 ? Math.floor(v) : undefined);
  const appRepairs = posInt(appCheckpoint?.sourceRepairs);
  const appFormatRepairs = posInt(appCheckpoint?.formatRepairs);
  const appName =
    typeof appCheckpoint?.manifest?.name === 'string' && appCheckpoint.manifest.name.trim()
      ? appCheckpoint.manifest.name.trim().slice(0, 80)
      : undefined;
  const moduleLabels = Array.isArray(appCheckpoint?.moduleLabels)
    ? appCheckpoint.moduleLabels
        .filter((l: unknown): l is string => typeof l === 'string' && l.trim().length > 0)
        .map((l: string) => l.trim().slice(0, 60))
        .slice(0, 12)
    : undefined;

  const failedTurnInput =
    row.kind === 'assistant.turn' &&
    notForgotten &&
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

  const verification =
    sanitizeAppVerificationSummary(result?.verification ?? result?.app?.verification) ??
    sanitizeAppVerificationSummary(appCheckpoint?.verification);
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
    notForgotten && (row.kind === 'assistant.turn' || row.kind === 'apps.build')
      ? ctx.listSteerings(row.owner_did, row.id)
      : [];
  const planPreview =
    notForgotten &&
    row.kind === 'assistant.turn' &&
    checkpoint?.plan &&
    typeof checkpoint.plan === 'object' &&
    !Array.isArray(checkpoint.plan) &&
    typeof checkpoint.plan.summary === 'string' &&
    Array.isArray(checkpoint.plan.steps)
      ? (checkpoint.plan as TurnPlanPreview)
      : undefined;
  const pendingMedia =
    notForgotten &&
    row.kind === 'assistant.turn' &&
    checkpoint?.pendingMedia &&
    typeof checkpoint.pendingMedia === 'object' &&
    !Array.isArray(checkpoint.pendingMedia) &&
    typeof checkpoint.pendingMedia.requestId === 'string' &&
    checkpoint.pendingMedia.draft &&
    typeof checkpoint.pendingMedia.draft === 'object'
      ? projectPendingMedia(checkpoint.pendingMedia as PendingMediaCheckpoint)
      : undefined;
  const mediaSource =
    notForgotten && row.kind === 'media.generate'
      ? mediaCheckpoint && typeof mediaCheckpoint === 'object'
        ? mediaCheckpoint
        : payload?.input
      : undefined;
  const mediaProgress: MediaJobProgress | undefined =
    mediaSource &&
    typeof mediaSource === 'object' &&
    typeof mediaSource.purchaseId === 'string' &&
    (mediaSource.kind === 'image' || mediaSource.kind === 'video') &&
    typeof mediaSource.model === 'string' &&
    typeof mediaSource.conversationId === 'string' &&
    typeof mediaSource.assistantMessageRecordId === 'string'
      ? {
          purchaseId: mediaSource.purchaseId,
          kind: mediaSource.kind,
          model: mediaSource.model,
          filename: typeof mediaSource.filename === 'string' ? mediaSource.filename : '',
          conversationId: mediaSource.conversationId,
          assistantMessageRecordId: mediaSource.assistantMessageRecordId,
          stage: typeof mediaSource.stage === 'string' ? mediaSource.stage : row.stage,
          mode: mediaSource.mode === 'deliver_only' ? 'deliver_only' : 'submit_and_deliver',
        }
      : undefined;

  const progress = {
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
    ...(pendingMedia ? { pendingMedia } : {}),
    ...(mediaProgress ? { mediaProgress } : {}),
    ...(conversationProgress ? { conversation: conversationProgress } : {}),
    ...(userMessageProgress ? { userMessage: userMessageProgress } : {}),
    ...(appName ? { appName } : {}),
    ...(moduleLabels?.length ? { moduleLabels } : {}),
    ...(appRepairs !== undefined ? { repairs: appRepairs, maxRepairs: 3 } : {}),
    ...(appFormatRepairs !== undefined ? { formatRepairs: appFormatRepairs, maxFormatRepairs: 2 } : {}),
    ...(verification ? { verification } : {}),
  };
  const hasProgress = Boolean(checkpoint || Object.keys(progress).length);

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
    ...(row.kind === 'apps.build' && payload.input?.context ? { appContext: payload.input.context } : {}),
    ...(hasProgress ? { progress } : {}),
    ...(payload.origin ? { origin: payload.origin } : {}),
  };
}
