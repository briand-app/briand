import assert from 'node:assert/strict';
import module from 'node:module';
import { describe, it } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { createElement } = React;
(globalThis as Record<string, unknown>).React = React;
import {
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  type AttachmentRef,
} from '@briand/shared/attachments';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  EXTERNAL_MEDIA_CATALOG,
  EXTERNAL_MEDIA_MAX_PROMPT_CHARS,
  getExternalVideoModel,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  quoteExternalMedia,
  type MessageMediaOrder,
  type PendingMediaProjection,
} from '@briand/shared/external-media';
import { ApiError } from '../src/api';
import { inspectAttachmentMimeType } from '../src/attachment-store';
import {
  buildMediaOrdersPath,
  buildMediaReconcilePayload,
  parseMediaApprovalResponse,
  type ActiveMediaOrderView,
} from '../src/background-client';
import { ChangeStream } from '../src/change-stream';
import {
  applyStaleQuoteRefresh,
  buildMediaApprovalSubmitPayload,
  createSingleFlightRunner,
  describeMediaGenerationStage,
  detectPromptPiiHints,
  extractMessageMediaOrder,
  extractVisiblePendingMediaCandidates,
  formatMediaEstimateSummary,
  formatMediaRecipientDisclosure,
  formatPromptPiiWarning,
  hasPendingMediaOrder,
  initMediaApprovalCardState,
  jobPendingMedia,
  mediaStopTargetForJob,
  shouldAutoPreviewMedia,
  shouldAutoPreviewVideo,
  shouldRenderConversationWorkJob,
  shouldShowPendingMediaCard,
  updateMediaApprovalSelection,
} from '../src/chat/media-helpers';
import { jobStep } from '../src/job-progress';

// Allow Node (`node --import tsx --test`) to load `.tsx` components that import `.css` files.
if (typeof (module as { registerHooks?: unknown }).registerHooks === 'function') {
  (
    module as unknown as {
      registerHooks(hooks: {
        load(
          url: string,
          context: Record<string, unknown>,
          nextLoad: (url: string, context: Record<string, unknown>) => unknown,
        ): unknown;
      }): void;
    }
  ).registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: '' };
      }
      return nextLoad(url, context);
    },
  });
}

const { default: MediaApprovalCard } = await import('../src/chat/MediaApprovalCard');
const { default: MediaGenerationCard } = await import('../src/chat/MediaGenerationCard');
const { default: MessageAttachments } = await import('../src/chat/MessageAttachments');
const { browserData } = await import('../src/enbox');
const { cancelOrStopJob, JobAccessPrompt } = await import('../src/inbox/JobAccessCard');

function makePendingProjection(
  kind: 'image' | 'video',
  overrides?: {
    requestId?: string;
    revision?: number;
    prompt?: string;
    model?: string;
    aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4' | '3:2' | '2:3';
    durationSeconds?: 4 | 5 | 6 | 8;
    resolution?: '1K' | '720p' | '1080p';
    generateAudio?: boolean;
    status?: 'pending' | 'approved' | 'cancelled';
  },
): PendingMediaProjection {
  if (kind === 'image') {
    const model = overrides?.model ?? EXTERNAL_MEDIA_CATALOG.defaultImageModel;
    const aspectRatio = overrides?.aspectRatio ?? '1:1';
    const quote = quoteExternalMedia({ kind: 'image', model, aspectRatio, resolution: '1K' });
    return {
      requestId: overrides?.requestId ?? 'req-img-1',
      revision: overrides?.revision ?? 1,
      status: overrides?.status ?? 'pending',
      draft: {
        kind: 'image',
        prompt: overrides?.prompt ?? 'A serene watercolor lighthouse on rocky cliffs at sunrise',
        model: quote.model,
        filename: 'lighthouse.png',
        aspectRatio: quote.aspectRatio,
        resolution: quote.resolution,
        quote,
      },
    };
  }
  const model = overrides?.model ?? EXTERNAL_MEDIA_CATALOG.defaultVideoModel;
  const spec = getExternalVideoModel(model)!;
  const aspectRatio = overrides?.aspectRatio ?? spec.defaultAspectRatio;
  const durationSeconds = overrides?.durationSeconds ?? spec.defaultDurationSeconds;
  const resolution = (overrides?.resolution as '720p' | '1080p' | undefined) ?? spec.defaultResolution;
  const generateAudio =
    overrides?.generateAudio !== undefined
      ? overrides.generateAudio
      : spec.audioToggleSupported
        ? spec.defaultGenerateAudio
        : true;
  const quote = quoteExternalMedia({
    kind: 'video',
    model,
    aspectRatio,
    durationSeconds,
    resolution,
    generateAudio,
  });
  return {
    requestId: overrides?.requestId ?? 'req-vid-1',
    revision: overrides?.revision ?? 1,
    status: overrides?.status ?? 'pending',
    draft: {
      kind: 'video',
      prompt: overrides?.prompt ?? 'Golden autumn leaves drifting across a calm forest stream',
      model: quote.model,
      filename: 'forest-stream.mp4',
      aspectRatio: quote.aspectRatio,
      resolution: quote.resolution,
      durationSeconds: quote.durationSeconds,
      generateAudio: quote.generateAudio,
      quote,
    },
  };
}

function makeTurnJob(pendingMedia?: PendingMediaProjection, overrides?: Partial<BackgroundJob>): BackgroundJob {
  const now = '2026-12-31T20:00:00.000Z';
  return {
    id: 'job-turn-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    title: 'Reply in chat',
    stage: 'media_draft_staged',
    attempts: 1,
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
    nextAttemptAt: now,
    error: {
      code: MEDIA_GENERATION_APPROVAL_WAIT_CODE,
      message: 'Review and approve external media generation before Briand sends this prompt.',
    },
    progress: pendingMedia ? { pendingMedia } : {},
    ...overrides,
  };
}

