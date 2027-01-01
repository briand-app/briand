import { isImageAttachment, isVideoAttachment } from '@briand/shared/attachments';
import type { AccountPlanOverview } from '@briand/shared/account-overview';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  clampExternalMediaSelection,
  computeMediaImpactPct,
  EXTERNAL_MEDIA_MAX_PROMPT_CHARS,
  getExternalVideoModel,
  isValidMediaPurchaseId,
  MAX_MEDIA_RECONCILE_CANDIDATES,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  mediaQuoteImpactKey,
  quoteExternalMedia,
  type ExternalImageResolution,
  type ExternalMediaAspectRatio,
  type ExternalMediaKind,
  type ExternalMediaQuote,
  type ExternalVideoDurationSeconds,
  type ExternalVideoModelSpec,
  type ExternalVideoResolution,
  type MessageMediaOrder,
  type PendingMediaProjection,
  type VisibleMediaReconcileCandidate,
} from '@briand/shared/external-media';
import { isRecord } from '@briand/shared/record-schema';
import type { Message } from '../api';
import type { MediaApprovalPayload } from '../background-client';
import { formatShortDate } from '../shell/usage-copy';

export interface MediaApprovalCardState {
  requestId: string;
  revision: number;
  kind: ExternalMediaKind;
  prompt: string;
  model: string;
  filename: string;
  aspectRatio: ExternalMediaAspectRatio;
  resolution: ExternalImageResolution | ExternalVideoResolution;
  durationSeconds?: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  quote: ExternalMediaQuote;
}

/** Extracts the active pending media approval projection from an `assistant.turn` waiting job. */
export function jobPendingMedia(job: BackgroundJob | undefined): PendingMediaProjection | undefined {
  if (!job || job.kind !== 'assistant.turn' || job.status !== 'waiting_review') return undefined;
  if (job.error?.code !== MEDIA_GENERATION_APPROVAL_WAIT_CODE) return undefined;
  const fromResult =
    isRecord(job.result) && isRecord(job.result.pendingMedia)
      ? (job.result.pendingMedia as unknown as PendingMediaProjection)
      : undefined;
  const pending = job.progress?.pendingMedia ?? fromResult;
  if (!pending || pending.status !== 'pending' || !pending.draft || !pending.draft.quote) return undefined;
  return pending;
}

/** Initializes editable card state from the worker-projected pending media draft. */
export function initMediaApprovalCardState(pending: PendingMediaProjection): MediaApprovalCardState {
  const { draft } = pending;
  return {
    requestId: pending.requestId,
    revision: pending.revision,
    kind: draft.kind,
    prompt: draft.prompt,
    model: draft.model,
    filename: draft.filename,
    aspectRatio: draft.aspectRatio,
    resolution: draft.resolution,
    ...(draft.durationSeconds !== undefined ? { durationSeconds: draft.durationSeconds } : {}),
    ...(draft.generateAudio !== undefined ? { generateAudio: draft.generateAudio } : {}),
    quote: { ...draft.quote, providerOnly: [...draft.quote.providerOnly] },
  };
}

/**
 * Updates model or option controls on the approval card, clamping unsupported
 * combinations via `@briand/shared/external-media` and recomputing the exact quote live.
 */
export function updateMediaApprovalSelection(
  state: MediaApprovalCardState,
  patch: {
    model?: string;
    aspectRatio?: string;
    resolution?: string;
    durationSeconds?: number;
    generateAudio?: boolean;
  },
): MediaApprovalCardState {
  if (state.kind === 'image') {
    const clamped = clampExternalMediaSelection({
      kind: 'image',
      model: patch.model ?? state.model,
      aspectRatio: patch.aspectRatio ?? state.aspectRatio,
    });
    const quote = quoteExternalMedia(clamped);
    return {
      ...state,
      model: quote.model,
      aspectRatio: quote.aspectRatio,
      resolution: quote.resolution,
      quote,
    };
  }
  const clamped = clampExternalMediaSelection({
    kind: 'video',
    model: patch.model ?? state.model,
    aspectRatio: patch.aspectRatio ?? state.aspectRatio,
    resolution: patch.resolution ?? state.resolution,
    durationSeconds: patch.durationSeconds ?? state.durationSeconds,
    generateAudio: patch.generateAudio ?? state.generateAudio,
  });
  const quote = quoteExternalMedia(clamped);
  return {
    ...state,
    model: quote.model,
    aspectRatio: quote.aspectRatio,
    resolution: quote.resolution,
    durationSeconds: quote.durationSeconds,
    generateAudio: quote.generateAudio,
    quote,
  };
}

