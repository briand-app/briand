import { expect, test } from '@playwright/test';
import {
  EXTERNAL_MEDIA_CATALOG,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  quoteExternalMedia,
  type ExternalMediaAspectRatio,
  type ExternalVideoDurationSeconds,
  type ExternalVideoResolution,
  type PendingMediaProjection,
} from '@briand/shared/external-media';
import {
  createBackgroundSseServer,
  DEFAULT_TEST_DATE,
  expectNoHorizontalOverflow,
  makeJob,
  mockAttachmentStore,
  mockStandardApiRoutes,
  seedConversation,
  TINY_MP4_BASE64,
  TINY_PNG_BASE64,
} from './background-api-mock';
import { mockBrowserData } from './browser-data-mock';

const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, 'base64').byteLength;
const TINY_MP4_BYTES = Buffer.from(TINY_MP4_BASE64, 'base64').byteLength;

function makeImagePendingMedia(overrides?: {
  requestId?: string;
  revision?: number;
  prompt?: string;
  aspectRatio?: ExternalMediaAspectRatio;
}): PendingMediaProjection {
  const aspectRatio = overrides?.aspectRatio ?? '1:1';
  const quote = quoteExternalMedia({
    kind: 'image',
    model: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
    aspectRatio,
    resolution: '1K',
  });
  return {
    requestId: overrides?.requestId ?? 'req-img-1',
    revision: overrides?.revision ?? 1,
    status: 'pending',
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

function makeVideoPendingMedia(overrides?: {
  requestId?: string;
  revision?: number;
  prompt?: string;
  model?: string;
  aspectRatio?: ExternalMediaAspectRatio;
  durationSeconds?: ExternalVideoDurationSeconds;
  resolution?: ExternalVideoResolution;
  generateAudio?: boolean;
}): PendingMediaProjection {
  const model = overrides?.model ?? EXTERNAL_MEDIA_CATALOG.defaultVideoModel;
  const aspectRatio = overrides?.aspectRatio ?? '16:9';
  const durationSeconds = overrides?.durationSeconds ?? 4;
  const resolution = overrides?.resolution ?? '720p';
  const quote = quoteExternalMedia({
    kind: 'video',
    model,
    aspectRatio,
    durationSeconds,
    resolution,
    ...(overrides?.generateAudio !== undefined ? { generateAudio: overrides.generateAudio } : {}),
  });
  return {
    requestId: overrides?.requestId ?? 'req-vid-1',
    revision: overrides?.revision ?? 1,
    status: 'pending',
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

test('image approval card shows honest disclosure, non-blocking PII warning, sends exact quote binding, and renders generated PNG inline', async ({
  page,
}) => {
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const approvalPayloads: Array<{ jobId: string; body: any }> = [];
  const purchaseId = 'mp_11111111111111111111111111111111';

  const conversation = seedConversation(records, { id: 'conv-media-img', title: 'Lighthouse illustration' }, [
    { id: 'msg-img-u1', logicalId: 'job-img-1-user', role: 'user', content: 'Paint a watercolor lighthouse.' },
  ]);
  const userMessage = records.message[0];

  const turnJob = makeJob({
    id: 'job-img-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'media_draft_staged',
    error: {
      code: MEDIA_GENERATION_APPROVAL_WAIT_CODE,
      message: 'Review and approve external media generation before Briand sends this prompt.',
    },
    progress: {
      conversation,
      userMessage,
      pendingMedia: makeImagePendingMedia(),
    },
  });
  const jobs: any[] = [turnJob];

  await mockAttachmentStore(page, {
    'att-img-1': { filename: 'lighthouse.png', mimeType: 'image/png', base64: TINY_PNG_BASE64 },
  });
  await mockBrowserData(page, { connected: true });
  await mockStandardApiRoutes(page, records, {
    requests,
    background: {
      jobs,
      onMediaApproval: (jobId, body) => {
        approvalPayloads.push({ jobId, body });
        const assistantMessage = {
          id: 'msg-img-a1',
          logicalId: `${jobId}-assistant`,
          conversationId: conversation.id,
          role: 'assistant',
          content: 'Here is your generated lighthouse image (charged $0.05).',
          createdAt: DEFAULT_TEST_DATE,
          attachments: [
            {
              recordId: 'att-img-1',
              filename: 'lighthouse.png',
              mimeType: 'image/png',
              size: TINY_PNG_BYTES,
            },
          ],
          mediaOrder: {
            purchaseId,
            kind: 'image',
            model: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
            filename: 'lighthouse.png',
            submitDeadlineAtMs: Date.now() + 300_000,
            status: 'delivered',
          },
        };
        records.message.push(assistantMessage);
        Object.assign(turnJob, {
          status: 'succeeded',
          stage: 'completed',
          error: undefined,
          progress: { conversation, userMessage },
          result: { conversation, userMessage, assistantMessage },
        });
        return { status: 202, body: { job: turnJob, replayed: false } };
      },
    },
  });

  await page.goto(`/?conversation=${conversation.id}`);

  const card = page.getByRole('article', { name: 'Approve external image generation' });
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Ready to create image' })).toBeVisible();
  await expect(card.locator('.media-enclave-pill')).toContainText('Leaves enclave (OpenRouter)');
  await expect(card.locator('.media-model-badge')).toHaveText('Gemini Nano Banana 3 · 1K');
  await expect(card.getByLabel('Video model')).toHaveCount(0);
  await expect(card.locator('input[type="checkbox"]')).toHaveCount(0);

  // Honest disclosure without false zero-identity claims.
  await expect(card.locator('.media-approval-disclosure')).toContainText(
    'Briand’s Cloudflare proxy, OpenRouter, and Google (Google Vertex / Google AI Studio) will receive this prompt',
  );
  await expect(card.locator('.media-approval-disclosure')).toContainText(
    'No chat history, memories, or Briand account ID are attached.',
  );
  await expect(card.locator('.media-approval-disclosure')).toContainText(
    'Uses ~1% of weekly Image allowance (up to 4% max).',
  );
  await expect(card).not.toContainText(/\$\d|credits/i);
  await expect(card).not.toContainText(/zero identity/i);

  // Details drawer starts collapsed and expands on toggle.
  const details = card.locator('details.media-approval-details');
  await expect(details).not.toHaveAttribute('open', '');
  await details.locator('summary').click();
  await expect(details).toHaveAttribute('open', '');
  await expect(details).toContainText(EXTERNAL_MEDIA_CATALOG.catalogVersion);
  await expect(details).toContainText('google-vertex, google-ai-studio');
  await expect(details).toContainText('data_collection: deny');
  await details.locator('summary').click();
  await expect(details).not.toHaveAttribute('open', '');

  // Switch aspect ratio and edit prompt to trigger non-blocking PII warning.
  await card.getByLabel('Image aspect ratio').selectOption('16:9');
  const editedPrompt = 'Watercolor lighthouse poster featuring contact hello@example.com on the plaque';
  await card.getByLabel('Image prompt').fill(editedPrompt);

  const piiBanner = card.locator('.media-approval-warning');
  await expect(piiBanner).toBeVisible();
  await expect(piiBanner).toContainText('Heads up: prompt appears to contain an email address — edit if unintended.');

  const approveButton = card.getByRole('button', { name: 'Approve & create image' });
  await expect(approveButton).toBeEnabled();
  await approveButton.click();

  await expect.poll(() => approvalPayloads.length).toBe(1);
  const expectedQuote = quoteExternalMedia({
    kind: 'image',
    model: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
    aspectRatio: '16:9',
    resolution: '1K',
  });
  expect(approvalPayloads[0]).toEqual({
    jobId: 'job-img-1',
    body: {
      requestId: 'req-img-1',
      revision: 1,
      action: 'approve',
      prompt: editedPrompt,
      model: expectedQuote.model,
      aspectRatio: '16:9',
      resolution: '1K',
      filename: 'lighthouse.png',
      expectedCatalogVersion: expectedQuote.catalogVersion,
      expectedCeilingMicroUsd: expectedQuote.ceilingMicroUsd,
      expectedProviderOnly: ['google-vertex', 'google-ai-studio'],
      expectedDataCollection: 'deny',
    },
  });
  expect('durationSeconds' in approvalPayloads[0].body).toBe(false);
  expect('generateAudio' in approvalPayloads[0].body).toBe(false);

  // Approval card clears and generated PNG renders inline in the assistant reply.
  await expect(card).toHaveCount(0);
  const assistant = page.locator('.message-assistant').first();
  await expect(assistant).toContainText('Here is your generated lighthouse image (charged $0.05).');
  const inlineImg = assistant.locator('img.message-attachment-image-inline[alt="lighthouse.png"]');
  await expect(inlineImg).toBeVisible();
  await expect.poll(() => inlineImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(assistant.getByRole('button', { name: 'Download lighthouse.png' })).toBeVisible();
  await expect(assistant.locator('.attachment-error')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test('video approval exercises 3-model picker, clamping, audio switch, 409 STALE_MEDIA_QUOTE refresh, MediaGenerationCard progress, and inline video delivery', async ({
  page,
}) => {
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const approvalPayloads: Array<{ jobId: string; body: any }> = [];
  const reconcilePayloads: any[] = [];
  const purchaseId = 'mp_22222222222222222222222222222222';

  const conversation = seedConversation(records, { id: 'conv-media-vid', title: 'Forest stream video' }, [
    { id: 'msg-vid-u1', logicalId: 'job-vid-1-user', role: 'user', content: 'Create a short forest stream video.' },
  ]);
  const userMessage = records.message[0];

  const turnJob = makeJob({
    id: 'job-vid-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'media_draft_staged',
    error: {
      code: MEDIA_GENERATION_APPROVAL_WAIT_CODE,
      message: 'Review and approve external media generation before Briand sends this prompt.',
    },
    progress: {
      conversation,
      userMessage,
      pendingMedia: makeVideoPendingMedia({
        model: 'google/veo-3.1-lite',
        durationSeconds: 4,
        aspectRatio: '16:9',
        resolution: '720p',
      }),
    },
  });
  const jobs: any[] = [turnJob];
  const mediaOrders: any[] = [];

  const refreshedPending = makeVideoPendingMedia({
    requestId: 'req-vid-1',
    revision: 2,
    model: 'bytedance/seedance-2.6-flash',
    durationSeconds: 5,
    aspectRatio: '16:9',
    resolution: '1080p',
    generateAudio: false,
  });

  await mockAttachmentStore(page, {
    'att-vid-1': { filename: 'forest-stream.mp4', mimeType: 'video/mp4', base64: TINY_MP4_BASE64 },
  });
  await mockBrowserData(page, { connected: true });
  await mockStandardApiRoutes(page, records, {
    requests,
    background: {
      jobs,
      mediaOrders,
      onReconcileMediaOrders: body => {
        reconcilePayloads.push(body);
        return {
          status: 200,
          body: { orders: mediaOrders, activeCount: mediaOrders.length, externalMediaEnabled: true },
        };
      },
      onMediaApproval: (jobId, body) => {
        approvalPayloads.push({ jobId, body });
        if (approvalPayloads.length === 1) {
          turnJob.progress = { conversation, userMessage, pendingMedia: refreshedPending };
          turnJob.updatedAt = '2026-11-15T00:01:00Z';
          return {
            status: 409,
            body: {
              code: 'STALE_MEDIA_QUOTE',
              error: 'Pricing or provider terms updated. Review the refreshed terms below.',
              pendingMedia: refreshedPending,
              job: turnJob,
            },
          };
        }

        const placeholderMessage = {
          id: 'msg-vid-a1',
          logicalId: `${jobId}-assistant`,
          conversationId: conversation.id,
          role: 'assistant',
          content: 'Creating your video…',
          createdAt: DEFAULT_TEST_DATE,
          mediaOrder: {
            purchaseId,
            kind: 'video',
            model: 'bytedance/seedance-2.6-flash',
            filename: 'forest-stream.mp4',
            submitDeadlineAtMs: Date.now() + 300_000,
            status: 'pending',
          },
        };
        records.message.push(placeholderMessage);
        Object.assign(turnJob, {
          status: 'succeeded',
          stage: 'completed',
          updatedAt: '2026-11-15T00:02:00Z',
          error: undefined,
          progress: { conversation, userMessage },
          result: { conversation, userMessage, assistantMessage: placeholderMessage },
        });
        const mediaJob = makeJob({
          id: 'job-media-vid-1',
          kind: 'media.generate',
          title: 'Create video',
          status: 'running',
          stage: 'rendering',
          updatedAt: '2026-11-15T00:02:01Z',
          progress: {
            mediaProgress: {
              purchaseId,
              kind: 'video',
              model: 'bytedance/seedance-2.6-flash',
              filename: 'forest-stream.mp4',
              conversationId: conversation.id,
              assistantMessageRecordId: placeholderMessage.id,
              stage: 'rendering',
              mode: 'submit_and_deliver',
            },
          },
        });
        jobs.push(mediaJob);
        mediaOrders.push({
          purchaseId,
          kind: 'video',
          model: 'bytedance/seedance-2.6-flash',
          filename: 'forest-stream.mp4',
          conversationId: conversation.id,
          assistantMessageRecordId: placeholderMessage.id,
          submitDeadlineAtMs: placeholderMessage.mediaOrder.submitDeadlineAtMs,
          createdAt: DEFAULT_TEST_DATE,
          jobId: mediaJob.id,
          jobStatus: 'running',
          stage: 'rendering',
          mode: 'submit_and_deliver',
        });
        return { status: 202, body: { job: turnJob, replayed: false } };
      },
    },
  });

  const sse = await createBackgroundSseServer(page);
  try {
    await page.goto(`/?conversation=${conversation.id}`);
    await expect.poll(() => sse.clients.size).toBe(1);

    const card = page.getByRole('article', { name: 'Approve external video generation' });
    await expect(card).toBeVisible();
    await expect(card.getByRole('heading', { name: 'Ready to create video' })).toBeVisible();

    // 1) Veo 3.1 Lite initial state: 4s, 16:9, audio toggle switch ("Audio on"), Google Vertex disclosure.
    const modelSelect = card.getByLabel('Video model');
    const durationSelect = card.getByLabel('Video duration');
    const resolutionSelect = card.getByLabel('Video resolution');
    const aspectSelect = card.getByLabel('Video aspect ratio');
    await expect(modelSelect).toHaveValue('google/veo-3.1-lite');
    await expect(durationSelect).toHaveValue('4');
    await expect(aspectSelect).toHaveValue('16:9');
    const veoAudioSwitch = card.getByRole('switch');
    await expect(veoAudioSwitch).toBeVisible();
    await expect(veoAudioSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(veoAudioSwitch).toContainText('Audio on');
    await expect(card.locator('.media-approval-disclosure')).toContainText('Google (Google Vertex)');
    await expect(card.locator('.media-approval-cost')).toHaveText('Uses ~3% of weekly Video allowance (up to 4% max).');

    // Toggle Veo 3.1 Lite audio off -> impact updates cleanly to mute percentage, then toggle back on.
    await veoAudioSwitch.click();
    await expect(veoAudioSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(card.locator('.media-approval-cost')).toHaveText('Uses ~2% of weekly Video allowance (up to 3% max).');
    await veoAudioSwitch.click();
    await expect(veoAudioSwitch).toHaveAttribute('aria-checked', 'true');

    // 2) Switch to FLUX 3.1 Video: duration 4s clamps -> 5s, Black Forest Labs disclosure + impact update, no audio switch.
    await modelSelect.selectOption('black-forest-labs/flux-3-1-video');
    await expect(durationSelect).toHaveValue('5');
    await expect(card.locator('.media-approval-disclosure')).toContainText('Black Forest Labs');
    await expect(card.locator('.media-approval-cost')).toHaveText('Uses ~7% of weekly Video allowance (up to 9% max).');
    await expect(card.locator('.media-audio-badge')).toContainText('Includes audio');
    await expect(card.getByRole('switch')).toHaveCount(0);
    const details = card.locator('details.media-approval-details');
    await details.locator('summary').click();
    await expect(details).toContainText('black-forest-labs');
    await expect(details).toContainText('quality (low)');
    await details.locator('summary').click();

    // Select a FLUX-supported 4:3 aspect ratio, then switch back to Veo 3.1 Lite to verify clamping (4:3 -> 16:9, 5s -> 4s).
    await aspectSelect.selectOption('4:3');
    await expect(aspectSelect).toHaveValue('4:3');
    await modelSelect.selectOption('google/veo-3.1-lite');
    await expect(aspectSelect).toHaveValue('16:9');
    await expect(durationSelect).toHaveValue('4');

    // 3) Switch to Seedance 2.6 Flash: audio switch renders & toggles, ByteDance (Seed) disclosure & token-billed estimate.
    await modelSelect.selectOption('bytedance/seedance-2.6-flash');
    await durationSelect.selectOption('5');
    await expect(card.locator('.media-approval-disclosure')).toContainText('ByteDance (Seed)');
    const audioSwitch = card.getByRole('switch');
    await expect(audioSwitch).toBeVisible();
    await expect(audioSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(audioSwitch).toContainText('Audio on');
    await expect(card.locator('.media-approval-cost')).toHaveText(
      'Uses ~7% (est.) of weekly Video allowance (up to 12% max).',
    );
    await audioSwitch.click();
    await expect(audioSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(audioSwitch).toContainText('Muted');
    await expect(card.locator('.media-approval-cost')).toHaveText(
      'Uses ~7% (est.) of weekly Video allowance (up to 12% max).',
    );

    // 4) Edit prompt and trigger 409 STALE_MEDIA_QUOTE on first approval click.
    const customPrompt = 'Edited prompt: autumn leaves drifting slowly across clear stream';
    await card.getByLabel('Video prompt').fill(customPrompt);
    await card.getByRole('button', { name: 'Approve & create video' }).click();

    await expect.poll(() => approvalPayloads.length).toBe(1);
    expect(approvalPayloads[0].body).toMatchObject({
      requestId: 'req-vid-1',
      revision: 1,
      action: 'approve',
      prompt: customPrompt,
      model: 'bytedance/seedance-2.6-flash',
      durationSeconds: 5,
      resolution: '720p',
      aspectRatio: '16:9',
      generateAudio: false,
      expectedProviderOnly: ['seed'],
      expectedCeilingMicroUsd: 850_000,
    });

    // Refreshed card displays stale-quote notice, keeps edited prompt, and updates quote to revision 2 (1080p muted -> $1.50 ceiling).
    await expect(card.locator('.media-approval-notice')).toContainText('Pricing or provider terms updated.');
    await expect(card.getByLabel('Video prompt')).toHaveValue(customPrompt);
    await expect(resolutionSelect).toHaveValue('1080p');
    await expect(card.locator('.media-approval-cost')).toHaveText(
      'Uses ~14% (est.) of weekly Video allowance (up to 20% max).',
    );
    await expect(card).not.toContainText(/\$\d|credits/i);

    // 5) Approve refreshed revision 2 -> MediaGenerationCard progress appears & reconcile fires with visible candidate.
    await card.getByRole('button', { name: 'Approve & create video' }).click();
    await expect.poll(() => approvalPayloads.length).toBe(2);
    expect(approvalPayloads[1].body).toMatchObject({
      requestId: 'req-vid-1',
      revision: 2,
      action: 'approve',
      prompt: customPrompt,
      model: 'bytedance/seedance-2.6-flash',
      durationSeconds: 5,
      resolution: '1080p',
      aspectRatio: '16:9',
      generateAudio: false,
      expectedProviderOnly: ['seed'],
      expectedCeilingMicroUsd: refreshedPending.draft.quote.ceilingMicroUsd,
      expectedDataCollection: 'deny',
    });

    await expect(card).toHaveCount(0);
    const progressCard = page.getByRole('article', { name: 'Video generation in progress' });
    await expect(progressCard).toBeVisible();
    await expect(progressCard).toHaveAttribute('data-purchase-id', purchaseId);
    await expect(progressCard).toContainText('Rendering video…');
    await expect(progressCard).toContainText('Seedance 2.6 Flash · forest-stream.mp4');
    await expect(progressCard.getByRole('button', { name: 'Stop waiting' })).toBeVisible();

    await expect.poll(() => reconcilePayloads.length).toBeGreaterThanOrEqual(1);
    expect(reconcilePayloads[0]).toEqual({
      conversationId: conversation.id,
      candidates: [{ assistantMessageRecordId: 'msg-vid-a1', purchaseId }],
    });

    // 6) Simulate delivery over SSE -> MediaGenerationCard clears and inline <video controls> renders cleanly.
    const assistantMsg = records.message.find(m => m.id === 'msg-vid-a1')!;
    assistantMsg.content = 'Here is your generated forest stream video (charged $0.40).';
    assistantMsg.mediaOrder = { ...assistantMsg.mediaOrder, status: 'delivered' };
    assistantMsg.attachments = [
      {
        recordId: 'att-vid-1',
        filename: 'forest-stream.mp4',
        mimeType: 'video/mp4',
        size: TINY_MP4_BYTES,
      },
    ];
    const mediaJob = jobs.find(job => job.id === 'job-media-vid-1')!;
    mediaJob.status = 'succeeded';
    mediaJob.stage = 'completed';
    mediaJob.updatedAt = '2026-11-15T00:02:15Z';
    mediaOrders.length = 0;

    sse.send({ topic: 'jobs', jobs });
    sse.send({ topic: 'media' });

    await expect(progressCard).toHaveCount(0);
    const assistant = page.locator('.message-assistant').first();
    await expect(assistant).toContainText('Here is your generated forest stream video (charged $0.40).');
    const inlineVideo = assistant.locator('video.message-attachment-video-inline');
    await expect(inlineVideo).toBeVisible();
    await expect(inlineVideo).toHaveAttribute('controls', '');
    await expect(inlineVideo).toHaveAttribute('src', /^blob:/);
    await expect.poll(() => inlineVideo.evaluate(el => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await expect(assistant.locator('.attachment-error')).toHaveCount(0);
    await expect(assistant.getByRole('button', { name: 'Download forest-stream.mp4' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  } finally {
    sse.close();
  }
});

test('Cancel on approval card and Stop waiting on MediaGenerationCard send exact requests and update UI cleanly', async ({
  page,
}) => {
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [] };
  const approvalPayloads: Array<{ jobId: string; body: any }> = [];
  const stopWaitingCalls: Array<{ purchaseId: string; body: any }> = [];

  const cancelConv = seedConversation(records, { id: 'conv-media-cancel', title: 'Cancel image draft' }, [
    { id: 'msg-cancel-u1', logicalId: 'job-cancel-1-user', role: 'user', content: 'Draw a quick logo.' },
  ]);
  const cancelUserMsg = records.message.at(-1)!;
  const cancelTurnJob = makeJob({
    id: 'job-cancel-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'media_draft_staged',
    error: {
      code: MEDIA_GENERATION_APPROVAL_WAIT_CODE,
      message: 'Review and approve external media generation before Briand sends this prompt.',
    },
    progress: {
      conversation: cancelConv,
      userMessage: cancelUserMsg,
      pendingMedia: makeImagePendingMedia({ requestId: 'req-cancel-1', revision: 3 }),
    },
  });

  const stopPurchaseId = 'mp_33333333333333333333333333333333';
  const stopConv = seedConversation(records, { id: 'conv-media-stop', title: 'Stop pending video' }, [
    { id: 'msg-stop-u1', logicalId: 'job-stop-user', role: 'user', content: 'Create a sunset timelapse video.' },
    {
      id: 'msg-stop-a1',
      logicalId: 'job-stop-assistant',
      role: 'assistant',
      content: 'Creating your video…',
      mediaOrder: {
        purchaseId: stopPurchaseId,
        kind: 'video',
        model: 'google/veo-3.1-lite',
        filename: 'sunset.mp4',
        submitDeadlineAtMs: Date.now() + 300_000,
        status: 'pending',
      },
    },
  ]);
  const runningVideoJob = makeJob({
    id: 'job-stop-media-1',
    kind: 'media.generate',
    title: 'Create video',
    status: 'running',
    stage: 'rendering',
    progress: {
      mediaProgress: {
        purchaseId: stopPurchaseId,
        kind: 'video',
        model: 'google/veo-3.1-lite',
        filename: 'sunset.mp4',
        conversationId: stopConv.id,
        assistantMessageRecordId: 'msg-stop-a1',
        stage: 'rendering',
        mode: 'submit_and_deliver',
      },
    },
  });
  const jobs: any[] = [cancelTurnJob, runningVideoJob];
  const mediaOrders: any[] = [
    {
      purchaseId: stopPurchaseId,
      kind: 'video',
      model: 'google/veo-3.1-lite',
      filename: 'sunset.mp4',
      conversationId: stopConv.id,
      assistantMessageRecordId: 'msg-stop-a1',
      submitDeadlineAtMs: Date.now() + 300_000,
      createdAt: DEFAULT_TEST_DATE,
      jobId: runningVideoJob.id,
      jobStatus: 'running',
      stage: 'rendering',
      mode: 'submit_and_deliver',
    },
  ];

  await mockBrowserData(page, { connected: true });
  await mockStandardApiRoutes(page, records, {
    background: {
      jobs,
      mediaOrders,
      onMediaApproval: (jobId, body) => {
        approvalPayloads.push({ jobId, body });
        const cancelledReply = {
          id: 'msg-cancel-a1',
          logicalId: `${jobId}-assistant`,
          conversationId: cancelConv.id,
          role: 'assistant',
          content: 'Okay, I cancelled the image request — nothing was sent or charged.',
          createdAt: DEFAULT_TEST_DATE,
        };
        records.message.push(cancelledReply);
        Object.assign(cancelTurnJob, {
          status: 'succeeded',
          stage: 'completed',
          updatedAt: '2026-11-15T00:03:00Z',
          error: undefined,
          progress: { conversation: cancelConv, userMessage: cancelUserMsg },
          result: { conversation: cancelConv, userMessage: cancelUserMsg, assistantMessage: cancelledReply },
        });
        return { status: 202, body: { job: cancelTurnJob, replayed: false } };
      },
      onStopWaitingMediaOrder: (purchaseId, body) => {
        stopWaitingCalls.push({ purchaseId, body });
        const targetMsg = records.message.find(m => m.id === 'msg-stop-a1')!;
        targetMsg.content =
          'Stopped waiting — the request was already sent, so it may count against your weekly allowance.';
        targetMsg.mediaOrder = { ...targetMsg.mediaOrder, status: 'abandoned' };
        runningVideoJob.status = 'cancelled';
        runningVideoJob.stage = 'cancelled';
        runningVideoJob.updatedAt = '2026-11-15T00:04:00Z';
        mediaOrders.length = 0;
        return {
          status: 200,
          body: {
            purchaseId,
            outcome: 'already_reserved',
            billedMayApply: true,
            message: 'Stopped waiting in chat.',
          },
        };
      },
    },
  });

  // Part 1: Cancel on approval card.
  await page.goto(`/?conversation=${cancelConv.id}`);
  const approvalCard = page.getByRole('article', { name: 'Approve external image generation' });
  await expect(approvalCard).toBeVisible();
  await approvalCard.getByRole('button', { name: 'Cancel', exact: true }).click();

  await expect.poll(() => approvalPayloads.length).toBe(1);
  expect(approvalPayloads[0]).toEqual({
    jobId: 'job-cancel-1',
    body: {
      action: 'cancel',
      requestId: 'req-cancel-1',
      revision: 3,
    },
  });
  await expect(approvalCard).toHaveCount(0);
  await expect(page.locator('.message-assistant')).toContainText(
    'Okay, I cancelled the image request — nothing was sent or charged.',
  );

  // Part 2: Stop waiting on pending MediaGenerationCard.
  await page.goto(`/?conversation=${stopConv.id}`);
  const progressCard = page.getByRole('article', { name: 'Video generation in progress' });
  await expect(progressCard).toBeVisible();
  await expect(progressCard).toHaveAttribute('data-purchase-id', stopPurchaseId);
  await expect(progressCard).toContainText('Rendering video…');
  await progressCard.getByRole('button', { name: 'Stop waiting' }).click();

  await expect.poll(() => stopWaitingCalls.length).toBe(1);
  expect(stopWaitingCalls[0]).toEqual({
    purchaseId: stopPurchaseId,
    body: {
      conversationId: stopConv.id,
      assistantMessageRecordId: 'msg-stop-a1',
    },
  });
  await expect(progressCard).toHaveCount(0);
  await expect(page.locator('.message-assistant')).toContainText(
    'Stopped waiting — the request was already sent, so it may count against your weekly allowance.',
  );
  await expectNoHorizontalOverflow(page);
});

test('assistant message with 4 prior JSON files and a 5th generated PNG displays all 5 attachments cleanly', async ({
  page,
}) => {
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [] };
  const jsonFiles = [
    { id: 'att-json-1', filename: 'q1-metrics.json', text: '{"quarter":"Q1","revenue":120000}' },
    { id: 'att-json-2', filename: 'q2-metrics.json', text: '{"quarter":"Q2","revenue":145000}' },
    { id: 'att-json-3', filename: 'q3-metrics.json', text: '{"quarter":"Q3","revenue":162000}' },
    { id: 'att-json-4', filename: 'q4-metrics.json', text: '{"quarter":"Q4","revenue":189000}' },
  ];

  const conv = seedConversation(records, { id: 'conv-five-attachments', title: 'Quarterly exports & visual' }, [
    { id: 'msg-five-u1', role: 'user', content: 'Export all 4 quarters as JSON and generate a summary image.' },
    {
      id: 'msg-five-a1',
      role: 'assistant',
      content: 'Here are all four quarterly JSON exports along with the generated summary illustration.',
      attachments: [
        ...jsonFiles.map(file => ({
          recordId: file.id,
          filename: file.filename,
          mimeType: 'application/json',
          size: Buffer.byteLength(file.text, 'utf8'),
        })),
        {
          recordId: 'att-png-5',
          filename: 'annual-summary.png',
          mimeType: 'image/png',
          size: TINY_PNG_BYTES,
        },
      ],
    },
  ]);

  await mockAttachmentStore(page, {
    ...Object.fromEntries(
      jsonFiles.map(file => [file.id, { filename: file.filename, mimeType: 'application/json', text: file.text }]),
    ),
    'att-png-5': { filename: 'annual-summary.png', mimeType: 'image/png', base64: TINY_PNG_BASE64 },
  });
  await mockBrowserData(page, { connected: true });
  await mockStandardApiRoutes(page, records, { background: {} });

  await page.goto(`/?conversation=${conv.id}`);

  const assistant = page.locator('.message-assistant').first();
  await expect(assistant).toContainText('Here are all four quarterly JSON exports');
  const list = assistant.getByRole('list', { name: 'Message attachments' });
  await expect(list.locator('li')).toHaveCount(5);

  for (const file of jsonFiles) {
    await expect(list).toContainText(file.filename);
    await expect(assistant.getByRole('button', { name: `Download ${file.filename}` })).toBeVisible();
  }

  const inlinePng = assistant.locator('img.message-attachment-image-inline[alt="annual-summary.png"]');
  await expect(inlinePng).toBeVisible();
  await expect.poll(() => inlinePng.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(assistant.getByRole('button', { name: 'Download annual-summary.png' })).toBeVisible();
  await expect(assistant.locator('.attachment-error')).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});