describe('external media approval helpers', () => {
  it('extracts pendingMedia ONLY for assistant.turn waiting_review with MEDIA_GENERATION_APPROVAL_REQUIRED', () => {
    const pending = makePendingProjection('video');
    assert.deepEqual(jobPendingMedia(makeTurnJob(pending)), pending);

    // Fallback to result.pendingMedia when progress lacks it.
    const fromResultJob = makeTurnJob(undefined, {
      progress: {},
      result: { pendingMedia: pending },
    });
    assert.deepEqual(jobPendingMedia(fromResultJob), pending);

    // Must ignore generic record review waits, turn plan previews, terminal jobs, and already-decided projections.
    assert.equal(
      jobPendingMedia(makeTurnJob(pending, { error: { code: 'TURN_PLAN_PREVIEW', message: 'plan' } })),
      undefined,
    );
    assert.equal(jobPendingMedia(makeTurnJob(pending, { status: 'running' })), undefined);
    assert.equal(jobPendingMedia(makeTurnJob(pending, { kind: 'media.generate' })), undefined);
    assert.equal(jobPendingMedia(makeTurnJob(makePendingProjection('video', { status: 'approved' }))), undefined);
    assert.equal(jobPendingMedia(makeTurnJob(makePendingProjection('video', { status: 'cancelled' }))), undefined);
  });

  it('clamps video options and recomputes live quote on model switches', () => {
    const initial = initMediaApprovalCardState(
      makePendingProjection('video', {
        model: 'google/veo-3.1-lite',
        durationSeconds: 4,
        aspectRatio: '16:9',
        resolution: '720p',
      }),
    );
    assert.equal(initial.durationSeconds, 4);
    assert.deepEqual(initial.quote.providerOnly, ['google-vertex']);
    assert.equal(getExternalVideoModel(initial.model)?.audioToggleSupported, true);

    // Switch to FLUX 3.1 Video: 4s clamps -> 5s, quality pinned to 'low', recipient updates, audio stays true (non-toggleable).
    const flux = updateMediaApprovalSelection(initial, { model: 'black-forest-labs/flux-3-1-video' });
    assert.equal(flux.model, 'black-forest-labs/flux-3-1-video');
    assert.equal(flux.durationSeconds, 5);
    assert.equal(flux.generateAudio, true);
    assert.equal(flux.quote.pinnedQuality, 'low');
    assert.equal(flux.quote.recipientLabel, 'Black Forest Labs');
    assert.deepEqual(flux.quote.providerOnly, ['black-forest-labs']);
    assert.equal(flux.quote.dataCollection, 'deny');
    assert.equal(getExternalVideoModel(flux.model)?.audioToggleSupported, false);
    assert.deepEqual(
      flux.quote,
      quoteExternalMedia({
        kind: 'video',
        model: 'black-forest-labs/flux-3-1-video',
        aspectRatio: '16:9',
        durationSeconds: 5,
        resolution: '720p',
        generateAudio: true,
      }),
    );

    // Switch to Seedance 2.6 Flash: supports audio toggle + 8s + 1080p, token-billed estimate.
    const seedance = updateMediaApprovalSelection(flux, {
      model: 'bytedance/seedance-2.6-flash',
      durationSeconds: 8,
      resolution: '1080p',
      generateAudio: false,
    });
    assert.equal(seedance.model, 'bytedance/seedance-2.6-flash');
    assert.equal(seedance.durationSeconds, 8);
    assert.equal(seedance.resolution, '1080p');
    assert.equal(seedance.generateAudio, false);
    assert.equal(seedance.quote.pricingIsEstimate, true);
    assert.equal(seedance.quote.recipientLabel, 'ByteDance (Seed)');
    assert.deepEqual(seedance.quote.providerOnly, ['seed']);
    assert.equal(getExternalVideoModel(seedance.model)?.audioToggleSupported, true);

    // Switching back to Veo 3.1 Lite preserves generateAudio: false (audio toggle supported) and uses Google Vertex.
    const backToVeo = updateMediaApprovalSelection(seedance, { model: 'google/veo-3.1-lite' });
    assert.equal(backToVeo.generateAudio, false);
    assert.equal(backToVeo.durationSeconds, 8);
    assert.equal(backToVeo.resolution, '1080p');
    assert.deepEqual(backToVeo.quote.providerOnly, ['google-vertex']);

    // Switching from muted Veo 3.1 Lite to FLUX 3.1 Video forces generateAudio back to true (always-on audio).
    const backToFlux = updateMediaApprovalSelection(backToVeo, { model: 'black-forest-labs/flux-3-1-video' });
    assert.equal(backToFlux.generateAudio, true);
  });

  it('builds exact approval payloads with user-seen quote/recipient binding and rejects invalid prompts', () => {
    const imgState = updateMediaApprovalSelection(initMediaApprovalCardState(makePendingProjection('image')), {
      aspectRatio: '16:9',
    });
    const imgPayload = buildMediaApprovalSubmitPayload({ ...imgState, prompt: '  Snowy owl perched on pine branch  ' });
    assert.equal(imgPayload.action, 'approve');
    if (imgPayload.action !== 'approve') throw new Error('expected approve');
    assert.equal(imgPayload.requestId, 'req-img-1');
    assert.equal(imgPayload.revision, 1);
    assert.equal(imgPayload.prompt, 'Snowy owl perched on pine branch');
    assert.equal(imgPayload.model, 'google/gemini-nano-banana-3');
    assert.equal(imgPayload.aspectRatio, '16:9');
    assert.equal(imgPayload.resolution, '1K');
    assert.equal('durationSeconds' in imgPayload, false);
    assert.equal('generateAudio' in imgPayload, false);
    assert.equal(imgPayload.expectedCatalogVersion, EXTERNAL_MEDIA_CATALOG.catalogVersion);
    assert.equal(imgPayload.expectedCeilingMicroUsd, imgState.quote.ceilingMicroUsd);
    assert.deepEqual(imgPayload.expectedProviderOnly, ['google-vertex', 'google-ai-studio']);
    assert.equal(imgPayload.expectedDataCollection, 'deny');

    const vidState = updateMediaApprovalSelection(initMediaApprovalCardState(makePendingProjection('video')), {
      model: 'bytedance/seedance-2.6-flash',
      durationSeconds: 6,
      resolution: '720p',
      generateAudio: false,
    });
    const vidPayload = buildMediaApprovalSubmitPayload(vidState);
    assert.equal(vidPayload.action, 'approve');
    if (vidPayload.action !== 'approve') throw new Error('expected approve');
    assert.equal(vidPayload.durationSeconds, 6);
    assert.equal(vidPayload.generateAudio, false);
    assert.equal(vidPayload.expectedCeilingMicroUsd, vidState.quote.ceilingMicroUsd);
    assert.deepEqual(vidPayload.expectedProviderOnly, ['seed']);

    assert.throws(() => buildMediaApprovalSubmitPayload({ ...imgState, prompt: '   ' }), /1 and 4000/);
    assert.throws(
      () => buildMediaApprovalSubmitPayload({ ...imgState, prompt: 'x'.repeat(EXTERNAL_MEDIA_MAX_PROMPT_CHARS + 1) }),
      /1 and 4000/,
    );
  });

  it('parses 202, 409 STALE_MEDIA_QUOTE, 409 STALE_MEDIA_APPROVAL, and 422 credential errors cleanly', async () => {
    const decidedJob = makeTurnJob(undefined, { status: 'queued' });
    const okRes = new Response(JSON.stringify({ job: decidedJob, replayed: true }), {
      status: 202,
      headers: { 'Content-Type': 'application/json' },
    });
    const decided = await parseMediaApprovalResponse(okRes);
    assert.equal(decided.outcome, 'decided');
    if (decided.outcome !== 'decided') throw new Error('expected decided');
    assert.equal(decided.replayed, true);
    assert.equal(decided.job.id, decidedJob.id);

    // 409 STALE_MEDIA_QUOTE returns typed refresh and preserves user's edited prompt on applyStaleQuoteRefresh.
    const freshPending = makePendingProjection('video', {
      revision: 2,
      model: 'black-forest-labs/flux-3-1-video',
      durationSeconds: 5,
    });
    const staleQuoteRes = new Response(
      JSON.stringify({
        code: 'STALE_MEDIA_QUOTE',
        error: 'Pricing or provider terms updated.',
        pendingMedia: freshPending,
        job: makeTurnJob(freshPending),
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    );
    const staleResult = await parseMediaApprovalResponse(staleQuoteRes);
    assert.equal(staleResult.outcome, 'stale_quote');
    if (staleResult.outcome !== 'stale_quote') throw new Error('expected stale_quote');
    assert.equal(staleResult.pendingMedia.revision, 2);

    const prevState = {
      ...initMediaApprovalCardState(makePendingProjection('video', { revision: 1 })),
      prompt: 'My carefully edited custom video prompt',
    };
    const refreshed = applyStaleQuoteRefresh(prevState, staleResult.pendingMedia);
    assert.equal(refreshed.revision, 2);
    assert.equal(refreshed.prompt, 'My carefully edited custom video prompt');
    assert.equal(refreshed.quote.recipientLabel, 'Black Forest Labs');
    assert.equal(refreshed.quote.ceilingMicroUsd, freshPending.draft.quote.ceilingMicroUsd);

    // Blank user prompt falls back to server draft prompt on refresh.
    const refreshedFromBlank = applyStaleQuoteRefresh({ ...prevState, prompt: '   ' }, staleResult.pendingMedia);
    assert.equal(refreshedFromBlank.prompt, freshPending.draft.prompt);

    // 409 STALE_MEDIA_APPROVAL and 422 MEDIA_PROMPT_CREDENTIAL_BLOCKED throw ApiError with status & code.
    const staleApprovalRes = new Response(
      JSON.stringify({ code: 'STALE_MEDIA_APPROVAL', error: 'Approval already resolved.' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    );
    await assert.rejects(
      () => parseMediaApprovalResponse(staleApprovalRes),
      err => err instanceof ApiError && err.status === 409 && err.code === 'STALE_MEDIA_APPROVAL',
    );

    const credRes = new Response(
      JSON.stringify({ code: 'MEDIA_PROMPT_CREDENTIAL_BLOCKED', error: 'Remove secrets from the prompt.' }),
      { status: 422, headers: { 'Content-Type': 'application/json' } },
    );
    await assert.rejects(
      () => parseMediaApprovalResponse(credRes),
      err => err instanceof ApiError && err.status === 422 && err.code === 'MEDIA_PROMPT_CREDENTIAL_BLOCKED',
    );
  });

  it('detects common PII patterns without false positives on clean prompts or non-Luhn numbers', () => {
    assert.deepEqual(detectPromptPiiHints('A sunset over 1920x1080 mountain peaks in 2026'), []);
    assert.deepEqual(detectPromptPiiHints('Order reference 4111 1111 1111 1112 on a chalkboard'), []);

    assert.deepEqual(detectPromptPiiHints('Contact alice.smith@example.com on the poster'), ['an email address']);
    assert.deepEqual(detectPromptPiiHints('Call +1 (415) 555-0199 for tickets'), ['a phone number']);
    assert.deepEqual(detectPromptPiiHints('Badge 123-45-6789 printed clearly'), ['an SSN-like number']);
    assert.deepEqual(detectPromptPiiHints('Card 4111 1111 1111 1111 on desk'), ['a payment card number']);

    const combined = formatPromptPiiWarning(detectPromptPiiHints('Email bob@test.org or call 555-867-5309'));
    assert.ok(combined);
    assert.match(combined, /Heads up: prompt appears to contain an email address and a phone number/);
  });

  it('renders honest recipient disclosure and never claims zero identity', () => {
    const imageQuote = quoteExternalMedia({
      kind: 'image',
      model: 'google/gemini-nano-banana-3',
      aspectRatio: '1:1',
      resolution: '1K',
    });
    const imageDisclosure = formatMediaRecipientDisclosure(imageQuote);
    assert.match(
      imageDisclosure,
      /Briand’s Cloudflare proxy, OpenRouter, and Google \(Google Vertex \/ Google AI Studio\)/,
    );
    assert.match(imageDisclosure, /training disallowed/);
    assert.match(imageDisclosure, /retain requests temporarily/);
    assert.match(imageDisclosure, /No chat history, memories, or Briand account ID are attached/);
    assert.doesNotMatch(imageDisclosure, /zero identity|anonymous/i);

    const seedanceQuote = quoteExternalMedia({
      kind: 'video',
      model: 'bytedance/seedance-2.6-flash',
      aspectRatio: '16:9',
      durationSeconds: 4,
      resolution: '720p',
      generateAudio: true,
    });
    const videoDisclosure = formatMediaRecipientDisclosure(seedanceQuote);
    assert.match(videoDisclosure, /Briand’s Cloudflare proxy, OpenRouter, and ByteDance \(Seed\)/);
    assert.match(videoDisclosure, /video is stored temporarily by OpenRouter and the provider/);
    assert.doesNotMatch(videoDisclosure, /zero identity|anonymous/i);

    const seedanceSummary = formatMediaEstimateSummary(seedanceQuote);
    assert.match(seedanceSummary, /of weekly video allowance \(estimate\)\./);
    assert.doesNotMatch(seedanceSummary, /\$|usd|\bcents?\b|credit/i);

    const imageSummary = formatMediaEstimateSummary(imageQuote);
    assert.match(imageSummary, /of weekly image allowance\./);
    assert.doesNotMatch(imageSummary, /\$|usd|\bcents?\b|credit/i);
  });
});

describe('MediaApprovalCard & MediaGenerationCard SSR rendering', () => {
  it('renders image approval card with no model picker, no checkboxes, and honest disclosure', () => {
    const job = makeTurnJob(makePendingProjection('image'));
    const html = renderToStaticMarkup(createElement(MediaApprovalCard, { job, onChanged: () => {} }));

    assert.match(html, /Ready to create image/);
    assert.match(html, /Leaves enclave \(OpenRouter\)/);
    assert.match(html, /Nano Banana 3 · 1K/);
    assert.match(html, /aria-label="Image aspect ratio"/);
    assert.doesNotMatch(html, /aria-label="Video model"/);
    assert.doesNotMatch(html, /type="checkbox"/i);
    assert.doesNotMatch(html, /don['’]t ask again/i);
    assert.doesNotMatch(html, /zero identity/i);
    assert.match(html, /Briand’s Cloudflare proxy, OpenRouter, and Google \(Google Vertex \/ Google AI Studio\)/);
    assert.match(html, /data_collection: deny/);
    assert.match(html, /Approve &amp; create image/);
    assert.match(html, />Cancel</);
  });

  it('renders video approval card with curated 3-model picker and hides audio switch when unsupported', () => {
    const veoJob = makeTurnJob(makePendingProjection('video', { model: 'google/veo-3.1-lite', durationSeconds: 6 }));
    const veoHtml = renderToStaticMarkup(createElement(MediaApprovalCard, { job: veoJob, onChanged: () => {} }));

    assert.match(veoHtml, /Ready to create video/);
    assert.match(veoHtml, /aria-label="Video model"/);
    assert.match(veoHtml, /Veo 3\.1 Lite \(Fast · Default\)/);
    assert.match(veoHtml, /FLUX 3\.1 Video \(High fidelity\)/);
    assert.match(veoHtml, /Seedance 2\.6 Flash \(Cinematic · Fast\)/);
    assert.match(veoHtml, /Google \(Google Vertex\)/);
    assert.match(veoHtml, /role="switch"/);
    assert.match(veoHtml, /aria-checked="true"/);
    assert.match(veoHtml, /Approve &amp; create video/);

    // Seedance 2.6 Flash DOES support audio toggle -> renders switch + token-billed estimate + PII banner if email present.
    const seedanceJob = makeTurnJob(
      makePendingProjection('video', {
        model: 'bytedance/seedance-2.6-flash',
        prompt: 'Neon sign showing hello@example.com in rainy Tokyo alley',
        durationSeconds: 4,
        generateAudio: false,
      }),
    );
    const seedanceHtml = renderToStaticMarkup(
      createElement(MediaApprovalCard, { job: seedanceJob, onChanged: () => {} }),
    );
    assert.match(seedanceHtml, /role="switch"/);
    assert.match(seedanceHtml, /aria-checked="false"/);
    assert.match(seedanceHtml, /Muted/);
    assert.match(seedanceHtml, /of weekly video allowance \(estimate\)\./);
    assert.doesNotMatch(seedanceHtml, /\$\d|usd|credit/i);
    assert.match(seedanceHtml, /Heads up: prompt appears to contain an email address/);

    // FLUX 3.1 Video shows pinned quality (low) in Details drawer, Black Forest Labs disclosure, and no audio toggle.
    const fluxJob = makeTurnJob(
      makePendingProjection('video', {
        model: 'black-forest-labs/flux-3-1-video',
        durationSeconds: 5,
        resolution: '1080p',
      }),
    );
    const fluxHtml = renderToStaticMarkup(createElement(MediaApprovalCard, { job: fluxJob, onChanged: () => {} }));
    assert.match(fluxHtml, /Black Forest Labs/);
    assert.match(fluxHtml, /quality \(low\)/);
    assert.match(fluxHtml, /Includes audio/);
    assert.doesNotMatch(fluxHtml, /role="switch"/);
  });

  it('renders MediaGenerationCard with live job or activeOrder stage, wallet access CTA, and Stop waiting button', () => {
    const order: MessageMediaOrder = {
      purchaseId: 'mp_0123456789abcdef0123456789abcdef',
      kind: 'video',
      model: 'google/veo-3.1-lite',
      filename: 'forest-stream.mp4',
      submitDeadlineAtMs: Date.now() + 600_000,
      status: 'pending',
    };
    const runningMediaJob: BackgroundJob = {
      id: 'job-media-1',
      kind: 'media.generate',
      status: 'running',
      title: 'Create video',
      stage: 'rendering',
      attempts: 1,
      maxAttempts: 3,
      createdAt: '2026-12-31T20:00:00.000Z',
      updatedAt: '2026-12-31T20:00:05.000Z',
      nextAttemptAt: '2026-12-31T20:00:05.000Z',
      progress: {
        mediaProgress: {
          purchaseId: order.purchaseId,
          kind: 'video',
          model: order.model,
          filename: order.filename,
          conversationId: 'conv-1',
          assistantMessageRecordId: 'msg-1',
          stage: 'rendering',
          mode: 'submit_and_deliver',
        },
      },
    };
    const html = renderToStaticMarkup(
      createElement(MediaGenerationCard, {
        order,
        message: { id: 'msg-1', conversationId: 'conv-1' },
        jobs: [runningMediaJob],
        onChanged: () => {},
        onOpenActivity: () => {},
      }),
    );
    assert.match(html, /data-purchase-id="mp_0123456789abcdef0123456789abcdef"/);
    assert.match(html, /Rendering video…/);
    assert.match(html, /Veo 3\.1 Lite · forest-stream\.mp4/);
    assert.match(html, /Stop waiting/);
    assert.match(html, /billing may still apply/);

    // Falls back to activeOrder (from GET /api/background/media-orders) when jobs slice has no matching job,
    // and shows Grant access CTA if waiting_permission.
    const activeOrder: ActiveMediaOrderView = {
      purchaseId: order.purchaseId,
      kind: 'video',
      model: order.model,
      filename: order.filename,
      conversationId: 'conv-1',
      assistantMessageRecordId: 'msg-1',
      submitDeadlineAtMs: order.submitDeadlineAtMs,
      createdAt: '2026-12-31T20:00:00.000Z',
      jobId: 'job-media-perm',
      jobStatus: 'waiting_permission',
      stage: 'saving',
      mode: 'deliver_only',
    };
    const permHtml = renderToStaticMarkup(
      createElement(MediaGenerationCard, {
        order,
        activeOrder,
        message: { id: 'msg-1', conversationId: 'conv-1' },
        jobs: [],
        onChanged: () => {},
        onOpenActivity: () => {},
      }),
    );
    assert.match(permHtml, /Wallet access needed to save your video/);
    assert.match(permHtml, /Grant access/);
    assert.match(permHtml, /Stop waiting/);

    // Stage descriptions and jobStep coverage.
    assert.equal(describeMediaGenerationStage('saving', 'running', 'video'), 'Saving encrypted to your vault…');
    assert.equal(describeMediaGenerationStage(undefined, 'queued', 'image'), 'Queued');
    assert.equal(jobStep(runningMediaJob), 'Rendering video');
  });
});

describe('media message orders, inline video preview eligibility, and change-stream media topic', () => {
  it('extracts valid mediaOrder records and detects pending orders', () => {
    const pendingOrder: MessageMediaOrder = {
      purchaseId: 'mp_abcdef0123456789abcdef0123456789',
      kind: 'video',
      model: 'black-forest-labs/flux-3-1-video',
      filename: 'clip.mp4',
      submitDeadlineAtMs: 1798749999000,
      status: 'pending',
    };
    assert.deepEqual(extractMessageMediaOrder({ mediaOrder: pendingOrder }), pendingOrder);
    assert.equal(hasPendingMediaOrder([{ mediaOrder: pendingOrder }]), true);
    assert.equal(hasPendingMediaOrder([{ mediaOrder: { ...pendingOrder, status: 'delivered' } }]), false);
    assert.equal(hasPendingMediaOrder([{ mediaOrder: { ...pendingOrder, status: 'abandoned' } }]), false);
    assert.equal(
      extractMessageMediaOrder({ mediaOrder: { purchaseId: 'bad' } as unknown as MessageMediaOrder }),
      undefined,
    );
  });

  it('enables inline video and image preview only for assistant autoPreview messages', () => {
    assert.equal(shouldAutoPreviewVideo(true, 'video/mp4'), true);
    assert.equal(shouldAutoPreviewVideo(true, 'video/webm'), true);
    assert.equal(shouldAutoPreviewVideo(false, 'video/mp4'), false);
    assert.equal(shouldAutoPreviewVideo(true, 'image/png'), false);

    assert.equal(shouldAutoPreviewMedia(true, 'video/mp4'), true);
    assert.equal(shouldAutoPreviewMedia(true, 'video/webm'), true);
    assert.equal(shouldAutoPreviewMedia(true, 'image/png'), true);
    assert.equal(shouldAutoPreviewMedia(true, 'application/pdf'), false);
    assert.equal(shouldAutoPreviewMedia(false, 'video/mp4'), false);
  });

  it('builds media-orders reconcile query paths safely', () => {
    assert.equal(buildMediaOrdersPath(), '/media-orders');
    assert.equal(buildMediaOrdersPath({ reconcile: true }), '/media-orders?reconcile=1');
    assert.equal(
      buildMediaOrdersPath({ reconcile: true, conversationId: 'conv-123' }),
      '/media-orders?reconcile=1&conversationId=conv-123',
    );
    assert.equal(
      buildMediaOrdersPath({ conversationId: 'conv/a&b=c' }),
      '/media-orders?conversationId=conv%2Fa%26b%3Dc',
    );
  });

  it('delivers media change-stream notifications cleanly to subscribers', async () => {
    const events: unknown[] = [];
    const encoder = new TextEncoder();
    const stream = new ChangeStream({
      debounceMs: 5,
      openStream: async (_owner, signal) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('event: ready\ndata: {}\n\n'));
              controller.enqueue(encoder.encode('event: change\ndata: {"topic":"media"}\n\n'));
              signal.addEventListener('abort', () => {
                try {
                  controller.close();
                } catch {
                  /* stream already closed */
                }
              });
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    });
    const unwatch = stream.watch('did:dht:media-test-owner', 'media', detail => {
      events.push(detail);
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    unwatch();
    assert.equal(events.length, 1);
  });
});

describe('PR B3 review regression coverage', () => {
  it('routes waiting_permission media.generate cancel through stop-waiting (not /jobs/:id/cancel) with Stop waiting wording', async () => {
    const mediaWaitingJob: BackgroundJob = {
      id: 'job-media-renew-1',
      kind: 'media.generate',
      status: 'waiting_permission',
      title: 'Create video',
      stage: 'saving',
      attempts: 1,
      maxAttempts: 3,
      createdAt: '2026-12-31T20:00:00.000Z',
      updatedAt: '2026-12-31T20:01:00.000Z',
      nextAttemptAt: '2026-12-31T20:01:00.000Z',
      error: {
        code: 'WALLET_RENEWAL_REQUIRED',
        message: 'Wallet access lapsed.',
      },
      progress: {
        mediaProgress: {
          purchaseId: 'mp_0123456789abcdef0123456789abcdef',
          kind: 'video',
          model: 'google/veo-3.1-lite',
          filename: 'clip.mp4',
          conversationId: 'conv-42',
          assistantMessageRecordId: 'msg-99',
          stage: 'saving',
          mode: 'deliver_only',
        },
      },
    };

    assert.deepEqual(mediaStopTargetForJob(mediaWaitingJob), {
      purchaseId: 'mp_0123456789abcdef0123456789abcdef',
      conversationId: 'conv-42',
      assistantMessageRecordId: 'msg-99',
    });

    const stopCalls: Array<{
      purchaseId: string;
      hint?: { conversationId?: string; assistantMessageRecordId?: string };
    }> = [];
    const cancelCalls: string[] = [];
    await cancelOrStopJob(mediaWaitingJob, {
      stopWaitingFn: async (purchaseId, hint) => {
        stopCalls.push({ purchaseId, hint });
        return {
          purchaseId,
          outcome: 'already_reserved',
          billedMayApply: true,
          message: 'Stopped waiting in chat.',
        };
      },
      cancelJobFn: async jobId => {
        cancelCalls.push(jobId);
        return mediaWaitingJob;
      },
    });
    assert.equal(cancelCalls.length, 0);
    assert.deepEqual(stopCalls, [
      {
        purchaseId: 'mp_0123456789abcdef0123456789abcdef',
        hint: { conversationId: 'conv-42', assistantMessageRecordId: 'msg-99' },
      },
    ]);

    // Non-media jobs still use /jobs/:id/cancel.
    const normalTurnJob = makeTurnJob(undefined, {
      id: 'job-normal-1',
      status: 'waiting_permission',
      error: { code: 'WALLET_RENEWAL_REQUIRED', message: 'Wallet access lapsed.' },
    });
    await cancelOrStopJob(normalTurnJob, {
      stopWaitingFn: async () => {
        throw new Error('must not call stopWaiting for assistant.turn');
      },
      cancelJobFn: async jobId => {
        cancelCalls.push(jobId);
        return normalTurnJob;
      },
    });
    assert.deepEqual(cancelCalls, ['job-normal-1']);

    // SSR: JobAccessPrompt renders "Stop waiting" + billing disclosure for media.generate (both renewal & permissionRequest paths).
    const mediaRenewHtml = renderToStaticMarkup(
      createElement(JobAccessPrompt, { job: mediaWaitingJob, onChange: () => {} }),
    );
    assert.match(mediaRenewHtml, />Stop waiting</);
    assert.match(mediaRenewHtml, /billing may still apply/);
    assert.doesNotMatch(mediaRenewHtml, />Cancel request</);

    const mediaPermissionJob: BackgroundJob = {
      ...mediaWaitingJob,
      id: 'job-media-perm-1',
      result: { permissionRequest: { modules: ['https://enbox.id/protocols/files/v1'], access: 'write' } },
    };
    const mediaPermHtml = renderToStaticMarkup(
      createElement(JobAccessPrompt, { job: mediaPermissionJob, onChange: () => {} }),
    );
    assert.match(mediaPermHtml, />Stop waiting</);
    assert.match(mediaPermHtml, /billing may still apply/);

    const normalPromptHtml = renderToStaticMarkup(
      createElement(JobAccessPrompt, { job: normalTurnJob, onChange: () => {} }),
    );
    assert.match(normalPromptHtml, />Cancel request</);
    assert.doesNotMatch(normalPromptHtml, /billing may still apply/);
  });

  it('keeps MediaGenerationCard visible on pending placeholder messages that already carry earlier turn attachments', () => {
    const pendingOrder: MessageMediaOrder = {
      purchaseId: 'mp_11112222333344445555666677778888',
      kind: 'video',
      model: 'google/veo-3.1-lite',
      filename: 'chart-animation.mp4',
      submitDeadlineAtMs: 1798749999000,
      status: 'pending',
    };
    const messageWithEarlierChart = {
      role: 'assistant' as const,
      mediaOrder: pendingOrder,
      attachments: [
        {
          recordId: 'att-chart-1',
          filename: 'chart.png',
          mimeType: 'image/png',
          size: 4096,
          sha256: 'a'.repeat(64),
        },
      ],
    };

    assert.equal(shouldShowPendingMediaCard(messageWithEarlierChart, 'did:dht:owner-1'), true);
    assert.equal(
      shouldShowPendingMediaCard(
        { ...messageWithEarlierChart, mediaOrder: { ...pendingOrder, status: 'delivered' } },
        'did:dht:owner-1',
      ),
      false,
    );
    assert.equal(shouldShowPendingMediaCard(messageWithEarlierChart, undefined), false);
    assert.equal(shouldShowPendingMediaCard({ ...messageWithEarlierChart, role: 'user' }, 'did:dht:owner-1'), false);
  });

  it('suppresses duplicate conversationWork thinking bubble once a pending mediaOrder placeholder is in shownMessages', () => {
    const runningImageTurn = { id: 'job-inline-img-1' };
    const pendingOrder: MessageMediaOrder = {
      purchaseId: 'mp_aaaa1111bbbb2222cccc3333dddd4444',
      kind: 'image',
      model: 'google/gemini-nano-banana-3',
      filename: 'poster.png',
      submitDeadlineAtMs: 1798749999000,
      status: 'pending',
    };

    // Before placeholder commits -> show thinking bubble.
    assert.equal(shouldRenderConversationWorkJob(runningImageTurn, []), true);

    // After placeholder commits with runId or logicalId -> suppress duplicate thinking bubble.
    assert.equal(
      shouldRenderConversationWorkJob(runningImageTurn, [
        { role: 'assistant', runId: 'job-inline-img-1', mediaOrder: pendingOrder },
      ]),
      false,
    );
    assert.equal(
      shouldRenderConversationWorkJob(runningImageTurn, [
        { role: 'assistant', logicalId: 'job-inline-img-1-assistant', mediaOrder: pendingOrder },
      ]),
      false,
    );

    // Unrelated turn or non-pending status -> keep normal thinking bubble.
    assert.equal(
      shouldRenderConversationWorkJob(runningImageTurn, [
        { role: 'assistant', runId: 'job-other', mediaOrder: pendingOrder },
      ]),
      true,
    );
    assert.equal(
      shouldRenderConversationWorkJob(runningImageTurn, [
        { role: 'assistant', runId: 'job-inline-img-1', mediaOrder: { ...pendingOrder, status: 'delivered' } },
      ]),
      true,
    );
  });

  it('keeps browser inspectAttachmentMimeType aligned with shared sniffVideoMimeType MP4 brands and legacy fixtures', async () => {
    const makeFtyp = (majorBrand: string, compatBrand?: string) => {
      const len = compatBrand ? 20 : 16;
      const buf = new Uint8Array(len);
      new DataView(buf.buffer).setUint32(0, len, false);
      buf.set(new TextEncoder().encode(`ftyp${majorBrand}`), 4);
      if (compatBrand) buf.set(new TextEncoder().encode(compatBrand), 16);
      return buf;
    };

    // All PR B1 sniffVideoMimeType brands + legacy M4VH/MSNV brands:
    for (const brand of ['iso3', 'mp4v', 'f4v ', 'msdh', 'msix', 'isom', 'mp42', 'M4VH', 'MSNV']) {
      assert.equal(
        await inspectAttachmentMimeType(new Blob([makeFtyp(brand)], { type: 'video/mp4' }), 'video.mp4'),
        'video/mp4',
        `expected MP4 brand "${brand}" to sniff as video/mp4`,
      );
    }

    // Minimal WebM fixture from packages/server/src/attachments.test.ts:219 still passes.
    assert.equal(
      await inspectAttachmentMimeType(
        new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'webm'], { type: 'application/octet-stream' }),
        'movie',
      ),
      'video/webm',
    );

    // Non-video ISOBMFF (AVIF / M4A) and HTML masquerading as MP4 are still rejected to octet-stream.
    assert.equal(
      await inspectAttachmentMimeType(new Blob([makeFtyp('avif', 'mif1')], { type: 'video/mp4' }), 'fake.mp4'),
      'application/octet-stream',
    );
    assert.equal(
      await inspectAttachmentMimeType(new Blob([makeFtyp('M4A ', 'isom')], { type: 'video/mp4' }), 'audio.mp4'),
      'application/octet-stream',
    );
    assert.equal(
      await inspectAttachmentMimeType(new Blob(['<html>unsafe</html>'], { type: 'video/mp4' }), 'xss.mp4'),
      'application/octet-stream',
    );
  });

  it('extracts bounded visible pending candidates (capped at 20, status === pending only) and builds exact reconcile payloads', () => {
    const mkOrder = (idx: number, status: MessageMediaOrder['status'] = 'pending'): MessageMediaOrder => ({
      purchaseId: `mp_${idx.toString(16).padStart(32, '0')}`,
      kind: 'video',
      model: 'google/veo-3.1-lite',
      filename: `clip-${idx}.mp4`,
      submitDeadlineAtMs: 1798749999000,
      status,
    });

    const mixedMessages = [
      // Non-pending / non-assistant / invalid entries must be skipped:
      { id: 'msg-user', role: 'user' as const, mediaOrder: mkOrder(1, 'pending') },
      { id: 'msg-delivered', role: 'assistant' as const, mediaOrder: mkOrder(2, 'delivered') },
      { id: 'msg-failed', role: 'assistant' as const, mediaOrder: mkOrder(3, 'failed') },
      { id: 'msg-abandoned', role: 'assistant' as const, mediaOrder: mkOrder(4, 'abandoned') },
      { id: '   ', role: 'assistant' as const, mediaOrder: mkOrder(5, 'pending') },
      {
        id: 'msg-bad-id',
        role: 'assistant' as const,
        mediaOrder: { ...mkOrder(6, 'pending'), purchaseId: 'not-a-valid-purchase' },
      },
      // 25 valid pending assistant messages + 1 duplicate purchaseId:
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `msg-pending-${i + 1}`,
        role: 'assistant' as const,
        mediaOrder: mkOrder(100 + i, 'pending'),
      })),
      { id: 'msg-dup', role: 'assistant' as const, mediaOrder: mkOrder(100, 'pending') },
    ];

    const candidates = extractVisiblePendingMediaCandidates(mixedMessages);
    assert.equal(candidates.length, 20, 'Visible reconcile candidates MUST be capped at 20');
    assert.deepEqual(candidates[0], {
      assistantMessageRecordId: 'msg-pending-1',
      purchaseId: mkOrder(100).purchaseId,
    });
    assert.deepEqual(candidates[19], {
      assistantMessageRecordId: 'msg-pending-20',
      purchaseId: mkOrder(119).purchaseId,
    });
    for (const candidate of candidates) {
      assert.deepEqual(Object.keys(candidate).sort(), ['assistantMessageRecordId', 'purchaseId']);
    }

    // Deduplication within the 20-item cap:
    const deduped = extractVisiblePendingMediaCandidates([
      { id: 'msg-a', role: 'assistant', mediaOrder: mkOrder(200, 'pending') },
      { id: 'msg-b', role: 'assistant', mediaOrder: mkOrder(200, 'pending') },
      { id: 'msg-c', role: 'assistant', mediaOrder: mkOrder(201, 'pending') },
    ]);
    assert.deepEqual(deduped, [
      { assistantMessageRecordId: 'msg-a', purchaseId: mkOrder(200).purchaseId },
      { assistantMessageRecordId: 'msg-c', purchaseId: mkOrder(201).purchaseId },
    ]);

    // buildMediaReconcilePayload bounds candidates at 20 and omits candidates when conversationId is missing or empty.
    const oversized = Array.from({ length: 25 }, (_, i) => ({
      assistantMessageRecordId: `msg-${i}`,
      purchaseId: mkOrder(300 + i).purchaseId,
    }));
    const payload = buildMediaReconcilePayload({ conversationId: 'conv-abc', candidates: oversized });
    assert.equal(payload.conversationId, 'conv-abc');
    assert.equal(payload.candidates?.length, 20);
    assert.deepEqual(buildMediaReconcilePayload({ candidates: oversized }), {});
    assert.deepEqual(buildMediaReconcilePayload({ conversationId: 'conv-abc', candidates: [] }), {
      conversationId: 'conv-abc',
    });
  });

  it('suppresses overlapping 15s reconcile ticks while an earlier reconcile request is still in flight', async () => {
    const reconcileInFlightRef = { current: false };
    let startedCount = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });

    const trigger = createSingleFlightRunner(reconcileInFlightRef, async () => {
      startedCount += 1;
      if (startedCount === 1) {
        await firstBlocked;
      } else if (startedCount === 2) {
        throw new Error('transient network failure');
      }
    });

    // Tick 0 starts first reconcile request.
    const firstRun = trigger();
    assert.equal(reconcileInFlightRef.current, true);
    assert.equal(startedCount, 1);

    // Simulated 15s and 30s timer ticks while request #1 is still outstanding MUST be suppressed!
    assert.equal(await trigger(), false);
    assert.equal(await trigger(), false);
    assert.equal(startedCount, 1, 'Overlapping timer ticks must NEVER start a concurrent reconcile request');
    assert.equal(reconcileInFlightRef.current, true);

    // Release request #1 -> ref resets cleanly so next tick runs!
    releaseFirst();
    assert.equal(await firstRun, true);
    assert.equal(reconcileInFlightRef.current, false);

    // Even when a reconcile throws, the in-flight ref MUST reset so subsequent ticks still execute!
    await assert.rejects(() => trigger(), /transient network failure/);
    assert.equal(startedCount, 2);
    assert.equal(reconcileInFlightRef.current, false);

    assert.equal(await trigger(), true);
    assert.equal(startedCount, 3);
    assert.equal(reconcileInFlightRef.current, false);
  });

  it('renders 5 attachments (4 code JSON files + 5th generated PNG) and up to 16 attachments for assistant messages while keeping user messages capped at 4', () => {
    const ownerDid = 'did:dht:media-ui-attachments-owner';
    const prevSnapshot = browserData.snapshot;
    browserData.snapshot = { phase: 'connected', did: ownerDid, connection: 'active' };

    try {
      // 1. Assistant message with 4 prior code JSON files + 5th generated PNG -> ALL 5 render visibly!
      const fourJsonPlusPng: AttachmentRef[] = [
        ...Array.from({ length: 4 }, (_, i) => ({
          recordId: `code_json_${i + 1}`,
          filename: `code-output-${i + 1}.json`,
          mimeType: 'application/json',
          size: 512,
        })),
        {
          recordId: 'gen_png_5',
          filename: 'kyoto-lanterns.png',
          mimeType: 'image/png',
          size: 4096,
        },
      ];
      const assistant5Html = renderToStaticMarkup(
        createElement(MessageAttachments, {
          attachments: fourJsonPlusPng,
          ownerDid,
          autoPreview: true,
        }),
      );
      for (let i = 1; i <= 4; i += 1) {
        assert.match(assistant5Html, new RegExp(`code-output-${i}\\.json`));
      }
      assert.match(assistant5Html, /kyoto-lanterns\.png/, '5th generated PNG must render visibly on assistant message');
      assert.equal(assistant5Html.match(/class="message-attachment"/g)?.length, 5);

      // 2. Assistant message with 18 attachments -> renders up to 16 (MAX_ASSISTANT_ATTACHMENTS), excluding 17–18.
      const eighteenFiles: AttachmentRef[] = Array.from({ length: 18 }, (_, i) => ({
        recordId: `assistant_file_${i + 1}`,
        filename: i === 15 ? 'sixteenth-generated.png' : `batch-file-${i + 1}.json`,
        mimeType: i === 15 ? 'image/png' : 'application/json',
        size: 256,
      }));
      const assistant16Html = renderToStaticMarkup(
        createElement(MessageAttachments, {
          attachments: eighteenFiles,
          ownerDid,
          autoPreview: true,
          isAssistant: true,
        }),
      );
      assert.equal(assistant16Html.match(/class="message-attachment"/g)?.length, MAX_ASSISTANT_ATTACHMENTS);
      assert.match(assistant16Html, /sixteenth-generated\.png/);
      assert.doesNotMatch(assistant16Html, /batch-file-17\.json/);
      assert.doesNotMatch(assistant16Html, /batch-file-18\.json/);

      // 3. Assistant message still respects the 30 MiB aggregate byte cap (MAX_ATTACHMENTS_TOTAL_BYTES).
      const heavyFiles: AttachmentRef[] = Array.from({ length: 6 }, (_, i) => ({
        recordId: `heavy_file_${i + 1}`,
        filename: `heavy-${i + 1}.bin`,
        mimeType: 'application/octet-stream',
        size: Math.floor(MAX_ATTACHMENTS_TOTAL_BYTES / 3), // 10 MiB each -> 3 fit (30 MiB), 4th exceeds cap
      }));
      const heavyHtml = renderToStaticMarkup(
        createElement(MessageAttachments, {
          attachments: heavyFiles,
          ownerDid,
          autoPreview: true,
        }),
      );
      assert.equal(heavyHtml.match(/class="message-attachment"/g)?.length, 3);
      assert.match(heavyHtml, /heavy-3\.bin/);
      assert.doesNotMatch(heavyHtml, /heavy-4\.bin/);

      // 4. User message (autoPreview=false) stays capped at MAX_ATTACHMENTS (4).
      const userHtml = renderToStaticMarkup(
        createElement(MessageAttachments, {
          attachments: fourJsonPlusPng,
          ownerDid,
          autoPreview: false,
        }),
      );
      assert.equal(userHtml.match(/class="message-attachment"/g)?.length, MAX_ATTACHMENTS);
      for (let i = 1; i <= 4; i += 1) {
        assert.match(userHtml, new RegExp(`code-output-${i}\\.json`));
      }
      assert.doesNotMatch(userHtml, /kyoto-lanterns\.png/, 'User messages must remain capped at 4 attachments');
    } finally {
      browserData.snapshot = prevSnapshot;
    }
  });
});