/**
 * Applies a server `409 STALE_MEDIA_QUOTE` refresh (new revision + updated quote/recipients)
 * while preserving the user's edited prompt text so they can review and re-approve cleanly.
 */
export function applyStaleQuoteRefresh(
  prev: MediaApprovalCardState,
  fresh: PendingMediaProjection,
): MediaApprovalCardState {
  const next = initMediaApprovalCardState(fresh);
  return {
    ...next,
    prompt: prev.prompt.trim() ? prev.prompt : next.prompt,
  };
}

/** Builds the exact explicit payload sent to `POST /api/background/jobs/:id/media-approval`. */
export function buildMediaApprovalSubmitPayload(state: MediaApprovalCardState): MediaApprovalPayload {
  const prompt = state.prompt.trim();
  if (!prompt || prompt.length > EXTERNAL_MEDIA_MAX_PROMPT_CHARS) {
    throw new Error(`Enter a prompt between 1 and ${EXTERNAL_MEDIA_MAX_PROMPT_CHARS} characters.`);
  }
  return {
    requestId: state.requestId,
    revision: state.revision,
    action: 'approve',
    prompt,
    model: state.quote.model,
    aspectRatio: state.quote.aspectRatio,
    resolution: state.quote.resolution,
    ...(state.kind === 'video'
      ? {
          durationSeconds: state.quote.durationSeconds,
          generateAudio: state.quote.generateAudio,
        }
      : {}),
    filename: state.filename,
    expectedCatalogVersion: state.quote.catalogVersion,
    expectedCeilingMicroUsd: state.quote.ceilingMicroUsd,
    expectedProviderOnly: [...state.quote.providerOnly],
    expectedDataCollection: state.quote.dataCollection,
  };
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Lightweight, non-blocking client-side heuristic warning when an outbound media prompt
 * appears to contain common personal identifiers (email, phone, SSN, or payment card digits).
 */
export function detectPromptPiiHints(prompt: string): string[] {
  const hints: string[] = [];
  if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(prompt)) {
    hints.push('an email address');
  }
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(prompt)) {
    hints.push('an SSN-like number');
  }
  if (/(?:^|[\s,(])(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/.test(prompt)) {
    hints.push('a phone number');
  }
  const cardCandidates = prompt.match(/(?:\d[\s-]?){13,19}/g) ?? [];
  for (const raw of cardCandidates) {
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      hints.push('a payment card number');
      break;
    }
  }
  return hints;
}

export function formatPromptPiiWarning(hints: readonly string[]): string | undefined {
  if (!hints.length) return undefined;
  const joined =
    hints.length === 1
      ? hints[0]
      : hints.length === 2
        ? `${hints[0]} and ${hints[1]}`
        : `${hints.slice(0, -1).join(', ')}, and ${hints[hints.length - 1]}`;
  return `Heads up: prompt appears to contain ${joined} — edit if unintended.`;
}

const DEFAULT_IMAGE_WEEKLY_LIMIT_MICRO_USD = 3_750_000;
const DEFAULT_VIDEO_WEEKLY_LIMIT_MICRO_USD = 7_500_000;

export function resolveMediaQuoteImpact(
  quote: ExternalMediaQuote,
  plan?: Pick<AccountPlanOverview, 'mediaImpactPct'> | null,
): { estPct: number; maxPct: number } {
  const key = mediaQuoteImpactKey(
    quote.kind,
    quote.model,
    quote.resolution,
    quote.durationSeconds,
    quote.generateAudio,
  );
  const fromOverview = plan?.mediaImpactPct?.[key];
  if (
    fromOverview &&
    Number.isFinite(fromOverview.estPct) &&
    Number.isFinite(fromOverview.maxPct) &&
    fromOverview.estPct >= 0 &&
    fromOverview.maxPct >= 0
  ) {
    return fromOverview;
  }
  const fallbackLimit =
    quote.kind === 'image' ? DEFAULT_IMAGE_WEEKLY_LIMIT_MICRO_USD : DEFAULT_VIDEO_WEEKLY_LIMIT_MICRO_USD;
  return computeMediaImpactPct(quote.estimatedMicroUsd, quote.ceilingMicroUsd, fallbackLimit);
}

/**
 * Formats external media allowance impact strictly in percentages (zero `$` anywhere!).
 * When `usedPct + maxPct >= 100`, keeps the estimate visible and clarifies that it may use
 * the rest of this week's allowance with the reset or plan-end date.
 */
export function formatMediaImpactSummary(
  quote: ExternalMediaQuote,
  options?: { plan?: AccountPlanOverview | null },
): string {
  const plan = options?.plan ?? null;
  const { estPct, maxPct } = resolveMediaQuoteImpact(quote, plan);
  const bucketLabel = quote.kind === 'image' ? 'Image' : 'Video';
  const bucket = plan ? (quote.kind === 'image' ? plan.buckets.imageGen : plan.buckets.videoGen) : null;
  const usedPct = bucket?.percentUsed ?? 0;

  if (bucket && usedPct + maxPct >= 100) {
    const dateSuffix =
      bucket.isFinalWeek && plan?.aiExpiresAt
        ? `plan ends ${formatShortDate(plan.aiExpiresAt)}`
        : bucket.resetsAt
          ? `resets ${formatShortDate(bucket.resetsAt)}`
          : 'resets next week';
    return `Uses ~${estPct}% — may use the rest of this week’s ${bucketLabel} allowance (${dateSuffix}).`;
  }

  const estimateNote = quote.pricingIsEstimate ? ' (est.)' : '';
  if (maxPct > estPct) {
    return `Uses ~${estPct}%${estimateNote} of weekly ${bucketLabel} allowance (up to ${maxPct}% max).`;
  }
  return `Uses ~${estPct}%${estimateNote} of weekly ${bucketLabel} allowance.`;
}

export function formatMediaRecipientDisclosure(quote: ExternalMediaQuote): string {
  const retentionNote =
    quote.kind === 'video'
      ? 'training disallowed; video is stored temporarily by OpenRouter and the provider'
      : 'training disallowed; the provider may retain requests temporarily per its policy';
  return `Briand’s Cloudflare proxy, OpenRouter, and ${quote.recipientLabel} will receive this prompt (${retentionNote}). No chat history, memories, or Briand account ID are attached.`;
}

export function videoModelPickerLabel(spec: ExternalVideoModelSpec): string {
  if (spec.id === 'google/veo-3.1-lite') return `${spec.label} (Fast · Default)`;
  if (spec.id === 'black-forest-labs/flux-3-1-video') return `${spec.label} (High fidelity)`;
  if (spec.id === 'bytedance/seedance-2.6-flash') return `${spec.label} (Cinematic · Fast)`;
  return spec.badge ? `${spec.label} (${spec.badge})` : spec.label;
}

export function mediaModelDisplayName(kind: ExternalMediaKind, modelId: string): string {
  if (kind === 'video') {
    return getExternalVideoModel(modelId)?.label ?? modelId;
  }
  if (modelId === 'google/gemini-nano-banana-3') return 'Nano Banana 3';
  return modelId;
}

export function describeMediaGenerationStage(
  stage: string | undefined,
  jobStatus: BackgroundJob['status'] | undefined,
  kind: ExternalMediaKind,
): string {
  const noun = kind === 'image' ? 'image' : 'video';
  if (jobStatus === 'waiting_permission') {
    return `Wallet access needed to save your ${noun}`;
  }
  if (jobStatus === 'queued') {
    return 'Queued';
  }
  switch (stage) {
    case 'starting':
    case 'submitting':
      return `Sending ${noun} request…`;
    case 'checking_status':
    case 'awaiting_provider_receipt':
      return 'Checking provider status…';
    case 'rendering':
      return kind === 'video' ? 'Rendering video…' : 'Creating image…';
    case 'downloading':
      return `Downloading ${noun}…`;
    case 'saving':
      return 'Saving encrypted to your vault…';
    default:
      return kind === 'video' ? 'Creating your video…' : 'Creating your image…';
  }
}

export function extractMessageMediaOrder(message: Pick<Message, 'mediaOrder'>): MessageMediaOrder | undefined {
  const raw = message.mediaOrder;
  if (
    !isRecord(raw) ||
    typeof raw.purchaseId !== 'string' ||
    (raw.kind !== 'image' && raw.kind !== 'video') ||
    typeof raw.model !== 'string' ||
    typeof raw.filename !== 'string' ||
    typeof raw.submitDeadlineAtMs !== 'number' ||
    typeof raw.status !== 'string'
  ) {
    return undefined;
  }
  return raw as unknown as MessageMediaOrder;
}

export function hasPendingMediaOrder(messages: readonly Pick<Message, 'mediaOrder'>[]): boolean {
  return messages.some(message => extractMessageMediaOrder(message)?.status === 'pending');
}

/**
 * Extracts up to `maxCandidates` (default 20) visible pending `{ assistantMessageRecordId, purchaseId }`
 * candidates from the active conversation's loaded messages for targeted worker orphan reconciliation.
 * Never includes client-supplied deadlines; the worker reloads each authoritative DWN record by ID.
 */
export function extractVisiblePendingMediaCandidates(
  messages: readonly Pick<Message, 'id' | 'role' | 'mediaOrder'>[],
  maxCandidates = MAX_MEDIA_RECONCILE_CANDIDATES,
): VisibleMediaReconcileCandidate[] {
  const limit = Math.max(0, Math.floor(maxCandidates));
  const candidates: VisibleMediaReconcileCandidate[] = [];
  const seenPurchases = new Set<string>();
  for (const message of messages) {
    if (candidates.length >= limit) break;
    if (message.role !== 'assistant' || typeof message.id !== 'string') continue;
    const recordId = message.id.trim();
    if (!recordId) continue;
    const order = extractMessageMediaOrder(message);
    if (!order || order.status !== 'pending' || !isValidMediaPurchaseId(order.purchaseId)) continue;
    if (seenPurchases.has(order.purchaseId)) continue;
    seenPurchases.add(order.purchaseId);
    candidates.push({
      assistantMessageRecordId: recordId,
      purchaseId: order.purchaseId,
    });
  }
  return candidates;
}

/**
 * Wraps an async task with a single-flight ref guard so overlapping interval ticks never launch
 * a second concurrent request while the previous one is still outstanding.
 */
export function createSingleFlightRunner(
  inFlightRef: { current: boolean },
  task: () => Promise<void>,
): () => Promise<boolean> {
  return async () => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    try {
      await task();
      return true;
    } finally {
      inFlightRef.current = false;
    }
  };
}

/**
 * Returns true when an assistant message should render the inline `MediaGenerationCard`.
 * Relies solely on `mediaOrder.status === 'pending'` so turns that already carry earlier
 * attachments (e.g. a `run_code` chart/CSV alongside a pending video) still show live progress
 * and `Stop waiting`.
 */
export function shouldShowPendingMediaCard(
  message: Pick<Message, 'role' | 'mediaOrder'>,
  ownerDid: string | undefined,
): boolean {
  return Boolean(message.role === 'assistant' && ownerDid && extractMessageMediaOrder(message)?.status === 'pending');
}

/**
 * Suppresses the generic `ChatTurnExtras` "Briand is working" bubble for a running turn once
 * the turn's placeholder assistant message with a pending `mediaOrder` is already rendered in
 * `shownMessages` (preventing duplicate stacked bubbles during inline image generation).
 */
export function shouldRenderConversationWorkJob(
  job: Pick<BackgroundJob, 'id'>,
  shownMessages: readonly Pick<Message, 'role' | 'logicalId' | 'runId' | 'mediaOrder'>[],
): boolean {
  return !shownMessages.some(
    message =>
      message.role === 'assistant' &&
      (message.logicalId === `${job.id}-assistant` || message.runId === job.id) &&
      extractMessageMediaOrder(message)?.status === 'pending',
  );
}

/** Extracts the `stop-waiting` target when `job` is an active `media.generate` job. */
export function mediaStopTargetForJob(
  job: Pick<BackgroundJob, 'kind' | 'progress'>,
): { purchaseId: string; conversationId?: string; assistantMessageRecordId?: string } | undefined {
  if (job.kind !== 'media.generate') return undefined;
  const media = job.progress?.mediaProgress;
  if (!media?.purchaseId) return undefined;
  return {
    purchaseId: media.purchaseId,
    ...(media.conversationId ? { conversationId: media.conversationId } : {}),
    ...(media.assistantMessageRecordId ? { assistantMessageRecordId: media.assistantMessageRecordId } : {}),
  };
}

export function shouldAutoPreviewVideo(autoPreview: boolean, mimeType: string): boolean {
  return autoPreview && isVideoAttachment(mimeType);
}

export function shouldAutoPreviewMedia(autoPreview: boolean, mimeType: string): boolean {
  return autoPreview && (isImageAttachment(mimeType) || isVideoAttachment(mimeType));
}
