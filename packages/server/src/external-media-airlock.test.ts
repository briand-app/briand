import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { MAX_ASSISTANT_ATTACHMENTS, MAX_ATTACHMENTS_TOTAL_BYTES, type AttachmentRef } from '@briand/shared/attachments';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  EXTERNAL_MEDIA_CATALOG,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  quoteExternalMedia,
  type ActiveMediaPointer,
  type MessageMediaOrder,
  type PendingMediaProjection,
} from '@briand/shared/external-media';
import { findModule } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import express from 'express';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobRunner, JobExecutionError } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { createBackgroundRouter } from './background-routes.js';
import { BackgroundWorkspace } from './background-workspace.js';
import {
  ExternalMediaProxyClient,
  ExternalMediaProxyError,
  InMemoryActiveMediaPointerStore,
  externalMediaOperationId,
  externalMediaUploadId,
  normalizeFilenameWithMime,
  patchMediaResultOntoMessage,
  type AckImageDeliveryResult,
  type CancelPurchaseProxyRequest,
  type CancelPurchaseProxyResponse,
  type ExternalMediaProxy,
  type ImageGenerateProxyRequest,
  type ImageGenerateProxyResponse,
  type StoredProxyMediaPurchase,
  type VideoSubmitProxyRequest,
  type VideoSubmitProxyResponse,
} from './external-media/index.js';
import { TurnError } from './http-error.js';
import {
  TINY_PNG,
  TINY_PNG_BASE64,
  allowAllSafety,
  createStubInference,
  createWorkspaceTestEnv,
  execTool,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';

function makeMinimalMp4(extraBytes = 0): Uint8Array {
  // Valid 24-byte ftyp box (`isom` major brand) + optional padding bytes.
  const header = Uint8Array.from([
    0x00,
    0x00,
    0x00,
    0x18, // box size = 24
    0x66,
    0x74,
    0x79,
    0x70, // 'ftyp'
    0x69,
    0x73,
    0x6f,
    0x6d, // 'isom'
    0x00,
    0x00,
    0x02,
    0x00, // minor version
    0x69,
    0x73,
    0x6f,
    0x6d, // compat 'isom'
    0x6d,
    0x70,
    0x34,
    0x31, // compat 'mp41'
  ]);
  if (extraBytes <= 0) return header;
  const out = new Uint8Array(header.byteLength + extraBytes);
  out.set(header, 0);
  return out;
}

const TINY_MP4 = makeMinimalMp4(64);

class FakeMediaProxy implements ExternalMediaProxy {
  readonly purchases = new Map<string, StoredProxyMediaPurchase>();
  readonly imageCalls: ImageGenerateProxyRequest[] = [];
  readonly ackCalls: string[] = [];
  readonly videoSubmitCalls: VideoSubmitProxyRequest[] = [];
  readonly getPurchaseCalls: Array<{ purchaseId: string; poll?: boolean }> = [];
  readonly downloadCalls: string[] = [];
  readonly cancelCalls: Array<{ purchaseId: string; body: CancelPurchaseProxyRequest }> = [];

  onGenerateImage?: (req: ImageGenerateProxyRequest) => Promise<ImageGenerateProxyResponse>;
  onAckImageDelivery?: (purchaseId: string) => Promise<AckImageDeliveryResult>;
  onSubmitVideo?: (req: VideoSubmitProxyRequest) => Promise<VideoSubmitProxyResponse>;
  onGetPurchase?: (purchaseId: string, poll?: boolean, signal?: AbortSignal) => Promise<StoredProxyMediaPurchase>;
  onDownloadVideo?: (purchaseId: string) => Promise<{ bytes: Uint8Array; contentType?: string }>;
  onCancelPurchase?: (purchaseId: string, body: CancelPurchaseProxyRequest) => Promise<CancelPurchaseProxyResponse>;

  async generateImage(req: ImageGenerateProxyRequest): Promise<ImageGenerateProxyResponse> {
    this.imageCalls.push(req);
    if (this.onGenerateImage) return this.onGenerateImage(req);
    const purchase: StoredProxyMediaPurchase = {
      purchaseId: req.purchaseId,
      kind: 'image',
      model: req.model,
      catalogVersion: req.catalogVersion,
      providerOnly: [...req.providerOnly],
      dataCollection: 'deny',
      approvalDigest: req.approvalDigest,
      submitDeadlineAtMs: req.submitDeadlineAtMs,
      ceilingMicroUsd: req.expectedCeilingMicroUsd,
      estimatedMicroUsd: 50_000,
      billing: 'reserved',
      userDebitMicroUsd: 48_000,
      provider: 'completed',
    };
    this.purchases.set(req.purchaseId, purchase);
    return {
      outcome: 'completed',
      purchaseId: req.purchaseId,
      model: req.model,
      b64Json: TINY_PNG_BASE64,
      ceilingMicroUsd: req.expectedCeilingMicroUsd,
      userDebitMicroUsd: 48_000,
      settlement: 'pending_ack',
    };
  }

  async ackImageDelivery(purchaseId: string): Promise<AckImageDeliveryResult> {
    this.ackCalls.push(purchaseId);
    if (this.onAckImageDelivery) return this.onAckImageDelivery(purchaseId);
    const existing = this.purchases.get(purchaseId);
    if (existing && existing.kind === 'image' && existing.billing === 'reserved') {
      const settled: StoredProxyMediaPurchase = {
        ...existing,
        billing: 'settled',
        billingReason: 'completed',
      };
      this.purchases.set(purchaseId, settled);
      return { purchase: settled };
    }
    if (existing) {
      return { purchase: { ...existing } };
    }
    const synthetic: StoredProxyMediaPurchase = {
      purchaseId,
      kind: 'image',
      model: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
      catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
      providerOnly: ['google-vertex', 'google-ai-studio'],
      dataCollection: 'deny',
      submitDeadlineAtMs: Date.now() + 300_000,
      ceilingMicroUsd: 150_000,
      estimatedMicroUsd: 50_000,
      billing: 'settled',
      billingReason: 'completed',
      userDebitMicroUsd: 48_000,
      provider: 'completed',
    };
    return { purchase: synthetic };
  }

  async submitVideo(req: VideoSubmitProxyRequest): Promise<VideoSubmitProxyResponse> {
    this.videoSubmitCalls.push(req);
    if (this.onSubmitVideo) return this.onSubmitVideo(req);
    const existing = this.purchases.get(req.purchaseId);
    if (existing) {
      if (existing.billingReason === 'closed_unsubmitted') {
        throw new ExternalMediaProxyError(409, 'PURCHASE_BINDING_CONFLICT', 'Purchase was closed before sending.');
      }
      return { outcome: 'existing', purchase: existing };
    }
    const purchase: StoredProxyMediaPurchase = {
      purchaseId: req.purchaseId,
      kind: 'video',
      model: req.model,
      catalogVersion: req.catalogVersion,
      providerOnly: [...req.providerOnly],
      dataCollection: 'deny',
      approvalDigest: req.approvalDigest,
      submitDeadlineAtMs: req.submitDeadlineAtMs,
      ceilingMicroUsd: req.expectedCeilingMicroUsd,
      estimatedMicroUsd: 300_000,
      billing: 'reserved',
      provider: 'accepted',
      providerJobId: `vid_${req.purchaseId.slice(3, 15)}`,
    };
    this.purchases.set(req.purchaseId, purchase);
    return { outcome: 'accepted', purchase };
  }

  async getPurchase(
    purchaseId: string,
    options?: { poll?: boolean; signal?: AbortSignal },
  ): Promise<StoredProxyMediaPurchase> {
    this.getPurchaseCalls.push({ purchaseId, poll: options?.poll });
    if (this.onGetPurchase) return this.onGetPurchase(purchaseId, options?.poll, options?.signal);
    const found = this.purchases.get(purchaseId);
    if (!found) {
      throw new ExternalMediaProxyError(404, 'MEDIA_PURCHASE_NOT_FOUND', 'Purchase not found.');
    }
    return { ...found };
  }

  async downloadVideoContent(purchaseId: string): Promise<{ bytes: Uint8Array; contentType?: string }> {
    this.downloadCalls.push(purchaseId);
    if (this.onDownloadVideo) return this.onDownloadVideo(purchaseId);
    return { bytes: TINY_MP4, contentType: 'video/mp4' };
  }

  async cancelPurchase(purchaseId: string, body: CancelPurchaseProxyRequest): Promise<CancelPurchaseProxyResponse> {
    this.cancelCalls.push({ purchaseId, body });
    if (this.onCancelPurchase) return this.onCancelPurchase(purchaseId, body);
    const existing = this.purchases.get(purchaseId);
    if (!existing) {
      const closed: StoredProxyMediaPurchase = {
        purchaseId,
        kind: body.kind ?? 'video',
        model: body.model ?? EXTERNAL_MEDIA_CATALOG.defaultVideoModel,
        catalogVersion: body.catalogVersion ?? EXTERNAL_MEDIA_CATALOG.catalogVersion,
        providerOnly: ['google-vertex'],
        dataCollection: 'deny',
        submitDeadlineAtMs: Date.now(),
        ceilingMicroUsd: 400_000,
        estimatedMicroUsd: 300_000,
        billing: 'released',
        billingReason: 'closed_unsubmitted',
        userDebitMicroUsd: 0,
        provider: 'failed',
        ...(body.suppressIfSubmitted ? { abandoned: true } : {}),
      };
      this.purchases.set(purchaseId, closed);
      return { outcome: 'closed_unsubmitted', purchase: closed };
    }
    if (body.suppressIfSubmitted) {
      if (existing.billingReason === 'closed_unsubmitted') {
        return { outcome: 'closed_unsubmitted', purchase: existing };
      }
      const updated: StoredProxyMediaPurchase = { ...existing, abandoned: true };
      this.purchases.set(purchaseId, updated);
      return { outcome: 'already_reserved', purchase: updated };
    }
    return { outcome: 'existing', purchase: existing };
  }
}

async function mountBackgroundHttpServer(
  workspace: BackgroundWorkspace,
  ownerDid: string,
): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api/background',
    createBackgroundRouter({
      auth: {
        account: () => ownerDid,
        principal: () => ownerDid,
        requireManagement: async () => ownerDid,
      },
      workspace,
    }),
  );
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof TurnError) {
      const code = (err as TurnError & { code?: string }).code;
      res.status(err.status).json({ error: err.message, ...(code ? { code } : {}) });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal error' });
  });
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/api/background`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function buildApproveBody(pending: PendingMediaProjection, overrides: Record<string, unknown> = {}) {
  const d = pending.draft;
  return {
    requestId: pending.requestId,
    revision: pending.revision,
    action: 'approve',
    prompt: d.prompt,
    model: d.model,
    aspectRatio: d.aspectRatio,
    resolution: d.resolution,
    ...(d.durationSeconds !== undefined ? { durationSeconds: d.durationSeconds } : {}),
    ...(d.generateAudio !== undefined ? { generateAudio: d.generateAudio } : {}),
    filename: d.filename,
    expectedCatalogVersion: d.quote.catalogVersion,
    expectedCeilingMicroUsd: d.quote.ceilingMicroUsd,
    expectedProviderOnly: d.quote.providerOnly,
    expectedDataCollection: d.quote.dataCollection,
    ...overrides,
  };
}

describe('External media worker airlock & recovery (Rev 8 §9)', () => {
  it('enforces quote binding (409 STALE_MEDIA_QUOTE), credential leak check, stale revision, idempotent replay after requeue, route closures, and inline image delivery with zero Pass-2 LLM calls', async () => {
    let now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();
    let inferenceCalls = 0;
    const safetyChecks: unknown[] = [];

    const env = await createWorkspaceTestEnv({
      prefix: 'media-img',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          inferenceCalls += 1;
          const toolNames = (input.tools ?? []).map(t => t.definition.function.name);
          assert.ok(toolNames.includes('generate_image'));
          assert.ok(toolNames.includes('generate_video'));

          // First draft succeeds and stages pendingMedia; second draft in same turn hits 1-draft limit.
          const first = await execTool(input, 'generate_image', {
            prompt: 'Warm lantern reflections on wet cobblestones in Kyoto at dusk',
            aspectRatio: '16:9',
            filename: 'kyoto-alley.png',
          });
          assert.equal((first.result as { status?: string }).status, 'waiting_review');

          const second = await execTool(input, 'generate_image', {
            prompt: 'Second image in same turn should be blocked',
          });
          assert.equal((second.result as { status?: string }).status, 'limit_reached');

          return inferenceResult('I drafted your image request for approval.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        safety: allowAllSafety(check => safetyChecks.push(check)),
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
        },
      },
    });
    const http = await mountBackgroundHttpServer(env.workspace, env.owner);

    try {
      // Hard closure 1: POST /jobs rejects `media.generate`.
      const directMediaRes = await fetch(`${http.baseUrl}/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'media.generate', input: {}, requestId: 'direct-1' }),
      });
      assert.equal(directMediaRes.status, 400);

      env.workspace.start();
      const job = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Generate an image of a Kyoto alley at dusk', conversationKey: 'conversation-media-img-01' },
        'req-img-1',
        { channel: 'site', actorId: env.owner },
      );
      const waiting = await env.untilJob(job.id, 'waiting_review');
      assert.equal(waiting.error?.code, MEDIA_GENERATION_APPROVAL_WAIT_CODE);
      assert.ok(waiting.progress?.userMessage?.id, 'User message must be persisted & projected before media wait');
      assert.equal(proxy.imageCalls.length, 0, 'Drafting must NEVER contact proxy');

      const pending1 = waiting.progress?.pendingMedia;
      assert.ok(pending1);
      assert.equal(pending1.revision, 1);
      assert.equal(pending1.draft.kind, 'image');
      assert.equal(pending1.draft.model, 'google/gemini-nano-banana-3');
      assert.equal(pending1.draft.quote.ceilingMicroUsd, 150_000);

      // Hard closure 2: POST /jobs/:id/retry blocks MEDIA_GENERATION_APPROVAL_REQUIRED with 409!
      const retryRes = await fetch(`${http.baseUrl}/jobs/${job.id}/retry`, { method: 'POST' });
      assert.equal(retryRes.status, 409);
      const retryBody = (await retryRes.json()) as { code?: string };
      assert.equal(retryBody.code, 'MEDIA_APPROVAL_REQUIRED');

      // Credential leak on approve returns 422 with zero dispatch!
      const leakRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildApproveBody(pending1, { prompt: 'Draw a billboard showing sk-proj-1234567890abcdefghijklmnop' }),
        ),
      });
      assert.equal(leakRes.status, 422);
      assert.equal(((await leakRes.json()) as { code?: string }).code, 'MEDIA_PROMPT_CREDENTIAL_BLOCKED');
      assert.equal(proxy.imageCalls.length, 0);

      // Stale browser quote returns 409 STALE_MEDIA_QUOTE, bumps revision 1 -> 2, refreshes draft, zero dispatch!
      const staleQuoteRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildApproveBody(pending1, { expectedCeilingMicroUsd: 99_000 })),
      });
      assert.equal(staleQuoteRes.status, 409);
      const staleQuoteBody = (await staleQuoteRes.json()) as {
        code?: string;
        pendingMedia?: PendingMediaProjection;
      };
      assert.equal(staleQuoteBody.code, 'STALE_MEDIA_QUOTE');
      assert.equal(staleQuoteBody.pendingMedia?.revision, 2);
      assert.equal(staleQuoteBody.pendingMedia?.draft.quote.ceilingMicroUsd, 150_000);
      assert.equal(proxy.imageCalls.length, 0);

      // Stale revision 1 now rejected with 409 STALE_MEDIA_APPROVAL!
      const staleRevRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildApproveBody(pending1)),
      });
      assert.equal(staleRevRes.status, 409);
      assert.equal(((await staleRevRes.json()) as { code?: string }).code, 'STALE_MEDIA_APPROVAL');

      // Approve with refreshed revision 2 -> 202 { replayed: false }!
      const approveBody = buildApproveBody(staleQuoteBody.pendingMedia!, {
        prompt: 'Edited prompt: quiet Kyoto lantern alley in gentle rain',
      });
      const approveRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approveBody),
      });
      assert.equal(approveRes.status, 202);
      const approveJson = (await approveRes.json()) as { replayed: boolean };
      assert.equal(approveJson.replayed, false);

      // Identical replay AFTER requeue() cleared `error` -> 202 { replayed: true }, zero second purchase!
      const replayRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approveBody),
      });
      assert.equal(replayRes.status, 202);
      assert.equal(((await replayRes.json()) as { replayed: boolean }).replayed, true);

      // Racing tab sending a conflicting decision on same revision -> 409 STALE_MEDIA_APPROVAL!
      const raceRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId: pending1.requestId,
          revision: 2,
          action: 'cancel',
        }),
      });
      assert.equal(raceRes.status, 409);
      assert.equal(((await raceRes.json()) as { code?: string }).code, 'STALE_MEDIA_APPROVAL');

      const completed = await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });
      assert.equal(inferenceCalls, 1, 'Approved image turn MUST NOT invoke a Pass-2 LLM call');
      assert.equal(proxy.imageCalls.length, 1, 'Exactly one image generation call');
      assert.equal(proxy.imageCalls[0]!.prompt, 'Edited prompt: quiet Kyoto lantern alley in gentle rain');
      assert.deepEqual(proxy.imageCalls[0]!.providerOnly, ['google-vertex', 'google-ai-studio']);
      assert.equal(proxy.imageCalls[0]!.dataCollection, 'deny');
      assert.ok(safetyChecks.some(c => (c as { stage?: string }).stage === 'input'));

      // ActiveMediaPointer must be deleted immediately on terminal completion!
      assert.deepEqual(pointers.listActiveMedia(), []);

      const assistant = (completed.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      const order = assistant.mediaOrder as MessageMediaOrder;
      assert.equal(order.status, 'delivered');
      assert.equal(order.purchaseId, proxy.imageCalls[0]!.purchaseId);
      const attachments = assistant.attachments as Array<{ recordId: string; mimeType: string; size: number }>;
      assert.equal(attachments.length, 1);
      assert.equal(attachments[0]!.mimeType, 'image/png');
      assert.equal(attachments[0]!.size, TINY_PNG.byteLength);

      // Replaying the exact same approval EVEN AFTER turn succeeded still returns 202 { replayed: true }!
      const postSuccessReplay = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(approveBody),
      });
      assert.equal(postSuccessReplay.status, 202);
      assert.equal(((await postSuccessReplay.json()) as { replayed: boolean }).replayed, true);
      assert.equal(proxy.imageCalls.length, 1);
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('enforces wait priority (record review before media approval, excluded from reviewIds) and preserves savedReceipts; cancel-resume runs Pass 2 with omitMediaGen=true and idempotent cancel replay', async () => {
    const proxy = new FakeMediaProxy();
    const tasksModule = findModule('tasks')!;
    let passCount = 0;
    const seenToolSets: string[][] = [];

    const env = await createWorkspaceTestEnv({
      prefix: 'media-priority-cancel',
      approveModules: ['tasks'],
      inference: createStubInference({
        run: async input => {
          passCount += 1;
          seenToolSets.push((input.tools ?? []).map(t => t.definition.function.name));
          if (passCount === 1) {
            await execTool(input, 'records_save', {
              module: tasksModule.bundle.definition.module,
              path: 'task',
              records: [{ title: 'Kyoto art task', state: 'todo' }],
            });
            await execTool(input, 'generate_video', {
              prompt: 'Slow dolly down a rainy Kyoto alley at night',
              model: 'black-forest-labs/flux-3-1-video',
              durationSeconds: 4, // out of range for FLUX -> clamped to 5
              generateAudio: false, // FLUX always includes audio -> clamped to true
            });
            return inferenceResult('Drafted task save and video request.');
          }
          return inferenceResult('Canceled video generation; your task was saved.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy },
      },
    });
    const http = await mountBackgroundHttpServer(env.workspace, env.owner);

    try {
      env.workspace.start();
      const job = env.workspace.submit(
        env.owner,
        'assistant.turn',
        {
          text: 'I am thinking about a Kyoto art project and would love a video of it',
          conversationKey: 'conversation-media-prio-01',
        },
        'req-prio-1',
        { channel: 'site', actorId: env.owner },
      );

      // Step 1: Must pause on record review FIRST (NOT media approval), with media excluded from reviewIds!
      const wait1 = await env.untilJob(job.id, 'waiting_review');
      assert.notEqual(wait1.error?.code, MEDIA_GENERATION_APPROVAL_WAIT_CODE);
      const reviewIds = ((wait1.result as { reviewIds?: string[]; reviewId?: string })?.reviewIds ??
        [(wait1.result as { reviewId?: string })?.reviewId].filter(Boolean)) as string[];
      assert.equal(reviewIds.length, 1);

      // Approve the record review -> turn resumes and immediately pauses on MEDIA_GENERATION_APPROVAL_REQUIRED (no extra LLM pass!).
      await env.decideJobReviews(job.id, 'approved', 'decide-note-1');
      await until(() => {
        const j = env.ledger.get(env.owner, job.id);
        return j.status === 'waiting_review' && j.error?.code === MEDIA_GENERATION_APPROVAL_WAIT_CODE;
      }, 'media approval wait after record review');
      assert.equal(passCount, 1, 'Resuming into staged media approval must not run an extra LLM pass');
      const mediaWait = env.ledger.get(env.owner, job.id);
      const pending = mediaWait.progress!.pendingMedia!;
      assert.equal(pending.draft.model, 'black-forest-labs/flux-3-1-video');
      assert.equal(pending.draft.durationSeconds, 5, 'duration clamped to FLUX allowlist');
      assert.equal(pending.draft.generateAudio, true, 'FLUX audio clamped to always-on true');

      // Cancel media generation + verify idempotent replay of cancel AFTER requeue()!
      const cancelPayload = { requestId: pending.requestId, revision: pending.revision, action: 'cancel' };
      const c1 = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cancelPayload),
      });
      assert.equal(c1.status, 202);
      assert.equal(((await c1.json()) as { replayed: boolean }).replayed, false);

      const c2 = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cancelPayload),
      });
      assert.equal(c2.status, 202);
      assert.equal(((await c2.json()) as { replayed: boolean }).replayed, true);

      const done = await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });
      assert.equal(passCount, 2, 'Cancel resumes Pass 2 to confirm cancellation');
      assert.equal(seenToolSets[1]!.includes('generate_image'), false, 'Pass 2 after cancel MUST omit generate_image');
      assert.equal(seenToolSets[1]!.includes('generate_video'), false, 'Pass 2 after cancel MUST omit generate_video');
      assert.equal(proxy.videoSubmitCalls.length, 0);
      assert.equal(
        (done.result as { assistantMessage: { content: string } }).assistantMessage.content,
        'Canceled video generation; your task was saved.',
      );
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('blocks approved prompt on safety failure before placeholder & spend, and blocks non-site origins from media tools', async () => {
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();
    let mcpToolNames: string[] = [];

    const env = await createWorkspaceTestEnv({
      prefix: 'media-safety-origin',
      inference: createStubInference({
        run: async input => {
          const names = (input.tools ?? []).map(t => t.definition.function.name);
          if (!names.includes('generate_image')) {
            mcpToolNames = names;
            return inferenceResult('No media tools for MCP.');
          }
          await execTool(input, 'generate_image', { prompt: 'Unsafe prompt test' });
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        safety: {
          check: async () => ({
            allowed: false,
            categories: ['violence'],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'guard',
            version: 'test',
            durationMs: 1,
          }),
        },
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers },
      },
    });

    try {
      env.workspace.start();

      // Non-site origin (e.g. mcp) MUST NOT expose generate_image / generate_video!
      const mcpJob = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make an image', conversationKey: 'conversation-media-mcp-01' },
        'req-mcp-1',
        { channel: 'mcp', actorId: 'actor-1', grantGeneration: 1 },
      );
      await env.untilJob(mcpJob.id, 'succeeded');
      assert.equal(mcpToolNames.includes('generate_image'), false);
      assert.equal(mcpToolNames.includes('generate_video'), false);

      // Site origin -> safety blocks on approve -> zero placeholder mediaOrder, zero pointer, zero proxy call!
      const siteJob = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make an image', conversationKey: 'conversation-media-safety-01' },
        'req-safety-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(siteJob.id, 'waiting_review');
      const dec = env.workspace.decideMediaApproval(
        env.owner,
        siteJob.id,
        buildApproveBody(wait.progress!.pendingMedia!),
      );
      assert.equal(dec.outcome, 'decided');

      const finished = await env.untilJob(siteJob.id, 'succeeded');
      assert.equal(proxy.imageCalls.length, 0);
      assert.deepEqual(pointers.listActiveMedia(), []);
      const assistant = (finished.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(assistant.mediaOrder, undefined);
      assert.match(String(assistant.content), /safety checks/i);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('handles live interleavings: Tab 2 conversation load between placeholder & pointer commit -> 1 normal purchase, and 2 busy media lanes + queued 3rd video never closed', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    // Gate for Step 4 -> Step 5 gap test.
    let reachedGapResolve!: () => void;
    const reachedGap = new Promise<void>(r => {
      reachedGapResolve = r;
    });
    let releaseGapResolve!: () => void;
    const releaseGap = new Promise<void>(r => {
      releaseGapResolve = r;
    });
    let pauseFirstPurchase = true;

    // Video completion gates for concurrency-2 + 3rd queued video test.
    let activeVideoCount = 0;
    let maxConcurrentVideos = 0;
    const videoReleaseGates = new Map<string, () => void>();
    proxy.onGetPurchase = async (purchaseId, poll) => {
      const p = proxy.purchases.get(purchaseId);
      if (!p) throw new ExternalMediaProxyError(404, 'MEDIA_PURCHASE_NOT_FOUND', 'missing');
      if (poll && p.provider === 'accepted') {
        activeVideoCount += 1;
        maxConcurrentVideos = Math.max(maxConcurrentVideos, activeVideoCount);
        await new Promise<void>(resolve => {
          videoReleaseGates.set(purchaseId, resolve);
        });
        activeVideoCount -= 1;
        const completed: StoredProxyMediaPurchase = {
          ...p,
          provider: 'completed',
          billing: 'settled',
          userDebitMicroUsd: 350_000,
        };
        proxy.purchases.set(purchaseId, completed);
        return completed;
      }
      return { ...p };
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-interleave',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Ocean waves at sunrise' });
          return inferenceResult('Drafted video.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
          pollBackoffMs: [5],
          onAfterPlaceholderBeforePointerCommit: async () => {
            if (!pauseFirstPurchase) return;
            pauseFirstPurchase = false;
            reachedGapResolve();
            await releaseGap;
          },
        },
      },
    });
    const http = await mountBackgroundHttpServer(env.workspace, env.owner);

    try {
      env.workspace.start();

      // Start Video #1 and pause right between Step 4 (placeholder committed) and Step 5 (pointer committed).
      const turn1 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Video 1', conversationKey: 'conversation-media-vid-01' },
        'req-vid-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait1 = await env.untilJob(turn1.id, 'waiting_review');
      const d1 = env.workspace.decideMediaApproval(
        env.owner,
        turn1.id,
        buildApproveBody(wait1.progress!.pendingMedia!),
      );
      assert.equal(d1.outcome, 'decided');

      await reachedGap;

      // Tab 2 loads media orders & triggers reconcile (even with an orphan candidate past deadline!) during the gap!
      const msg1 = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message' })
      ).records!.find(r => r.data.role === 'assistant')!;
      const order1 = msg1.data.mediaOrder as MessageMediaOrder;
      const tab2Res = await fetch(`${http.baseUrl}/media-orders?reconcile=1`);
      assert.equal(tab2Res.status, 200);
      const recGap = await env.workspace.externalMedia.reconcileActiveMedia(env.owner, {
        orphanCandidates: [
          {
            purchaseId: order1.purchaseId,
            kind: 'video',
            model: order1.model,
            filename: order1.filename,
            conversationId: String(msg1.data.conversationId),
            assistantMessageRecordId: msg1.id,
            submitDeadlineAtMs: now - 1, // even if past deadline, inFlightTurnOwned protects it!
          },
        ],
      });
      assert.equal(recGap.skippedOwned, 1);
      assert.equal(proxy.cancelCalls.length, 0, 'Tab 2 refresh during Step 4->5 gap MUST NOT cancel purchase');

      // Resume Video #1!
      releaseGapResolve();
      await env.untilJob(turn1.id, 'succeeded', { failOnUnexpectedWaiting: true });

      // Start Video #2 and Video #3 while Video #1 is busy!
      const startVideoTurn = async (idx: number) => {
        const t = env.workspace.submit(
          env.owner,
          'assistant.turn',
          { text: `Video ${idx}`, conversationKey: `conversation-media-vid-0${idx}` },
          `req-vid-${idx}`,
          { channel: 'site', actorId: env.owner },
        );
        const w = await env.untilJob(t.id, 'waiting_review');
        env.workspace.decideMediaApproval(env.owner, t.id, buildApproveBody(w.progress!.pendingMedia!));
        return env.untilJob(t.id, 'succeeded', { failOnUnexpectedWaiting: true });
      };
      await startVideoTurn(2);
      await startVideoTurn(3);

      // Wait until 2 videos are running concurrently on the `'media'` lane and the 3rd is queued!
      await until(() => videoReleaseGates.size === 2, '2 concurrent running media.generate jobs');
      assert.equal(maxConcurrentVideos, 2, 'media lane MUST allow 2 concurrent video jobs for same owner');
      const allMediaJobs = env.ledger.list(env.owner, { kind: 'media.generate', activeOnly: true });
      assert.equal(allMediaJobs.length, 3);
      assert.equal(allMediaJobs.filter(j => j.status === 'running').length, 2);
      assert.equal(allMediaJobs.filter(j => j.status === 'queued').length, 1);

      // Run reconcileActiveMedia while 2 lanes are busy and 3rd is queued -> ALL 3 skipped, ZERO canceled!
      const recBusy = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(recBusy.skippedOwned, 3);
      assert.equal(proxy.cancelCalls.length, 0);

      // Release first 2 -> 3rd claims a lane and runs -> release 3rd!
      for (const release of [...videoReleaseGates.values()]) release();
      await until(() => videoReleaseGates.size === 3, '3rd queued video job starts once a lane frees');
      for (const release of [...videoReleaseGates.values()]) release();

      await until(
        () => env.ledger.list(env.owner, { kind: 'media.generate', activeOnly: true }).length === 0,
        'all 3 video jobs finish',
      );
      assert.equal(proxy.videoSubmitCalls.length, 3);
      assert.deepEqual(pointers.listActiveMedia(), []);
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('races Stop waiting vs reserve in BOTH orders (exact billing copy + CAS protects abandoned from late delivery)', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    // Order B helper: pause poll after reserve succeeded so stopWaiting runs while reserved!
    let reservedReadyResolve!: () => void;
    const reservedReady = new Promise<void>(r => {
      reservedReadyResolve = r;
    });
    let allowLateFinish = false;
    proxy.onGetPurchase = async (purchaseId, poll) => {
      const p = proxy.purchases.get(purchaseId)!;
      if (poll && !allowLateFinish) {
        reservedReadyResolve();
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      return { ...p };
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-stop-race',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Stop waiting race test' });
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now, pollBackoffMs: [5] },
      },
    });
    const http = await mountBackgroundHttpServer(env.workspace, env.owner);

    try {
      // Order A: Stop waiting BEFORE reserve reaches proxy (stop runner temporarily after turn enqueues child).
      env.workspace.start();
      const tA = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Order A', conversationKey: 'conversation-media-stop-a1' },
        'req-stop-a',
        { channel: 'site', actorId: env.owner },
      );
      const wA = await env.untilJob(tA.id, 'waiting_review');
      // Prevent submitVideo from winning before stopWaiting by blocking submitVideo until after stopWaiting.
      let releaseSubmitA!: () => void;
      const submitABlocked = new Promise<void>(r => {
        releaseSubmitA = r;
      });
      proxy.onSubmitVideo = async req => {
        await submitABlocked;
        // Delegate back to default (which sees closed_unsubmitted tombstone -> 409!).
        proxy.onSubmitVideo = undefined;
        return proxy.submitVideo(req);
      };
      env.workspace.decideMediaApproval(env.owner, tA.id, buildApproveBody(wA.progress!.pendingMedia!));
      const doneA = await env.untilJob(tA.id, 'succeeded');
      const msgA = (
        doneA.result as { assistantMessage: { id: string; conversationId: string; mediaOrder: MessageMediaOrder } }
      ).assistantMessage;
      const purchaseA = msgA.mediaOrder.purchaseId;

      const stopResA = await fetch(`${http.baseUrl}/media-orders/${purchaseA}/stop-waiting`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(stopResA.status, 200);
      const stopBodyA = (await stopResA.json()) as { outcome: string; billedMayApply: boolean; message: string };
      assert.equal(stopBodyA.outcome, 'closed_unsubmitted');
      assert.equal(stopBodyA.billedMayApply, false);
      assert.match(stopBodyA.message, /Canceled before sending — nothing was counted against your weekly allowance/);
      assert.doesNotMatch(stopBodyA.message, /\$\d|credits/i);
      releaseSubmitA();

      const storedMsgA = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgA.id })
      ).records![0]!;
      assert.equal((storedMsgA.data.mediaOrder as MessageMediaOrder).status, 'abandoned');
      assert.equal((storedMsgA.data.mediaOrder as MessageMediaOrder).failureCode, 'closed_unsubmitted');

      // Order B: Reserve lands BEFORE Stop waiting -> already_reserved + CAS protects `abandoned` from late delivery!
      const tB = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Order B', conversationKey: 'conversation-media-stop-b1' },
        'req-stop-b',
        { channel: 'site', actorId: env.owner },
      );
      const wB = await env.untilJob(tB.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, tB.id, buildApproveBody(wB.progress!.pendingMedia!));
      const doneB = await env.untilJob(tB.id, 'succeeded');
      const msgB = (
        doneB.result as { assistantMessage: { id: string; conversationId: string; mediaOrder: MessageMediaOrder } }
      ).assistantMessage;
      const purchaseB = msgB.mediaOrder.purchaseId;

      await reservedReady;
      const stopResB = await fetch(`${http.baseUrl}/media-orders/${purchaseB}/stop-waiting`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(stopResB.status, 200);
      const stopBodyB = (await stopResB.json()) as { outcome: string; billedMayApply: boolean; message: string };
      assert.equal(stopBodyB.outcome, 'already_reserved');
      assert.equal(stopBodyB.billedMayApply, true);
      assert.match(
        stopBodyB.message,
        /Stopped waiting — the request was already sent, so it may count against your weekly allowance/,
      );
      assert.doesNotMatch(stopBodyB.message, /\$\d|credits/i);

      // Attempt a late delivery CAS patch onto msgB -> MUST refuse and preserve `abandoned`!
      allowLateFinish = true;
      const latePatch = await patchMediaResultOntoMessage({
        workspace: env.workspace,
        owner: env.owner,
        conversationId: msgB.conversationId,
        assistantMessageRecordId: msgB.id,
        purchaseId: purchaseB,
        kind: 'video',
        model: msgB.mediaOrder.model,
        filename: 'late.mp4',
        submitDeadlineAtMs: msgB.mediaOrder.submitDeadlineAtMs,
        update: {
          status: 'delivered',
          attachment: { recordId: 'late-att-1', filename: 'late.mp4', mimeType: 'video/mp4', size: 128 },
        },
      });
      assert.equal(latePatch.outcome, 'already_abandoned');
      const storedMsgB = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgB.id })
      ).records![0]!;
      assert.equal((storedMsgB.data.mediaOrder as MessageMediaOrder).status, 'abandoned');
      assert.equal(storedMsgB.data.attachments, undefined);
      assert.deepEqual(pointers.listActiveMedia(), []);
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('hands off delayed video past media.generate timeout with NO browser reload via deliver_only (zero second submit), handling 503 MEDIA_CONTENT_NOT_READY & 429 Retry-After', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    let pollCount = 0;
    proxy.onGetPurchase = async (purchaseId, poll, signal) => {
      const p = proxy.purchases.get(purchaseId)!;
      if (!poll) return { ...p };
      pollCount += 1;
      // Deterministically hold ONLY the first submit_and_deliver poll until its execution deadline aborts it,
      // while the replacement deliver_only job runs with a realistic 15_000ms timeout for real Enbox DWN writes.
      if (pollCount === 1) {
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          const onAbort = () => reject(signal?.reason ?? new Error('aborted'));
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        return { ...p, provider: 'accepted' };
      }
      const completed: StoredProxyMediaPurchase = {
        ...p,
        provider: 'completed',
        billing: 'settled',
        userDebitMicroUsd: 350_000,
        // Even past expires_at, worker still attempts authenticated download until HTTP 410!
        providerExpiresAtMs: now - 60_000,
      };
      proxy.purchases.set(purchaseId, completed);
      return completed;
    };

    let dlAttempt = 0;
    proxy.onDownloadVideo = async () => {
      dlAttempt += 1;
      if (dlAttempt === 1) {
        throw new ExternalMediaProxyError(503, 'MEDIA_CONTENT_NOT_READY', 'Still propagating.');
      }
      if (dlAttempt === 2) {
        // Short Retry-After tested via 0.01s override in error constructor
        throw new ExternalMediaProxyError(429, 'MEDIA_RATE_LIMITED', 'Rate limited.', 0.01);
      }
      return { bytes: TINY_MP4, contentType: 'video/mp4' };
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-timeout-handoff',
      now: () => now,
      jobTimeoutMs: (job, input) => {
        if (job.kind !== 'media.generate') return undefined;
        const mode = (input as { mode?: string } | undefined)?.mode;
        return mode === 'submit_and_deliver' ? 1_000 : 15_000;
      },
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Slow cinematic sunset' });
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
          pollBackoffMs: [10],
          contentNotReadyBackoffMs: [10],
        },
      },
    });

    try {
      env.workspace.start();
      const turn = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make a sunset video', conversationKey: 'conversation-media-timeout-01' },
        'req-timeout-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(turn.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turn.id, buildApproveBody(wait.progress!.pendingMedia!));
      const doneTurn = await env.untilJob(turn.id, 'succeeded');
      const msg = (doneTurn.result as { assistantMessage: { id: string; mediaOrder: MessageMediaOrder } })
        .assistantMessage;

      // Wait with ZERO browser reload for automatic timeout -> reconcileActiveMedia -> deliver_only -> succeeded & delivered!
      await until(
        () =>
          env.ledger
            .list(env.owner, { kind: 'media.generate' })
            .some(j => j.status === 'succeeded' && j.progress?.mediaProgress?.mode === 'deliver_only'),
        'deliver_only child finishes automatically after timeout with no browser reload',
      );
      const deliveredMsg = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msg.id })
      ).records?.[0];
      assert.equal((deliveredMsg?.data.mediaOrder as MessageMediaOrder | undefined)?.status, 'delivered');
      const attachments = deliveredMsg?.data.attachments as
        | Array<{ recordId: string; mimeType: string; size: number }>
        | undefined;
      assert.equal(attachments?.length, 1, 'Final video attachment must be attached to the assistant message');
      assert.equal(attachments?.[0]?.mimeType, 'video/mp4');
      assert.equal(attachments?.[0]?.size, TINY_MP4.byteLength);

      const mediaJobs = env.ledger.list(env.owner, { kind: 'media.generate' });
      assert.ok(mediaJobs.some(j => j.status === 'failed' && j.error?.code === 'JOB_TIMED_OUT'));
      assert.ok(
        mediaJobs.some(j => j.status === 'succeeded' && j.progress?.mediaProgress?.mode === 'deliver_only'),
        'deliver_only child must succeed with fresh idempotency key',
      );
      assert.equal(proxy.videoSubmitCalls.length, 1, 'deliver_only MUST NEVER call submitVideo a second time');
      assert.equal(dlAttempt, 3, 'Must retry 503 MEDIA_CONTENT_NOT_READY and 429 MEDIA_RATE_LIMITED');
      assert.deepEqual(pointers.listActiveMedia(), []);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('recovers paid media on a fresh VM with empty outbox SQLite via find-attachment-by-upload-id with ZERO duplicate downloads or proxy calls', async () => {
    const now = 1_800_000_000_000;
    const purchaseId = 'mp_11112222333344445555666677778888';

    // VM 1 writes conversation, placeholder message, AND real binary video attachment into Enbox DWN, then crashes!
    const env1 = await createWorkspaceTestEnv({ prefix: 'media-freshvm', now: () => now });
    try {
      const conv = await env1.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'conv-fresh-1',
        data: {
          logicalId: 'conv-fresh',
          title: 'Fresh VM',
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      });
      const msg = await env1.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-fresh-1',
        data: {
          logicalId: 'msg-fresh-1',
          conversationId: conv.recordId!,
          role: 'assistant',
          content: 'Creating your video…',
          mediaOrder: {
            purchaseId,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            filename: 'recovered.mp4',
            submitDeadlineAtMs: now + 300_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      const att = await env1.dwn.execute({
        operation: 'write-attachment',
        operationId: externalMediaOperationId(purchaseId),
        uploadId: externalMediaUploadId(purchaseId),
        filename: 'recovered.mp4',
        mimeType: 'video/mp4',
        data: Buffer.from(TINY_MP4).toString('base64'),
      });
      assert.ok(att.attachmentRef?.recordId);

      // Fresh replacement VM 2: brand-new empty SQLite outbox + brand-new job ledger, same Enbox DWN!
      const freshOutbox = new BackgroundDwnStore({
        ownerDid: env1.owner,
        path: join(env1.f.dir, 'fresh-vm2-empty-outbox.sqlite'),
        acquire: env1.f.acquire,
        resolveBundle: async module =>
          internalWorkspaceBundle(module) ?? PROTOCOL_CATALOG.find(b => b.definition.module === module),
      });
      const freshLedger = new BackgroundJobLedger({
        path: join(env1.f.dir, 'fresh-vm2-jobs.sqlite'),
        secret: 'z'.repeat(32),
        now: () => now + 60_000,
      });
      const freshRunner = new BackgroundJobRunner(freshLedger, { pollMs: 10 });
      const freshProxy = new FakeMediaProxy();
      const freshPointers = new InMemoryActiveMediaPointerStore({
        initial: [
          {
            purchaseId,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            filename: 'recovered.mp4',
            conversationId: conv.recordId!,
            assistantMessageRecordId: msg.recordId!,
            submitDeadlineAtMs: now + 300_000,
            createdAt: new Date(now).toISOString(),
          },
        ],
      });
      const freshWorkspace = new BackgroundWorkspace(
        {
          jobs: freshLedger,
          jobRunner: freshRunner,
          executeBackgroundData: (_owner, op, opts) => freshOutbox.execute(op, opts?.assertActive),
          appArtifact: async () => {
            throw new Error('unused');
          },
          purgeOwner: async () => ({ ok: true, forgottenCount: 0, forgottenJobIds: [] }),
        },
        {
          externalMediaEnabled: true,
          externalMedia: {
            getProxyClient: () => freshProxy,
            pointerStore: freshPointers,
            nowMs: () => now + 60_000,
          },
        },
      );

      try {
        const report = await freshWorkspace.externalMedia.reconcileActiveMedia(env1.owner);
        assert.equal(report.recoveredFromDwn, 1);
        assert.equal(freshProxy.getPurchaseCalls.length, 0, 'Must recover from DWN Step B without calling proxy');
        assert.equal(freshProxy.downloadCalls.length, 0, 'Zero duplicate downloads');
        assert.equal(freshProxy.videoSubmitCalls.length, 0, 'Zero duplicate submits');
        assert.deepEqual(freshPointers.listActiveMedia(), []);

        const updatedMsg = (
          await freshOutbox.execute({
            operation: 'query',
            module: BRIAND_PROTOCOL_URI,
            path: 'message',
            recordId: msg.recordId!,
          })
        ).records![0]!;
        assert.equal((updatedMsg.data.mediaOrder as MessageMediaOrder).status, 'delivered');
        const refs = updatedMsg.data.attachments as Array<{ recordId: string; mimeType: string }>;
        assert.equal(refs.length, 1);
        assert.equal(refs[0]!.recordId, att.attachmentRef!.recordId);
        assert.equal(refs[0]!.mimeType, 'video/mp4');
      } finally {
        freshWorkspace.dispose();
        await freshRunner.close();
        freshLedger.close();
        freshOutbox.close();
      }
    } finally {
      env1.workspace.dispose();
      await env1.cleanup();
    }
  });

  it('pauses media.generate in waiting_permission when wallet write is revoked mid-render and finishes saving on re-authorize without re-submitting', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();
    proxy.onGetPurchase = async purchaseId => ({
      ...proxy.purchases.get(purchaseId)!,
      provider: 'completed',
      billing: 'settled',
      userDebitMicroUsd: 350_000,
    });

    let allowAttachmentWrite = false;
    const env = await createWorkspaceTestEnv({
      prefix: 'media-perm-pause',
      now: () => now,
      executeBackgroundData: async (_owner, op, opts, fallback) => {
        if (op.operation === 'write-attachment' && !allowAttachmentWrite) {
          throw Object.assign(new Error('Wallet write access revoked.'), {
            status: 403,
            code: 'BACKGROUND_PERMISSION_REQUIRED',
          });
        }
        return fallback(op, opts);
      },
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Permission pause test' });
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now, pollBackoffMs: [5] },
      },
    });

    try {
      env.workspace.start();
      const turn = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make a video', conversationKey: 'conversation-media-perm-01' },
        'req-perm-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(turn.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turn.id, buildApproveBody(wait.progress!.pendingMedia!));
      const doneTurn = await env.untilJob(turn.id, 'succeeded');
      const msg = (doneTurn.result as { assistantMessage: { id: string } }).assistantMessage;

      await until(
        () => env.ledger.list(env.owner, { kind: 'media.generate' }).some(j => j.status === 'waiting_permission'),
        'media.generate paused in waiting_permission',
      );
      const mediaJob = env.ledger.list(env.owner, { kind: 'media.generate' })[0]!;
      assert.equal(proxy.videoSubmitCalls.length, 1);

      // Re-authorize wallet write and resume the paused media.generate job -> must NOT re-submit!
      allowAttachmentWrite = true;
      env.ledger.resume(env.owner, mediaJob.id);
      env.runner.tick();

      await env.untilJob(mediaJob.id, 'succeeded');
      assert.equal(proxy.videoSubmitCalls.length, 1, 'Resuming after permission grant MUST NOT re-submit');
      assert.deepEqual(pointers.listActiveMedia(), []);
      const updated = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msg.id })
      ).records![0]!;
      assert.equal((updated.data.mediaOrder as MessageMediaOrder).status, 'delivered');
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('enforces 16-active-pointer cap before spend, 30 MiB per-message aggregate cap, concurrent CAS edits, no resurrection on deletion, and orphan/terminal reconciliation guards', async () => {
    let now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const initialPointers: ActiveMediaPointer[] = Array.from({ length: 16 }, (_, i) => ({
      purchaseId: `mp_${(i + 1).toString(16).padStart(32, '0')}`,
      kind: 'video',
      model: 'google/veo-3.1-lite',
      filename: `busy-${i + 1}.mp4`,
      conversationId: `busy-conv-${i + 1}`,
      assistantMessageRecordId: `busy-msg-${i + 1}`,
      submitDeadlineAtMs: now + 300_000,
      createdAt: new Date(now).toISOString(),
    }));
    const pointers = new InMemoryActiveMediaPointerStore({ initial: initialPointers });

    const env = await createWorkspaceTestEnv({
      prefix: 'media-caps-edge',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', { prompt: 'Test 17th active media order' });
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now },
      },
    });

    try {
      env.workspace.start();

      // 1. 16 active pointers already full -> 17th turn fails cleanly BEFORE spend!
      const turn17 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: '17th image', conversationKey: 'conversation-media-cap-17' },
        'req-cap-17',
        { channel: 'site', actorId: env.owner },
      );
      const w17 = await env.untilJob(turn17.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turn17.id, buildApproveBody(w17.progress!.pendingMedia!));
      const done17 = await env.untilJob(turn17.id, 'succeeded');
      assert.equal(proxy.imageCalls.length, 0, '17th order MUST NOT spend when 16 pointers are active');
      const msg17 = (done17.result as { assistantMessage: { mediaOrder: MessageMediaOrder; content: string } })
        .assistantMessage;
      assert.equal(msg17.mediaOrder.status, 'failed');
      assert.equal(msg17.mediaOrder.failureCode, 'closed_unsubmitted');
      assert.match(msg17.content, /nothing was counted against your weekly allowance/i);
      assert.doesNotMatch(msg17.content, /\$\d|credits/i);

      // Clear dummy pointers for subsequent targeted tests.
      await pointers.commitActiveMedia(() => []);

      // 2. 30 MiB per-message aggregate cap -> output_too_large!
      const convCap = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'conv-30mib',
        data: {
          logicalId: 'conv-30mib',
          title: '30 MiB Cap',
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      });
      const purchaseBig = 'mp_aaaa0000000000000000000000000001';
      const msgCap = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-30mib',
        data: {
          logicalId: 'msg-30mib',
          conversationId: convCap.recordId!,
          role: 'assistant',
          content: 'Creating your video…',
          attachments: [
            { recordId: 'existing-att-18mib', filename: 'prior.mp4', mimeType: 'video/mp4', size: 18 * 1024 * 1024 },
          ],
          mediaOrder: {
            purchaseId: purchaseBig,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            filename: 'new.mp4',
            submitDeadlineAtMs: now + 300_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      const capOutcome = await patchMediaResultOntoMessage({
        workspace: env.workspace,
        owner: env.owner,
        conversationId: convCap.recordId!,
        assistantMessageRecordId: msgCap.recordId!,
        purchaseId: purchaseBig,
        kind: 'video',
        model: 'google/veo-3.1-lite',
        filename: 'new.mp4',
        submitDeadlineAtMs: now + 300_000,
        update: {
          status: 'delivered',
          attachment: {
            recordId: 'new-att-15mib',
            filename: 'new.mp4',
            mimeType: 'video/mp4',
            size: 15 * 1024 * 1024, // 18 + 15 = 33 MiB > 30 MiB!
          },
          billing: 'settled',
          userDebitMicroUsd: 350_000,
        },
      });
      assert.equal(capOutcome.outcome, 'output_too_large');
      assert.equal((capOutcome.message.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((capOutcome.message.data.mediaOrder as MessageMediaOrder).failureCode, 'output_too_large');

      // 3. Concurrent CAS edit on assistant message -> retries & preserves unrelated concurrent field!
      const purchaseCas = 'mp_bbbb0000000000000000000000000002';
      const msgCas = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-cas-1',
        data: {
          logicalId: 'msg-cas-1',
          conversationId: convCap.recordId!,
          role: 'assistant',
          content: 'Creating your image…',
          mediaOrder: {
            purchaseId: purchaseCas,
            kind: 'image',
            model: 'google/gemini-nano-banana-3',
            filename: 'cas.png',
            submitDeadlineAtMs: now + 300_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      const origData = env.workspace.data.bind(env.workspace);
      let injectedConflict = false;
      env.workspace.data = async (ownerDid, req, ctx) => {
        if (
          !injectedConflict &&
          req.operation === 'commit' &&
          req.path === 'message' &&
          req.recordId === msgCas.recordId
        ) {
          injectedConflict = true;
          const cur = (
            await origData(ownerDid, {
              operation: 'query',
              module: BRIAND_PROTOCOL_URI,
              path: 'message',
              recordId: msgCas.recordId!,
            })
          ).records![0]!;
          await origData(ownerDid, {
            operation: 'commit',
            module: BRIAND_PROTOCOL_URI,
            path: 'message',
            recordId: cur.id,
            expectedDataCid: cur.dataCid,
            operationId: 'concurrent-edit-msg',
            data: { ...cur.data, userBookmark: true },
          });
          throw Object.assign(new Error('conflict'), { code: 'BACKGROUND_RECORD_CONFLICT', status: 409 });
        }
        return origData(ownerDid, req, ctx);
      };
      const casRes = await patchMediaResultOntoMessage({
        workspace: env.workspace,
        owner: env.owner,
        conversationId: convCap.recordId!,
        assistantMessageRecordId: msgCas.recordId!,
        purchaseId: purchaseCas,
        kind: 'image',
        model: 'google/gemini-nano-banana-3',
        filename: 'cas.png',
        submitDeadlineAtMs: now + 300_000,
        update: {
          status: 'delivered',
          attachment: { recordId: 'cas-att-1', filename: 'cas.png', mimeType: 'image/png', size: 64 },
        },
      });
      env.workspace.data = origData;
      assert.equal(injectedConflict, true);
      assert.equal(casRes.outcome, 'patched');
      assert.equal(casRes.message.data.userBookmark, true, 'Concurrent edit MUST be preserved across CAS retry');
      assert.equal((casRes.message.data.mediaOrder as MessageMediaOrder).status, 'delivered');

      // 4. Deleted conversation -> NEVER resurrected & pointer removed!
      const purchaseDel = 'mp_cccc0000000000000000000000000003';
      await pointers.commitActiveMedia(() => [
        {
          purchaseId: purchaseDel,
          kind: 'video',
          model: 'google/veo-3.1-lite',
          filename: 'deleted.mp4',
          conversationId: 'missing-conv-id',
          assistantMessageRecordId: 'missing-msg-id',
          submitDeadlineAtMs: now + 300_000,
          createdAt: new Date(now).toISOString(),
        },
      ]);
      const delReport = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(delReport.removedDeleted, 1);
      assert.deepEqual(pointers.listActiveMedia(), []);

      // 5. Orphan placeholder guards: NEVER fires when !hasHydratedMedia() or now <= submitDeadlineAtMs; fires cleanly past deadline!
      const purchaseOrphan = 'mp_dddd0000000000000000000000000004';
      const msgOrphan = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-orphan',
        data: {
          logicalId: 'msg-orphan',
          conversationId: convCap.recordId!,
          role: 'assistant',
          content: 'Creating your video…',
          mediaOrder: {
            purchaseId: purchaseOrphan,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            filename: 'orphan.mp4',
            submitDeadlineAtMs: now + 60_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      const orphanCandidate = {
        purchaseId: purchaseOrphan,
        kind: 'video' as const,
        model: 'google/veo-3.1-lite',
        filename: 'orphan.mp4',
        conversationId: convCap.recordId!,
        assistantMessageRecordId: msgOrphan.recordId!,
        submitDeadlineAtMs: now + 60_000,
      };
      // Guard A: before deadline -> skipped!
      const rBefore = await env.workspace.externalMedia.reconcileActiveMedia(env.owner, {
        orphanCandidates: [orphanCandidate],
      });
      assert.equal(rBefore.orphansChecked, 0);
      assert.equal(proxy.cancelCalls.length, 0);

      // Guard B: past deadline, but !hasHydratedMedia() -> skipped!
      now += 120_000;
      pointers.setHydrated(false);
      const rUnhydrated = await env.workspace.externalMedia.reconcileActiveMedia(env.owner, {
        orphanCandidates: [orphanCandidate],
      });
      assert.equal(rUnhydrated.orphansChecked, 0);
      assert.equal(proxy.cancelCalls.length, 0);

      // Guard C: hydrated + past deadline -> calls /cancel { suppressIfSubmitted: false } -> stamps closed_unsubmitted!
      pointers.setHydrated(true);
      const rOrphan = await env.workspace.externalMedia.reconcileActiveMedia(env.owner, {
        orphanCandidates: [orphanCandidate],
      });
      assert.equal(rOrphan.orphansChecked, 1);
      assert.equal(rOrphan.finalizedTerminal, 1);
      assert.equal(proxy.cancelCalls.at(-1)?.body.suppressIfSubmitted, false);
      const updatedOrphan = (
        await env.dwn.execute({
          operation: 'query',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: msgOrphan.recordId!,
        })
      ).records![0]!;
      assert.equal((updatedOrphan.data.mediaOrder as MessageMediaOrder).failureCode, 'closed_unsubmitted');

      // 6. Image reconciliation: stream_interrupted -> undelivered_not_charged ($0); settled -> undelivered_charged!
      const imgIntId = 'mp_eeee0000000000000000000000000005';
      const imgChgId = 'mp_ffff0000000000000000000000000006';
      const mkPendingImgMsg = async (purchaseId: string, opId: string) =>
        (
          await env.dwn.execute({
            operation: 'commit',
            module: BRIAND_PROTOCOL_URI,
            path: 'message',
            operationId: opId,
            data: {
              logicalId: opId,
              conversationId: convCap.recordId!,
              role: 'assistant',
              content: 'Creating your image…',
              mediaOrder: {
                purchaseId,
                kind: 'image',
                model: 'google/gemini-nano-banana-3',
                filename: `${opId}.png`,
                submitDeadlineAtMs: now + 300_000,
                status: 'pending',
              },
              createdAt: new Date(now).toISOString(),
            },
          })
        ).recordId!;
      const msgIntId = await mkPendingImgMsg(imgIntId, 'msg-img-int');
      const msgChgId = await mkPendingImgMsg(imgChgId, 'msg-img-chg');
      const imgQuote = quoteExternalMedia({ kind: 'image', model: 'google/gemini-nano-banana-3', aspectRatio: '1:1' });
      proxy.purchases.set(imgIntId, {
        purchaseId: imgIntId,
        kind: 'image',
        model: imgQuote.model,
        catalogVersion: imgQuote.catalogVersion,
        providerOnly: [...imgQuote.providerOnly],
        dataCollection: 'deny',
        submitDeadlineAtMs: now + 300_000,
        ceilingMicroUsd: imgQuote.ceilingMicroUsd,
        estimatedMicroUsd: imgQuote.estimatedMicroUsd,
        billing: 'released',
        billingReason: 'stream_interrupted',
        userDebitMicroUsd: 0,
        provider: 'completed',
      });
      proxy.purchases.set(imgChgId, {
        purchaseId: imgChgId,
        kind: 'image',
        model: imgQuote.model,
        catalogVersion: imgQuote.catalogVersion,
        providerOnly: [...imgQuote.providerOnly],
        dataCollection: 'deny',
        submitDeadlineAtMs: now + 300_000,
        ceilingMicroUsd: imgQuote.ceilingMicroUsd,
        estimatedMicroUsd: imgQuote.estimatedMicroUsd,
        billing: 'settled',
        billingReason: 'completed',
        userDebitMicroUsd: 50_000,
        provider: 'completed',
      });
      await pointers.commitActiveMedia(() => [
        {
          purchaseId: imgIntId,
          kind: 'image',
          model: imgQuote.model,
          filename: 'int.png',
          conversationId: convCap.recordId!,
          assistantMessageRecordId: msgIntId,
          submitDeadlineAtMs: now + 300_000,
          createdAt: new Date(now).toISOString(),
        },
        {
          purchaseId: imgChgId,
          kind: 'image',
          model: imgQuote.model,
          filename: 'chg.png',
          conversationId: convCap.recordId!,
          assistantMessageRecordId: msgChgId,
          submitDeadlineAtMs: now + 300_000,
          createdAt: new Date(now).toISOString(),
        },
      ]);
      const rImg = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(rImg.finalizedTerminal, 2);
      assert.deepEqual(pointers.listActiveMedia(), []);
      const recInt = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgIntId })
      ).records![0]!;
      const recChg = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgChgId })
      ).records![0]!;
      assert.equal((recInt.data.mediaOrder as MessageMediaOrder).failureCode, 'undelivered_not_charged');
      assert.match(String(recInt.data.content), /nothing was counted against your weekly allowance/i);
      assert.equal((recChg.data.mediaOrder as MessageMediaOrder).failureCode, 'undelivered_charged');
      assert.match(String(recChg.data.content), /counted against your weekly image allowance/i);
      assert.doesNotMatch(String(recChg.data.content), /\$\d|credits/i);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('ExternalMediaProxyClient sends exact auth headers, rejects redirects, clamps Retry-After, and enforces 25 MiB content cap & 410 expiration', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const client = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app/',
      sessionId: 'sess-media-123',
      getToken: () => 'tok-worker-xyz',
      fetchImpl: async (url, init) => {
        const u = String(url);
        const h = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push(h);
        assert.equal(init?.redirect, 'manual');
        if (u.endsWith('/purchases/mp_redir/content')) {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example/video.mp4' } });
        }
        if (u.endsWith('/purchases/mp_429?poll=1')) {
          return new Response(JSON.stringify({ code: 'MEDIA_RATE_LIMITED', error: 'Slow down' }), {
            status: 429,
            headers: { 'retry-after': '120' },
          });
        }
        if (u.endsWith('/purchases/mp_big/content')) {
          return new Response('x', {
            status: 200,
            headers: { 'content-length': String(26 * 1024 * 1024) },
          });
        }
        if (u.endsWith('/purchases/mp_410/content')) {
          return new Response(JSON.stringify({ code: 'MEDIA_CONTENT_EXPIRED', error: 'Expired' }), { status: 410 });
        }
        return new Response(Buffer.from(TINY_MP4), { status: 200, headers: { 'content-type': 'video/mp4' } });
      },
    });

    const ok = await client.downloadVideoContent('mp_ok');
    assert.equal(ok.bytes.byteLength, TINY_MP4.byteLength);
    assert.equal(seenHeaders[0]!.Authorization, 'Bearer tok-worker-xyz');
    assert.equal(seenHeaders[0]!['X-Briand-Session-Id'], 'sess-media-123');

    await assert.rejects(
      () => client.downloadVideoContent('mp_redir'),
      (err: ExternalMediaProxyError) => err.code === 'UNEXPECTED_REDIRECT' && err.status === 502,
    );
    await assert.rejects(
      () => client.getPurchase('mp_429', { poll: true }),
      (err: ExternalMediaProxyError) =>
        err.status === 429 && err.code === 'MEDIA_RATE_LIMITED' && err.retryAfterSec === 60,
    );
    await assert.rejects(
      () => client.downloadVideoContent('mp_big'),
      (err: ExternalMediaProxyError) => err.status === 413 && err.code === 'MEDIA_OUTPUT_TOO_LARGE',
    );
    await assert.rejects(
      () => client.downloadVideoContent('mp_410'),
      (err: ExternalMediaProxyError) => err.status === 410 && err.code === 'MEDIA_CONTENT_EXPIRED',
    );
  });

  it('handles proxy 409 CATALOG_QUOTE_MISMATCH, expired submitDeadlineAtMs, video 410 MEDIA_CONTENT_EXPIRED, image video-option rejection, and never infers absence on failed DWN lookup', async () => {
    let now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    let mode: 'mismatch' | 'expired' | 'video410' = 'mismatch';
    proxy.onGenerateImage = async () => {
      if (mode === 'mismatch') {
        throw new ExternalMediaProxyError(409, 'CATALOG_QUOTE_MISMATCH', 'Catalog quote mismatch.');
      }
      throw new ExternalMediaProxyError(409, 'SUBMIT_DEADLINE_EXPIRED', 'Submit deadline expired.');
    };
    proxy.onGetPurchase = async purchaseId => ({
      ...proxy.purchases.get(purchaseId)!,
      provider: 'completed',
      billing: 'settled',
      userDebitMicroUsd: 350_000,
    });
    proxy.onDownloadVideo = async () => {
      throw new ExternalMediaProxyError(410, 'MEDIA_CONTENT_EXPIRED', 'Content expired.');
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-errors-matrix',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          if (mode === 'video410') {
            await execTool(input, 'generate_video', { prompt: 'Expiring video clip' });
          } else {
            await execTool(input, 'generate_image', { prompt: 'Catalog mismatch / expired image' });
          }
          return inferenceResult('Drafted.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now, pollBackoffMs: [5] },
      },
    });

    try {
      env.workspace.start();

      // 1. Proxy 409 CATALOG_QUOTE_MISMATCH + image rejecting video-only durationSeconds (400).
      const t1 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Image mismatch', conversationKey: 'conversation-media-err-01' },
        'req-err-1',
        { channel: 'site', actorId: env.owner },
      );
      const w1 = await env.untilJob(t1.id, 'waiting_review');
      assert.throws(
        () =>
          env.workspace.decideMediaApproval(
            env.owner,
            t1.id,
            buildApproveBody(w1.progress!.pendingMedia!, { durationSeconds: 5 }),
          ),
        (err: { code?: string; status?: number }) => err.code === 'INVALID_MEDIA_SELECTION' && err.status === 400,
      );
      env.workspace.decideMediaApproval(env.owner, t1.id, buildApproveBody(w1.progress!.pendingMedia!));
      const d1 = await env.untilJob(t1.id, 'succeeded');
      const m1 = (d1.result as { assistantMessage: { mediaOrder: MessageMediaOrder; content: string } })
        .assistantMessage;
      assert.equal(m1.mediaOrder.status, 'failed');
      assert.equal(m1.mediaOrder.failureCode, 'closed_unsubmitted');
      assert.match(m1.content, /nothing was counted against your weekly allowance/i);
      assert.deepEqual(pointers.listActiveMedia(), []);

      // 2. Proxy 409 SUBMIT_DEADLINE_EXPIRED -> $0 closed_unsubmitted, pointer removed.
      mode = 'expired';
      const t2 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Image expired', conversationKey: 'conversation-media-err-02' },
        'req-err-2',
        { channel: 'site', actorId: env.owner },
      );
      const w2 = await env.untilJob(t2.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t2.id, buildApproveBody(w2.progress!.pendingMedia!));
      const d2 = await env.untilJob(t2.id, 'succeeded');
      const m2 = (d2.result as { assistantMessage: { mediaOrder: MessageMediaOrder; content: string } })
        .assistantMessage;
      assert.equal(m2.mediaOrder.status, 'failed');
      assert.equal(m2.mediaOrder.failureCode, 'closed_unsubmitted');
      assert.match(m2.content, /nothing was counted against your weekly allowance/i);
      assert.deepEqual(pointers.listActiveMedia(), []);

      // 3. Video download HTTP 410 MEDIA_CONTENT_EXPIRED -> terminal expired with accurate debit copy & pointer removed.
      mode = 'video410';
      const t3 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Video 410', conversationKey: 'conversation-media-err-03' },
        'req-err-3',
        { channel: 'site', actorId: env.owner },
      );
      const w3 = await env.untilJob(t3.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t3.id, buildApproveBody(w3.progress!.pendingMedia!));
      const d3 = await env.untilJob(t3.id, 'succeeded');
      const m3 = (
        d3.result as { assistantMessage: { id: string; conversationId: string; mediaOrder: MessageMediaOrder } }
      ).assistantMessage;
      await until(
        () => env.ledger.list(env.owner, { kind: 'media.generate' }).some(j => j.status === 'succeeded'),
        'video 410 job completes terminally',
      );
      const storedM3 = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: m3.id })
      ).records![0]!;
      assert.equal((storedM3.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((storedM3.data.mediaOrder as MessageMediaOrder).failureCode, 'expired');
      assert.match(String(storedM3.data.content), /counted against your weekly video allowance/i);
      assert.doesNotMatch(String(storedM3.data.content), /\$\d|credits/i);
      assert.deepEqual(pointers.listActiveMedia(), []);

      // 4. Reconcile Step B: failed DWN lookup (503 DWN_UNAVAILABLE) MUST NOT infer absence or call proxy!
      const pFailDwn = 'mp_77770000000000000000000000000007';
      const msgFailDwn = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-fail-dwn',
        data: {
          logicalId: 'msg-fail-dwn',
          conversationId: m3.conversationId,
          role: 'assistant',
          content: 'Creating your image…',
          mediaOrder: {
            purchaseId: pFailDwn,
            kind: 'image',
            model: 'google/gemini-nano-banana-3',
            filename: 'faildwn.png',
            submitDeadlineAtMs: now + 300_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      await pointers.commitActiveMedia(() => [
        {
          purchaseId: pFailDwn,
          kind: 'image',
          model: 'google/gemini-nano-banana-3',
          filename: 'faildwn.png',
          conversationId: m3.conversationId,
          assistantMessageRecordId: msgFailDwn.recordId!,
          submitDeadlineAtMs: now + 300_000,
          createdAt: new Date(now).toISOString(),
        },
      ]);
      const getCountBefore = proxy.getPurchaseCalls.length;
      const origData = env.workspace.data.bind(env.workspace);
      env.workspace.data = async (ownerDid, req, ctx) => {
        if (req.operation === 'find-attachment-by-upload-id') {
          throw Object.assign(new Error('DWN read failed transiently'), { status: 503, code: 'DWN_UNAVAILABLE' });
        }
        return origData(ownerDid, req, ctx);
      };
      const failDwnReport = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      env.workspace.data = origData;
      assert.equal(failDwnReport.errors, 1);
      assert.equal(proxy.getPurchaseCalls.length, getCountBefore, 'Must NEVER call proxy after failed DWN Step B read');
      assert.equal(pointers.listActiveMedia().length, 1, 'Pointer MUST remain for next retryable sweep');
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('recovers Step 4->5 crashed orphan over HTTP POST /media-orders/reconcile with bounded visible candidate IDs (zero 20-page scans, works past 2,000 messages) and preserves finishing cancel resumeContext on "Update..." prompts', async () => {
    let now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();
    let passCount = 0;
    let pass2Tools: string[] = [];
    let pass2ResumeSummary: string | undefined;

    const env = await createWorkspaceTestEnv({
      prefix: 'media-http-orphan-update',
      approveModules: ['tasks'],
      now: () => now,
      inference: createStubInference({
        run: async input => {
          passCount += 1;
          if (passCount === 1) {
            await execTool(input, 'generate_image', { prompt: 'Kyoto rainy wallpaper' });
            return inferenceResult('Drafted your wallpaper image.');
          }
          pass2Tools = (input.tools ?? []).map(t => t.definition.function.name);
          pass2ResumeSummary = input.resumeContext?.settlementSummary;
          return inferenceResult('Okay, canceled the wallpaper generation.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now },
      },
    });
    const http = await mountBackgroundHttpServer(env.workspace, env.owner);

    try {
      env.workspace.start();

      // Part 1 (Bug 3 & Bug 4): "Update..." prompt + media draft -> userMessage persisted on initial wait,
      // and cancel triggers finishing Pass 2 with cancel resumeContext and NO mutation/media tools!
      const job = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Update my wallpaper with a generated Kyoto image', conversationKey: 'conversation-media-update-01' },
        'req-update-cancel-1',
        { channel: 'site', actorId: env.owner },
      );
      const waiting = await env.untilJob(job.id, 'waiting_review');
      assert.equal(waiting.error?.code, MEDIA_GENERATION_APPROVAL_WAIT_CODE);
      assert.ok(waiting.progress?.userMessage?.id, 'userMessage must be persisted before pausing on media approval');
      const pending = waiting.progress!.pendingMedia!;

      const cancelRes = await fetch(`${http.baseUrl}/jobs/${job.id}/media-approval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: pending.requestId, revision: pending.revision, action: 'cancel' }),
      });
      assert.equal(cancelRes.status, 202);
      await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });

      assert.equal(passCount, 2);
      assert.ok(pass2ResumeSummary && /canceled the proposed image generation/i.test(pass2ResumeSummary));
      for (const forbidden of [
        'records_save',
        'records_update',
        'records_delete',
        'notebook_write',
        'generate_image',
        'generate_video',
      ]) {
        assert.equal(pass2Tools.includes(forbidden), false, `Pass 2 after cancel must omit ${forbidden}`);
      }

      // Part 2: HTTP POST /media-orders/reconcile accepts bounded visible candidates (max 20) and reloads
      // ONLY each exact authoritative DWN recordId (never running a 20-page whole-vault scan).
      const conv = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'conv-http-orphan',
        data: {
          logicalId: 'conv-http-orphan',
          title: 'HTTP Orphan',
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      });
      const otherConv = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'conv-http-other',
        data: {
          logicalId: 'conv-http-other',
          title: 'Other Conversation',
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      });
      const orphanPurchaseId = 'mp_88880000000000000000000000000008';
      const orphanMsg = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-http-orphan',
        data: {
          logicalId: 'msg-http-orphan',
          conversationId: conv.recordId!,
          role: 'assistant',
          content: 'Creating your video…',
          mediaOrder: {
            purchaseId: orphanPurchaseId,
            kind: 'video',
            model: 'google/veo-3.1-lite',
            filename: 'http-orphan.mp4',
            submitDeadlineAtMs: now + 60_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });

      // Validation checks: >20 candidates rejected (400); client-supplied submitDeadlineAtMs rejected (400);
      // candidates without conversationId rejected (400).
      const tooManyRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: conv.recordId!,
          candidates: Array.from({ length: 21 }, (_, idx) => ({
            assistantMessageRecordId: `msg-${idx}`,
            purchaseId: `mp_${(idx + 1).toString(16).padStart(32, '0')}`,
          })),
        }),
      });
      assert.equal(tooManyRes.status, 400);

      const clientDeadlineRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: conv.recordId!,
          candidates: [
            {
              assistantMessageRecordId: orphanMsg.recordId!,
              purchaseId: orphanPurchaseId,
              submitDeadlineAtMs: 1,
            },
          ],
        }),
      });
      assert.equal(clientDeadlineRes.status, 400, 'Client MUST NOT be able to supply submitDeadlineAtMs');

      const missingConvRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          candidates: [{ assistantMessageRecordId: orphanMsg.recordId!, purchaseId: orphanPurchaseId }],
        }),
      });
      assert.equal(missingConvRes.status, 400);

      // (a) Passive GET without reconcile=1 NEVER touches orphan even past deadline!
      now += 120_000;
      const passiveRes = await fetch(
        `${http.baseUrl}/media-orders?conversationId=${encodeURIComponent(conv.recordId!)}`,
      );
      assert.equal(passiveRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      // (b) Explicit POST /media-orders/reconcile BEFORE authoritative DWN submitDeadlineAtMs leaves orphan untouched!
      now -= 120_000;
      const beforeDeadlineRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: conv.recordId!,
          candidates: [{ assistantMessageRecordId: orphanMsg.recordId!, purchaseId: orphanPurchaseId }],
        }),
      });
      assert.equal(beforeDeadlineRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      // (c) Mismatched conversationId or purchaseId or !hasHydratedMedia() leaves orphan untouched!
      now += 120_000;
      const wrongConvRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: otherConv.recordId!,
          candidates: [{ assistantMessageRecordId: orphanMsg.recordId!, purchaseId: orphanPurchaseId }],
        }),
      });
      assert.equal(wrongConvRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      const wrongPurchaseRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: conv.recordId!,
          candidates: [
            {
              assistantMessageRecordId: orphanMsg.recordId!,
              purchaseId: 'mp_12341234123412341234123412341234',
            },
          ],
        }),
      });
      assert.equal(wrongPurchaseRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      pointers.setHydrated(false);
      const unhydratedRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversationId: conv.recordId!,
          candidates: [{ assistantMessageRecordId: orphanMsg.recordId!, purchaseId: orphanPurchaseId }],
        }),
      });
      assert.equal(unhydratedRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);
      pointers.setHydrated(true);

      // (d) Orphan older than 2,000 vault messages is discovered and reconciled cleanly with targeted
      //     recordId queries and ZERO unscoped full-vault scans!
      const unscopedMessageScans: unknown[] = [];
      const targetedMessageQueries: string[] = [];
      const origWorkspaceData = env.workspace.data.bind(env.workspace);
      env.workspace.data = async (ownerDid, req, ctx) => {
        if (req.operation === 'query' && req.path === 'message') {
          if (!req.recordId) {
            unscopedMessageScans.push(req);
            // Simulate a vault with > 2,000 newer messages where a 20-page scan can NEVER reach this old orphan!
            return {
              records: Array.from({ length: 100 }, (_, i) => ({
                id: `newer-unrelated-msg-${i}`,
                module: BRIAND_PROTOCOL_URI,
                path: 'message',
                dataCid: `cid-${i}`,
                createdAt: new Date(now).toISOString(),
                updatedAt: new Date(now).toISOString(),
                data: { conversationId: otherConv.recordId!, role: 'user', content: 'unrelated' },
              })),
              cursor: `page-${unscopedMessageScans.length}`,
            };
          }
          targetedMessageQueries.push(req.recordId);
        }
        return origWorkspaceData(ownerDid, req, ctx);
      };
      try {
        const recoverRes = await fetch(`${http.baseUrl}/media-orders/reconcile`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId: conv.recordId!,
            candidates: [{ assistantMessageRecordId: orphanMsg.recordId!, purchaseId: orphanPurchaseId }],
          }),
        });
        assert.equal(recoverRes.status, 200);
      } finally {
        env.workspace.data = origWorkspaceData;
      }

      assert.equal(unscopedMessageScans.length, 0, 'MUST NEVER perform unscoped full-vault message scans');
      assert.ok(targetedMessageQueries.length >= 1, 'Must reload candidate via targeted recordId query');
      assert.ok(
        targetedMessageQueries.every(id => id === orphanMsg.recordId!),
        'Every message query must target ONLY the supplied candidate recordId',
      );
      assert.equal(proxy.cancelCalls.length, 1);
      assert.equal(proxy.cancelCalls[0]!.purchaseId, orphanPurchaseId);
      assert.equal(proxy.cancelCalls[0]!.body.suppressIfSubmitted, false);

      const patchedOrphan = (
        await env.dwn.execute({
          operation: 'query',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: orphanMsg.recordId!,
        })
      ).records![0]!;
      assert.equal((patchedOrphan.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((patchedOrphan.data.mediaOrder as MessageMediaOrder).failureCode, 'closed_unsubmitted');
      assert.match(String(patchedOrphan.data.content), /nothing was counted against your weekly allowance/i);
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('clears stale RAM handoff on pre-submit DWN_UNAVAILABLE child failure so sweeps never skip forever and order expires cleanly past submitDeadlineAtMs ($0)', async () => {
    let now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();
    let failPreSubmitLookup = true;

    const env = await createWorkspaceTestEnv({
      prefix: 'media-stale-handoff',
      now: () => now,
      executeBackgroundData: async (_owner, op, opts, fallback) => {
        if (op.operation === 'find-attachment-by-upload-id' && failPreSubmitLookup) {
          failPreSubmitLookup = false;
          throw Object.assign(new Error('DWN temporarily unavailable'), {
            status: 503,
            code: 'DWN_UNAVAILABLE',
          });
        }
        return fallback(op, opts);
      },
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Autumn river drone shot' });
          return inferenceResult('Drafted video.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: { getProxyClient: () => proxy, pointerStore: pointers, nowMs: () => now, pollBackoffMs: [5] },
      },
    });

    try {
      env.workspace.start();
      const turn = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Create a river video', conversationKey: 'conversation-media-stale-handoff-01' },
        'req-stale-handoff-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(turn.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turn.id, buildApproveBody(wait.progress!.pendingMedia!));
      const doneTurn = await env.untilJob(turn.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg = (
        doneTurn.result as { assistantMessage: { id: string; conversationId: string; mediaOrder: MessageMediaOrder } }
      ).assistantMessage;

      // Child hits injected 503 DWN_UNAVAILABLE during pre-submit find-attachment-by-upload-id -> fails terminally (maxAttempts: 1).
      await until(
        () => env.ledger.list(env.owner, { kind: 'media.generate' }).some(j => j.status === 'failed'),
        'media.generate child fails terminally after pre-submit DWN_UNAVAILABLE',
      );
      assert.equal(proxy.videoSubmitCalls.length, 0, 'No provider submit occurred before DWN_UNAVAILABLE');
      assert.equal(pointers.listActiveMedia().length, 1);

      // Sweep BEFORE submitDeadlineAtMs: MUST NOT skip as locally owned (skippedOwned === 0)!
      const sweepBefore = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(sweepBefore.skippedOwned, 0, 'Failed child must NOT leave stale RAM handoff blocking sweeps');
      assert.equal(proxy.cancelCalls.length, 0, 'Must wait until submitDeadlineAtMs before closing unsubmitted');

      // Advance clock 10 minutes past submitDeadlineAtMs -> sweep closes order cleanly ($0 closed_unsubmitted)!
      now = msg.mediaOrder.submitDeadlineAtMs + 600_000;
      const sweepAfter = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(sweepAfter.skippedOwned, 0);
      assert.equal(sweepAfter.finalizedTerminal, 1);
      assert.deepEqual(pointers.listActiveMedia(), [], 'Pointer must be cleared after expiry');
      assert.equal(proxy.videoSubmitCalls.length, 0);
      assert.equal(proxy.cancelCalls.length, 1);
      assert.equal(proxy.cancelCalls[0]!.purchaseId, msg.mediaOrder.purchaseId);
      assert.equal(proxy.cancelCalls[0]!.body.suppressIfSubmitted, false);

      const finalMsg = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msg.id })
      ).records![0]!;
      assert.equal((finalMsg.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((finalMsg.data.mediaOrder as MessageMediaOrder).failureCode, 'closed_unsubmitted');
      assert.match(String(finalMsg.data.content), /nothing was counted against your weekly allowance/i);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('re-polls metadata (?poll=1) when a completed video initially lacks a download URL and fails explicitly after bounded retries if it stays missing', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    // Case (a): initial completed status lacks providerContentUrl -> /content returns 409 & 503 ->
    // subsequent ?poll=1 supplies providerContentUrl -> /content succeeds and attaches video!
    let mode: 'eventual_url' | 'persistent_missing_url' = 'eventual_url';
    const pollCountsByPurchase = new Map<string, number>();

    proxy.onGetPurchase = async (purchaseId, poll) => {
      const p = proxy.purchases.get(purchaseId)!;
      if (!poll) return { ...p };
      const count = (pollCountsByPurchase.get(purchaseId) ?? 0) + 1;
      pollCountsByPurchase.set(purchaseId, count);
      if (mode === 'eventual_url') {
        // Polls 1 & 2 return completed WITHOUT providerContentUrl; poll 3 supplies providerContentUrl!
        const completed: StoredProxyMediaPurchase = {
          ...p,
          provider: 'completed',
          billing: 'settled',
          userDebitMicroUsd: 350_000,
          ...(count >= 3 ? { providerContentUrl: 'https://provider.example/signed-video.mp4' } : {}),
        };
        proxy.purchases.set(purchaseId, completed);
        return completed;
      }
      // Persistent missing URL: every ?poll=1 returns completed + settled debit, NEVER supplies providerContentUrl!
      const completedNoUrl: StoredProxyMediaPurchase = {
        ...p,
        provider: 'completed',
        billing: 'settled',
        userDebitMicroUsd: 350_000,
      };
      proxy.purchases.set(purchaseId, completedNoUrl);
      return completedNoUrl;
    };

    const downloadErrorsByPurchase = new Map<string, number>();
    proxy.onDownloadVideo = async purchaseId => {
      const p = proxy.purchases.get(purchaseId);
      if (!p?.providerContentUrl) {
        const n = (downloadErrorsByPurchase.get(purchaseId) ?? 0) + 1;
        downloadErrorsByPurchase.set(purchaseId, n);
        throw new ExternalMediaProxyError(
          n % 2 === 1 ? 409 : 503,
          'MEDIA_CONTENT_NOT_READY',
          'Download URL is not ready yet.',
        );
      }
      return { bytes: TINY_MP4, contentType: 'video/mp4' };
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-missing-url-repoll',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Ocean mist over basalt cliffs' });
          return inferenceResult('Drafted video.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
          pollBackoffMs: [5],
          contentNotReadyBackoffMs: [5],
          maxContentNotReadyRetries: 6,
        },
      },
    });

    try {
      env.workspace.start();

      // (a) Eventual URL supplied by metadata re-poll (?poll=1) -> download & attach succeeds!
      const turnA = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Video A', conversationKey: 'conversation-media-url-a1' },
        'req-url-a1',
        { channel: 'site', actorId: env.owner },
      );
      const waitA = await env.untilJob(turnA.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turnA.id, buildApproveBody(waitA.progress!.pendingMedia!));
      const doneA = await env.untilJob(turnA.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msgA = (doneA.result as { assistantMessage: { id: string; mediaOrder: MessageMediaOrder } })
        .assistantMessage;
      const purchaseA = msgA.mediaOrder.purchaseId;

      await until(
        () =>
          env.ledger
            .list(env.owner, { kind: 'media.generate' })
            .some(j => j.progress?.mediaProgress?.purchaseId === purchaseA && j.status === 'succeeded'),
        'eventual-URL video job succeeds after metadata ?poll=1 refresh',
      );
      assert.equal(pollCountsByPurchase.get(purchaseA), 3, 'Must re-poll ?poll=1 after 409/503 until URL arrives');
      assert.equal(downloadErrorsByPurchase.get(purchaseA), 2);
      const storedA = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgA.id })
      ).records![0]!;
      assert.equal((storedA.data.mediaOrder as MessageMediaOrder).status, 'delivered');
      assert.equal((storedA.data.attachments as Array<{ mimeType: string }>).length, 1);
      assert.equal((storedA.data.attachments as Array<{ mimeType: string }>)[0]!.mimeType, 'video/mp4');
      assert.deepEqual(pointers.listActiveMedia(), []);

      // (b) Persistently missing URL -> hits bounded retry cap (6 re-polls) and stamps explicit terminal failure!
      mode = 'persistent_missing_url';
      const turnB = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Video B', conversationKey: 'conversation-media-url-b1' },
        'req-url-b1',
        { channel: 'site', actorId: env.owner },
      );
      const waitB = await env.untilJob(turnB.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turnB.id, buildApproveBody(waitB.progress!.pendingMedia!));
      const doneB = await env.untilJob(turnB.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msgB = (doneB.result as { assistantMessage: { id: string; mediaOrder: MessageMediaOrder } })
        .assistantMessage;
      const purchaseB = msgB.mediaOrder.purchaseId;

      await until(
        () =>
          env.ledger
            .list(env.owner, { kind: 'media.generate' })
            .some(j => j.progress?.mediaProgress?.purchaseId === purchaseB && j.status === 'succeeded'),
        'persistent missing-URL video job terminates cleanly after bounded retries',
      );
      // 1 initial completed poll + 6 bounded metadata re-polls = 7 total ?poll=1 calls; 1 + 6 = 7 /content attempts!
      assert.equal(pollCountsByPurchase.get(purchaseB), 7, 'Must stop re-polling at bounded cap (1 + 6)');
      assert.equal(downloadErrorsByPurchase.get(purchaseB), 7, 'Must stop /content retries at bounded cap (1 + 6)');
      assert.deepEqual(
        pointers.listActiveMedia(),
        [],
        'ActiveMediaPointer must be removed on terminal delivery failure',
      );

      const storedB = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msgB.id })
      ).records![0]!;
      assert.equal((storedB.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((storedB.data.mediaOrder as MessageMediaOrder).failureCode, 'provider_failed');
      assert.match(String(storedB.data.content), /download link remained unavailable/i);
      assert.match(String(storedB.data.content), /counted against your weekly video allowance/i);
      assert.doesNotMatch(String(storedB.data.content), /\$\d|credits/i);
      assert.equal(storedB.data.attachments, undefined);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('keeps retrying transient 503 NO_WORKER_TOKEN / UPSTREAM_DOWNLOAD_FAILED past maxContentNotReadyRetries and delivers video once /content recovers', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    let pollCount = 0;
    proxy.onGetPurchase = async (purchaseId, poll) => {
      const p = proxy.purchases.get(purchaseId)!;
      if (!poll) return { ...p };
      pollCount += 1;
      const completed: StoredProxyMediaPurchase = {
        ...p,
        provider: 'completed',
        billing: 'settled',
        userDebitMicroUsd: 350_000,
        providerContentUrl: 'https://provider.example/ready-video.mp4',
      };
      proxy.purchases.set(purchaseId, completed);
      return completed;
    };

    // Inject 8 transient 503 errors (> maxContentNotReadyRetries=3): alternating NO_WORKER_TOKEN & UPSTREAM_DOWNLOAD_FAILED!
    const transientFailures = 8;
    let downloadAttempts = 0;
    proxy.onDownloadVideo = async () => {
      downloadAttempts += 1;
      if (downloadAttempts <= transientFailures) {
        if (downloadAttempts % 2 === 1) {
          throw new ExternalMediaProxyError(503, 'NO_WORKER_TOKEN', 'Worker proxy token is unavailable.');
        }
        throw new ExternalMediaProxyError(503, 'UPSTREAM_DOWNLOAD_FAILED', 'Transient upstream CDN 503.');
      }
      return { bytes: TINY_MP4, contentType: 'video/mp4' };
    };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-transient-503-download',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_video', { prompt: 'Time-lapse clouds over mountain ridge' });
          return inferenceResult('Drafted video.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
          pollBackoffMs: [5],
          contentNotReadyBackoffMs: [5],
          maxContentNotReadyRetries: 3,
        },
      },
    });

    try {
      env.workspace.start();
      const turn = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Generate clouds video', conversationKey: 'conversation-media-transient-503-01' },
        'req-transient-503-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(turn.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, turn.id, buildApproveBody(wait.progress!.pendingMedia!));
      const doneTurn = await env.untilJob(turn.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg = (doneTurn.result as { assistantMessage: { id: string; mediaOrder: MessageMediaOrder } })
        .assistantMessage;

      await until(
        () =>
          env.ledger
            .list(env.owner, { kind: 'media.generate' })
            .some(j => j.progress?.mediaProgress?.purchaseId === msg.mediaOrder.purchaseId && j.status === 'succeeded'),
        'video job delivers cleanly after 8 transient 503 download errors',
      );

      assert.equal(downloadAttempts, transientFailures + 1);
      assert.equal(pollCount, 1, 'Transient 503 download errors must NOT trigger missing-URL ?poll=1 retries');
      assert.deepEqual(pointers.listActiveMedia(), []);

      const stored = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msg.id })
      ).records![0]!;
      assert.equal((stored.data.mediaOrder as MessageMediaOrder).status, 'delivered');
      const attachments = stored.data.attachments as Array<{ mimeType: string; size: number }>;
      assert.equal(attachments.length, 1);
      assert.equal(attachments[0]!.mimeType, 'video/mp4');
      assert.equal(attachments[0]!.size, TINY_MP4.byteLength);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('sends POST /v1/external-media/purchases/:id/ack-delivery with { outcome: "delivered" } ONCE and strictly AFTER write-attachment on normal image generation', async () => {
    const now = 1_800_000_000_000;
    const pointers = new InMemoryActiveMediaPointerStore();
    const events: string[] = [];
    const ackRequests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    let submitCount = 0;

    const proxyClient = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: '0123456789abcdef0123456789abcdef',
      getToken: () => 'tok-worker-ack-1',
      ackRetryBackoffMs: [5, 10],
      fetchImpl: async (url, init) => {
        const u = String(url);
        const h = (init?.headers ?? {}) as Record<string, string>;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        assert.equal(init?.redirect, 'manual');
        if (u === 'https://private-api.briand.app/v1/external-media/images') {
          submitCount += 1;
          events.push('submit-image');
          return new Response(
            JSON.stringify({
              outcome: 'completed',
              purchaseId: body!.purchaseId,
              model: body!.model,
              b64Json: TINY_PNG_BASE64,
              ceilingMicroUsd: body!.expectedCeilingMicroUsd,
              userDebitMicroUsd: 50_000,
              settlement: 'pending_ack',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('/ack-delivery')) {
          events.push('ack-delivery');
          ackRequests.push({ url: u, headers: h, body });
          const purchaseId = decodeURIComponent(u.split('/purchases/')[1]!.replace('/ack-delivery', ''));
          return new Response(
            JSON.stringify({
              ok: true,
              purchase: {
                purchaseId,
                kind: 'image',
                model: 'google/gemini-nano-banana-3',
                catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
                providerOnly: ['google-vertex', 'google-ai-studio'],
                dataCollection: 'deny',
                submitDeadlineAtMs: now + 300_000,
                ceilingMicroUsd: 150_000,
                estimatedMicroUsd: 50_000,
                billing: 'settled',
                billingReason: 'completed',
                userDebitMicroUsd: 50_000,
                provider: 'completed',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      },
    });

    const env = await createWorkspaceTestEnv({
      prefix: 'media-img-ack-normal',
      now: () => now,
      executeBackgroundData: async (_owner, op, opts, fallback) => {
        if (op.operation === 'write-attachment') {
          events.push('write-attachment');
        }
        return fallback(op, opts);
      },
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', { prompt: 'Sunlit cedar teahouse in spring rain' });
          return inferenceResult('Drafted image.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxyClient,
          pointerStore: pointers,
          nowMs: () => now,
        },
      },
    });

    try {
      env.workspace.start();
      const job = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Generate a teahouse image', conversationKey: 'conversation-media-ack-1' },
        'req-ack-1',
        { channel: 'site', actorId: env.owner },
      );
      const wait = await env.untilJob(job.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, job.id, buildApproveBody(wait.progress!.pendingMedia!));
      const completed = await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });

      const assistant = (completed.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      const mediaOrder = assistant.mediaOrder as MessageMediaOrder;
      const purchaseId = mediaOrder.purchaseId;
      assert.equal(submitCount, 1);
      assert.equal(ackRequests.length, 1, 'ack-delivery must be called exactly once');
      assert.equal(
        ackRequests[0]!.url,
        `https://private-api.briand.app/v1/external-media/purchases/${encodeURIComponent(purchaseId)}/ack-delivery`,
      );
      assert.equal(ackRequests[0]!.headers.Authorization, 'Bearer tok-worker-ack-1');
      assert.equal(ackRequests[0]!.headers['X-Briand-Session-Id'], '0123456789abcdef0123456789abcdef');
      assert.equal(ackRequests[0]!.headers['Content-Type'], 'application/json');
      assert.deepEqual(ackRequests[0]!.body, { outcome: 'delivered' });
      assert.deepEqual(
        events,
        ['submit-image', 'write-attachment', 'ack-delivery'],
        'ack-delivery MUST occur strictly AFTER write-attachment succeeds',
      );

      assert.equal(mediaOrder.status, 'delivered');
      const attachments = assistant.attachments as Array<{ mimeType: string; size: number }>;
      assert.equal(attachments.length, 1);
      assert.equal(attachments[0]!.mimeType, 'image/png');
      assert.equal(attachments[0]!.size, TINY_PNG.byteLength);
      assert.deepEqual(pointers.listActiveMedia(), []);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('NEVER calls ack-delivery when /images returns truncated JSON, invalid/non-image bytes, or write-attachment fails', async () => {
    const now = 1_800_000_000_000;
    const pointers = new InMemoryActiveMediaPointerStore();
    let mode: 'truncated_json' | 'invalid_bytes' | 'write_fails' = 'truncated_json';
    let submitCalls = 0;
    let ackCalls = 0;
    let writeAttachmentAttempts = 0;

    const proxyClient = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: '0123456789abcdef0123456789abcdef',
      getToken: () => 'tok-worker-ack-2',
      ackRetryBackoffMs: [5, 10],
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (u.endsWith('/ack-delivery')) {
          ackCalls += 1;
          throw new Error('ack-delivery must NEVER be called on failed or invalid image delivery');
        }
        if (u === 'https://private-api.briand.app/v1/external-media/images') {
          submitCalls += 1;
          if (mode === 'truncated_json') {
            const full = JSON.stringify({
              outcome: 'completed',
              purchaseId: body!.purchaseId,
              model: body!.model,
              b64Json: TINY_PNG_BASE64,
              ceilingMicroUsd: body!.expectedCeilingMicroUsd,
              userDebitMicroUsd: 50_000,
              settlement: 'pending_ack',
            });
            // Drop the closing brace (exact round-3 truncated JSON reproduction).
            return new Response(full.slice(0, -1), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (mode === 'invalid_bytes') {
            return new Response(
              JSON.stringify({
                outcome: 'completed',
                purchaseId: body!.purchaseId,
                model: body!.model,
                b64Json: Buffer.from('plain text — definitely not a PNG/JPEG/WebP/GIF').toString('base64'),
                ceilingMicroUsd: body!.expectedCeilingMicroUsd,
                userDebitMicroUsd: 50_000,
                settlement: 'pending_ack',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              outcome: 'completed',
              purchaseId: body!.purchaseId,
              model: body!.model,
              b64Json: TINY_PNG_BASE64,
              ceilingMicroUsd: body!.expectedCeilingMicroUsd,
              userDebitMicroUsd: 50_000,
              settlement: 'pending_ack',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.includes('/v1/external-media/purchases/')) {
          const purchaseId = decodeURIComponent(u.split('/purchases/')[1]!);
          // Proxy cron released the unacknowledged streaming image at $0.
          return new Response(
            JSON.stringify({
              purchase: {
                purchaseId,
                kind: 'image',
                model: 'google/gemini-nano-banana-3',
                catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
                providerOnly: ['google-vertex', 'google-ai-studio'],
                dataCollection: 'deny',
                submitDeadlineAtMs: now + 300_000,
                ceilingMicroUsd: 150_000,
                estimatedMicroUsd: 50_000,
                billing: 'released',
                billingReason: 'stream_interrupted',
                userDebitMicroUsd: 0,
                provider: 'completed',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      },
    });

    const env = await createWorkspaceTestEnv({
      prefix: 'media-img-no-ack-on-error',
      now: () => now,
      executeBackgroundData: async (_owner, op, opts, fallback) => {
        if (op.operation === 'write-attachment') {
          writeAttachmentAttempts += 1;
          if (mode === 'write_fails') {
            throw new JobExecutionError('DWN_WRITE_FAILED', 'Simulated DWN write failure before save.', false);
          }
        }
        return fallback(op, opts);
      },
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', { prompt: 'Test failure image prompt' });
          return inferenceResult('Drafted image.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxyClient,
          pointerStore: pointers,
          nowMs: () => now,
        },
      },
    });

    try {
      env.workspace.start();

      // Case A: Truncated / unparseable JSON from POST /v1/external-media/images -> 0 ack-delivery calls,
      // 0 write-attachment calls, 1 image submit, and reconciler resolves $0 undelivered_not_charged!
      mode = 'truncated_json';
      const t1 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Truncated image', conversationKey: 'conversation-media-noack-1' },
        'req-noack-1',
        { channel: 'site', actorId: env.owner },
      );
      const w1 = await env.untilJob(t1.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t1.id, buildApproveBody(w1.progress!.pendingMedia!));
      const d1 = await env.untilJob(t1.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg1 = (d1.result as { assistantMessage: { id: string } }).assistantMessage;

      assert.equal(submitCalls, 1, 'POST /images must never be retried');
      assert.equal(writeAttachmentAttempts, 0, 'Must not write attachment when JSON is truncated');
      assert.equal(ackCalls, 0, 'ack-delivery MUST NEVER be called on truncated JSON');

      const rec1 = await env.workspace.externalMedia.reconcileActiveMedia(env.owner);
      assert.equal(rec1.finalizedTerminal, 1);
      assert.equal(ackCalls, 0);
      assert.deepEqual(pointers.listActiveMedia(), []);
      const stored1 = (
        await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: msg1.id })
      ).records![0]!;
      assert.equal((stored1.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((stored1.data.mediaOrder as MessageMediaOrder).failureCode, 'undelivered_not_charged');
      assert.match(String(stored1.data.content), /nothing was counted against your weekly allowance/i);

      // Case B: Invalid/non-image bytes -> fails cleanly ($0), 0 write-attachment calls, 0 ack-delivery calls!
      mode = 'invalid_bytes';
      const t2 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Invalid bytes image', conversationKey: 'conversation-media-noack-2' },
        'req-noack-2',
        { channel: 'site', actorId: env.owner },
      );
      const w2 = await env.untilJob(t2.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t2.id, buildApproveBody(w2.progress!.pendingMedia!));
      const d2 = await env.untilJob(t2.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg2 = (d2.result as { assistantMessage: { mediaOrder: MessageMediaOrder; content: string } })
        .assistantMessage;

      assert.equal(submitCalls, 2);
      assert.equal(writeAttachmentAttempts, 0, 'Must not write attachment when image sniff fails');
      assert.equal(ackCalls, 0, 'ack-delivery MUST NEVER be called on invalid/non-image bytes');
      assert.equal(msg2.mediaOrder.status, 'failed');
      assert.equal(msg2.mediaOrder.failureCode, 'provider_failed');
      assert.match(msg2.content, /nothing was counted against your weekly allowance/i);
      assert.deepEqual(pointers.listActiveMedia(), []);

      // Case C: write-attachment fails before saving -> 0 ack-delivery calls!
      mode = 'write_fails';
      const t3 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Write fails image', conversationKey: 'conversation-media-noack-3' },
        'req-noack-3',
        { channel: 'site', actorId: env.owner },
      );
      const w3 = await env.untilJob(t3.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t3.id, buildApproveBody(w3.progress!.pendingMedia!));
      await until(
        () => env.ledger.get(env.owner, t3.id).status === 'failed',
        'turn fails cleanly when write-attachment throws DWN_UNAVAILABLE',
      );
      assert.equal(submitCalls, 3);
      assert.equal(writeAttachmentAttempts, 1);
      assert.equal(ackCalls, 0, 'ack-delivery MUST NEVER be called when write-attachment fails');
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('retries transient 503 and truncated-200 ack-delivery idempotently without re-calling POST /images, and preserves saved image if all ack retries fail', async () => {
    const now = 1_800_000_000_000;
    const pointers = new InMemoryActiveMediaPointerStore();
    let scenario: 'recover_on_3rd' | 'all_503' = 'recover_on_3rd';
    let imageSubmits = 0;
    let ackAttemptsForCurrent = 0;

    const makePurchase = (purchaseId: string) => ({
      purchaseId,
      kind: 'image',
      model: 'google/gemini-nano-banana-3',
      catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
      providerOnly: ['google-vertex', 'google-ai-studio'],
      dataCollection: 'deny',
      submitDeadlineAtMs: now + 300_000,
      ceilingMicroUsd: 150_000,
      estimatedMicroUsd: 50_000,
      billing: 'settled',
      billingReason: 'completed',
      userDebitMicroUsd: 50_000,
      provider: 'completed',
    });

    const proxyClient = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: '0123456789abcdef0123456789abcdef',
      getToken: () => 'tok-worker-ack-retry',
      ackRetryBackoffMs: [5, 10],
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (u === 'https://private-api.briand.app/v1/external-media/images') {
          imageSubmits += 1;
          return new Response(
            JSON.stringify({
              outcome: 'completed',
              purchaseId: body!.purchaseId,
              model: body!.model,
              b64Json: TINY_PNG_BASE64,
              ceilingMicroUsd: body!.expectedCeilingMicroUsd,
              userDebitMicroUsd: 50_000,
              settlement: 'pending_ack',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('/ack-delivery')) {
          ackAttemptsForCurrent += 1;
          assert.deepEqual(body, { outcome: 'delivered' });
          const purchaseId = decodeURIComponent(u.split('/purchases/')[1]!.replace('/ack-delivery', ''));
          if (scenario === 'recover_on_3rd') {
            if (ackAttemptsForCurrent === 1) {
              return new Response(JSON.stringify({ code: 'TEMPORARY_UNAVAILABLE', error: 'Transient 503' }), {
                status: 503,
              });
            }
            if (ackAttemptsForCurrent === 2) {
              // Truncated HTTP 200 body -> 502 INVALID_PROXY_RESPONSE -> retried idempotently!
              return new Response('{"ok":true', { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return new Response(
              JSON.stringify({ ok: true, purchase: makePurchase(purchaseId), settlement: 'deferred_to_cron' }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          return new Response(JSON.stringify({ code: 'TEMPORARY_UNAVAILABLE', error: 'Still 503' }), { status: 503 });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      },
    });

    // Direct client check: non-retryable 404 fails immediately on attempt 1 (no retries).
    let nonRetryableCalls = 0;
    const client404 = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: '0123456789abcdef0123456789abcdef',
      getToken: () => 'tok-worker-ack-404',
      ackRetryBackoffMs: [5, 10],
      fetchImpl: async () => {
        nonRetryableCalls += 1;
        return new Response(JSON.stringify({ code: 'MEDIA_PURCHASE_NOT_FOUND', error: 'Not found' }), { status: 404 });
      },
    });
    await assert.rejects(
      () => client404.ackImageDelivery('mp_40404040404040404040404040404040'),
      (err: ExternalMediaProxyError) => err.status === 404 && err.code === 'MEDIA_PURCHASE_NOT_FOUND',
    );
    assert.equal(nonRetryableCalls, 1, '4xx errors on ack-delivery must not retry');

    const env = await createWorkspaceTestEnv({
      prefix: 'media-img-ack-retries',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', { prompt: 'Misty mountain pine forest' });
          return inferenceResult('Drafted image.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxyClient,
          pointerStore: pointers,
          nowMs: () => now,
        },
      },
    });

    try {
      env.workspace.start();

      // Case A: 503 -> truncated 200 -> 200 ok: succeeds on 3rd ack attempt with still only 1 POST /images!
      scenario = 'recover_on_3rd';
      ackAttemptsForCurrent = 0;
      const t1 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Retryable ack image', conversationKey: 'conversation-media-ack-retry-1' },
        'req-ack-retry-1',
        { channel: 'site', actorId: env.owner },
      );
      const w1 = await env.untilJob(t1.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t1.id, buildApproveBody(w1.progress!.pendingMedia!));
      const d1 = await env.untilJob(t1.id, 'succeeded', { failOnUnexpectedWaiting: true });

      assert.equal(imageSubmits, 1, 'Retries on ack-delivery MUST NOT re-call POST /v1/external-media/images');
      assert.equal(ackAttemptsForCurrent, 3, 'Must retry 503 and truncated 200 until 3rd attempt succeeds');
      const a1 = (d1.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal((a1.mediaOrder as MessageMediaOrder).status, 'delivered');
      assert.equal((a1.attachments as Array<{ mimeType: string }>).length, 1);

      // Case B: Persistent 503 on all 3 ack attempts -> stops at 3 attempts, 1 POST /images,
      // and DOES NOT throw away the already-saved image in DWN!
      scenario = 'all_503';
      ackAttemptsForCurrent = 0;
      const t2 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Exhausted ack image', conversationKey: 'conversation-media-ack-retry-2' },
        'req-ack-retry-2',
        { channel: 'site', actorId: env.owner },
      );
      const w2 = await env.untilJob(t2.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, t2.id, buildApproveBody(w2.progress!.pendingMedia!));
      const d2 = await env.untilJob(t2.id, 'succeeded', { failOnUnexpectedWaiting: true });

      assert.equal(imageSubmits, 2, 'Still only 1 POST /v1/external-media/images for second turn');
      assert.equal(ackAttemptsForCurrent, 3, 'Bounded at 3 total ack attempts');
      const a2 = (d2.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal((a2.mediaOrder as MessageMediaOrder).status, 'delivered');
      const attachments2 = a2.attachments as Array<{ mimeType: string; size: number }>;
      assert.equal(attachments2.length, 1, 'Post-save ack failure must NEVER discard the saved image');
      assert.equal(attachments2[0]!.mimeType, 'image/png');
      assert.equal(attachments2[0]!.size, TINY_PNG.byteLength);
      assert.deepEqual(pointers.listActiveMedia(), []);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('sends best-effort idempotent ack-delivery during fresh-VM find-attachment-by-upload-id image recovery before removing ActiveMediaPointer', async () => {
    const now = 1_800_000_000_000;
    const purchaseId = 'mp_99998888777766665555444433332222';

    // VM 1 saves conversation, pending image placeholder, AND real encrypted PNG attachment to DWN,
    // then crashes right between write-attachment and ackImageDelivery!
    const env1 = await createWorkspaceTestEnv({ prefix: 'media-freshvm-img-ack', now: () => now });
    try {
      const conv = await env1.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'conversation',
        operationId: 'conv-fresh-img-1',
        data: {
          logicalId: 'conv-fresh-img',
          title: 'Fresh VM Image Ack',
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        },
      });
      const msg = await env1.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-fresh-img-1',
        data: {
          logicalId: 'msg-fresh-img-1',
          conversationId: conv.recordId!,
          role: 'assistant',
          content: 'Creating your image…',
          mediaOrder: {
            purchaseId,
            kind: 'image',
            model: 'google/gemini-nano-banana-3',
            filename: 'recovered.png',
            submitDeadlineAtMs: now + 300_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });
      const att = await env1.dwn.execute({
        operation: 'write-attachment',
        operationId: externalMediaOperationId(purchaseId),
        uploadId: externalMediaUploadId(purchaseId),
        filename: 'recovered.png',
        mimeType: 'image/png',
        data: TINY_PNG_BASE64,
      });
      assert.ok(att.attachmentRef?.recordId);

      // Fresh replacement VM 2: empty SQLite outbox, fresh job ledger, real ExternalMediaProxyClient!
      const freshOutbox = new BackgroundDwnStore({
        ownerDid: env1.owner,
        path: join(env1.f.dir, 'fresh-vm2-img-outbox.sqlite'),
        acquire: env1.f.acquire,
        resolveBundle: async module =>
          internalWorkspaceBundle(module) ?? PROTOCOL_CATALOG.find(b => b.definition.module === module),
      });
      const freshLedger = new BackgroundJobLedger({
        path: join(env1.f.dir, 'fresh-vm2-img-jobs.sqlite'),
        secret: 'y'.repeat(32),
        now: () => now + 30_000,
      });
      const freshRunner = new BackgroundJobRunner(freshLedger, { pollMs: 10 });
      const freshPointers = new InMemoryActiveMediaPointerStore({
        initial: [
          {
            purchaseId,
            kind: 'image',
            model: 'google/gemini-nano-banana-3',
            filename: 'recovered.png',
            conversationId: conv.recordId!,
            assistantMessageRecordId: msg.recordId!,
            submitDeadlineAtMs: now + 300_000,
            createdAt: new Date(now).toISOString(),
          },
        ],
      });

      const pointerStateDuringAck: number[] = [];
      const ackBodies: unknown[] = [];
      const otherUrls: string[] = [];
      const freshProxyClient = new ExternalMediaProxyClient({
        baseUrl: 'https://private-api.briand.app',
        sessionId: 'fedcba9876543210fedcba9876543210',
        getToken: () => 'tok-worker-vm2',
        ackRetryBackoffMs: [5, 10],
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (
            u ===
            `https://private-api.briand.app/v1/external-media/purchases/${encodeURIComponent(purchaseId)}/ack-delivery`
          ) {
            pointerStateDuringAck.push(freshPointers.listActiveMedia().length);
            ackBodies.push(JSON.parse(String(init?.body)));
            return new Response(
              JSON.stringify({
                ok: true,
                purchase: {
                  purchaseId,
                  kind: 'image',
                  model: 'google/gemini-nano-banana-3',
                  catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
                  providerOnly: ['google-vertex', 'google-ai-studio'],
                  dataCollection: 'deny',
                  submitDeadlineAtMs: now + 300_000,
                  ceilingMicroUsd: 150_000,
                  estimatedMicroUsd: 50_000,
                  billing: 'settled',
                  billingReason: 'completed',
                  userDebitMicroUsd: 50_000,
                  provider: 'completed',
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          otherUrls.push(u);
          throw new Error(`Unexpected proxy call during Step B image recovery: ${u}`);
        },
      });

      const freshWorkspace = new BackgroundWorkspace(
        {
          jobs: freshLedger,
          jobRunner: freshRunner,
          executeBackgroundData: (_owner, op, opts) => freshOutbox.execute(op, opts?.assertActive),
          appArtifact: async () => {
            throw new Error('unused');
          },
          purgeOwner: async () => ({ ok: true, forgottenCount: 0, forgottenJobIds: [] }),
        },
        {
          externalMediaEnabled: true,
          externalMedia: {
            getProxyClient: () => freshProxyClient,
            pointerStore: freshPointers,
            nowMs: () => now + 30_000,
          },
        },
      );

      try {
        const report = await freshWorkspace.externalMedia.reconcileActiveMedia(env1.owner);
        assert.equal(report.recoveredFromDwn, 1);
        assert.deepEqual(otherUrls, [], 'Step B recovery must not re-submit or poll proxy');
        assert.deepEqual(
          ackBodies,
          [{ outcome: 'delivered' }],
          'Step B image recovery must send idempotent ack-delivery',
        );
        assert.deepEqual(
          pointerStateDuringAck,
          [1],
          'ack-delivery must be called BEFORE ActiveMediaPointer is removed',
        );
        assert.deepEqual(freshPointers.listActiveMedia(), [], 'ActiveMediaPointer must be removed after recovery');

        const updatedMsg = (
          await freshOutbox.execute({
            operation: 'query',
            module: BRIAND_PROTOCOL_URI,
            path: 'message',
            recordId: msg.recordId!,
          })
        ).records![0]!;
        assert.equal((updatedMsg.data.mediaOrder as MessageMediaOrder).status, 'delivered');
        const refs = updatedMsg.data.attachments as Array<{ recordId: string; mimeType: string }>;
        assert.equal(refs.length, 1);
        assert.equal(refs[0]!.recordId, att.attachmentRef!.recordId);
        assert.equal(refs[0]!.mimeType, 'image/png');
      } finally {
        freshWorkspace.dispose();
        await freshRunner.close();
        freshLedger.close();
        freshOutbox.close();
      }
    } finally {
      env1.workspace.dispose();
      await env1.cleanup();
    }
  });

  it('merges generated image after 3 and 4 prior code-tool files (up to 16 assistant attachments) and rejects at 16 files or 30 MiB BEFORE provider submission ($0 spent)', async () => {
    const now = 1_800_000_000_000;
    const proxy = new FakeMediaProxy();
    const pointers = new InMemoryActiveMediaPointerStore();

    type Scenario = {
      name: string;
      priorFiles: number;
      mediaKind: 'image' | 'video';
      fileSizeBytes?: number;
    };
    let activeScenario: Scenario = { name: 'three-files', priorFiles: 3, mediaKind: 'image' };

    const env = await createWorkspaceTestEnv({
      prefix: 'media-code-files-cap',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          const perCall = activeScenario.fileSizeBytes ? activeScenario.priorFiles : 4;
          const totalRuns = Math.ceil(activeScenario.priorFiles / perCall);
          for (let runIdx = 0; runIdx < totalRuns; runIdx += 1) {
            const remaining = activeScenario.priorFiles - runIdx * perCall;
            const count = Math.min(perCall, remaining);
            const res = await execTool(input, 'run_code', {
              code: `// generate ${count} files`,
              purpose: `Generate batch ${runIdx + 1}`,
              params: { batch: runIdx, count, fileSizeBytes: activeScenario.fileSizeBytes ?? 0 },
            });
            assert.equal((res.result as { status?: string }).status, 'ok');
          }
          const draft = await execTool(
            input,
            activeScenario.mediaKind === 'image' ? 'generate_image' : 'generate_video',
            { prompt: `Create ${activeScenario.mediaKind} for ${activeScenario.name}` },
          );
          assert.equal((draft.result as { status?: string }).status, 'waiting_review');
          return inferenceResult('Drafted media after code files.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        codeSandbox: {
          run: async input => {
            const params = (input.data?.params ?? {}) as { batch?: number; count?: number; fileSizeBytes?: number };
            const batch = params.batch ?? 0;
            const count = params.count ?? 0;
            const fileSizeBytes = params.fileSizeBytes ?? 0;
            const files = Array.from({ length: count }, (_, idx) => {
              const globalIdx = batch * 4 + idx + 1;
              let raw: string;
              if (fileSizeBytes > 0) {
                const head = `{"i":${globalIdx},"pad":"`;
                const tail = '"}';
                raw = `${head}${'a'.repeat(Math.max(0, fileSizeBytes - head.length - tail.length))}${tail}`;
              } else {
                raw = JSON.stringify({ file: globalIdx, ok: true });
              }
              const buf = Buffer.from(raw, 'utf8');
              return {
                filename: `data-${globalIdx}.json`,
                mimeType: 'application/json',
                data: buf.toString('base64'),
                size: buf.byteLength,
              };
            });
            return { ok: true, stdout: '', stderr: '', files, durationMs: 1 };
          },
        },
        externalMedia: {
          getProxyClient: () => proxy,
          pointerStore: pointers,
          nowMs: () => now,
        },
      },
    });

    try {
      env.workspace.start();

      // 1. 3 prior code-tool JSON files -> 4th attachment (PNG) merged & delivered cleanly.
      activeScenario = { name: 'three-files', priorFiles: 3, mediaKind: 'image' };
      const j3 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make 3 files and an image', conversationKey: 'conv-codefiles-3' },
        'req-codefiles-3',
        { channel: 'site', actorId: env.owner },
      );
      const w3 = await env.untilJob(j3.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, j3.id, buildApproveBody(w3.progress!.pendingMedia!));
      const d3 = await env.untilJob(j3.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg3 = (d3.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(proxy.imageCalls.length, 1);
      assert.equal((msg3.mediaOrder as MessageMediaOrder).status, 'delivered');
      const att3 = msg3.attachments as AttachmentRef[];
      assert.equal(att3.length, 4);
      assert.equal(att3.filter(a => a.mimeType === 'application/json').length, 3);
      assert.equal(att3.filter(a => a.mimeType === 'image/png').length, 1);

      // 2. 4 prior code-tool JSON files -> 5th attachment (PNG) merged & delivered cleanly (fixes round-4 P2!).
      activeScenario = { name: 'four-files', priorFiles: 4, mediaKind: 'image' };
      const j4 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make 4 files and an image', conversationKey: 'conv-codefiles-4' },
        'req-codefiles-4',
        { channel: 'site', actorId: env.owner },
      );
      const w4 = await env.untilJob(j4.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, j4.id, buildApproveBody(w4.progress!.pendingMedia!));
      const d4 = await env.untilJob(j4.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg4 = (d4.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(proxy.imageCalls.length, 2);
      assert.equal((msg4.mediaOrder as MessageMediaOrder).status, 'delivered');
      const att4 = msg4.attachments as AttachmentRef[];
      assert.equal(att4.length, 5, '4 code files + 5th generated PNG must all be attached');
      assert.equal(att4.filter(a => a.mimeType === 'application/json').length, 4);
      assert.equal(att4.filter(a => a.mimeType === 'image/png').length, 1);

      // 3. 16 (MAX_ASSISTANT_ATTACHMENTS) prior code-tool JSON files -> rejected cleanly BEFORE provider call ($0)!
      activeScenario = { name: 'sixteen-files-image', priorFiles: MAX_ASSISTANT_ATTACHMENTS, mediaKind: 'image' };
      const j16 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make 16 files and an image', conversationKey: 'conv-codefiles-16-img' },
        'req-codefiles-16-img',
        { channel: 'site', actorId: env.owner },
      );
      const w16 = await env.untilJob(j16.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, j16.id, buildApproveBody(w16.progress!.pendingMedia!));
      const d16 = await env.untilJob(j16.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg16 = (d16.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(proxy.imageCalls.length, 2, '16 prior files MUST reject BEFORE calling proxy.generateImage');
      assert.equal(proxy.ackCalls.length, 2, 'No ack-delivery when rejected before spend');
      assert.deepEqual(pointers.listActiveMedia(), []);
      assert.equal(msg16.mediaOrder, undefined, 'No mediaOrder placeholder should be created when rejected pre-spend');
      assert.match(String(msg16.content), /maximum of 16 attached files/i);
      assert.match(String(msg16.content), /nothing was counted against your weekly allowance/i);
      assert.doesNotMatch(String(msg16.content), /\$\d|credits/i);
      const att16 = msg16.attachments as AttachmentRef[];
      assert.equal(att16.length, MAX_ASSISTANT_ATTACHMENTS, 'All 16 prior code files must remain attached');

      // 4. 16 prior code-tool JSON files before an approved VIDEO -> also rejected cleanly BEFORE provider call ($0)!
      activeScenario = { name: 'sixteen-files-video', priorFiles: MAX_ASSISTANT_ATTACHMENTS, mediaKind: 'video' };
      const j16v = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make 16 files and a video', conversationKey: 'conv-codefiles-16-vid' },
        'req-codefiles-16-vid',
        { channel: 'site', actorId: env.owner },
      );
      const w16v = await env.untilJob(j16v.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, j16v.id, buildApproveBody(w16v.progress!.pendingMedia!));
      const d16v = await env.untilJob(j16v.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg16v = (d16v.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(proxy.videoSubmitCalls.length, 0, '16 prior files MUST reject BEFORE submitting video');
      assert.equal(env.ledger.list(env.owner, { kind: 'media.generate' }).length, 0, 'No media.generate job enqueued');
      assert.deepEqual(pointers.listActiveMedia(), []);
      assert.equal(msg16v.mediaOrder, undefined);
      assert.match(String(msg16v.content), /maximum of 16 attached files/i);
      assert.match(String(msg16v.content), /nothing was counted against your weekly allowance/i);
      assert.doesNotMatch(String(msg16v.content), /\$\d|credits/i);
      assert.equal((msg16v.attachments as AttachmentRef[]).length, MAX_ASSISTANT_ATTACHMENTS);

      // 5. Prior files already at 30 MiB (MAX_ATTACHMENTS_TOTAL_BYTES) -> rejected cleanly BEFORE provider call ($0)!
      activeScenario = {
        name: 'thirty-mib-image',
        priorFiles: 3,
        mediaKind: 'image',
        fileSizeBytes: 10 * 1024 * 1024, // 3 * 10 MiB = 30 MiB (=== MAX_ATTACHMENTS_TOTAL_BYTES)
      };
      const j30 = env.workspace.submit(
        env.owner,
        'assistant.turn',
        { text: 'Make 30 MiB of files and an image', conversationKey: 'conv-codefiles-30mib' },
        'req-codefiles-30mib',
        { channel: 'site', actorId: env.owner },
      );
      const w30 = await env.untilJob(j30.id, 'waiting_review');
      env.workspace.decideMediaApproval(env.owner, j30.id, buildApproveBody(w30.progress!.pendingMedia!));
      const d30 = await env.untilJob(j30.id, 'succeeded', { failOnUnexpectedWaiting: true });
      const msg30 = (d30.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
      assert.equal(proxy.imageCalls.length, 2, '30 MiB full message MUST reject BEFORE calling proxy.generateImage');
      assert.equal(msg30.mediaOrder, undefined);
      assert.match(String(msg30.content), /30 MiB attachment size limit/i);
      assert.match(String(msg30.content), /nothing was counted against your weekly allowance/i);
      assert.doesNotMatch(String(msg30.content), /\$\d|credits/i);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('derives authoritative billing copy from ackImageDelivery on output_too_large merge failures (settled, released, deferred_to_cron, unreachable 503) without guessing settled or resubmitting', async () => {
    const now = 1_800_000_000_000;
    const pointers = new InMemoryActiveMediaPointerStore();
    type AckMode = 'settled' | 'released' | 'deferred' | 'unreachable';
    let ackMode: AckMode = 'settled';
    let imageSubmits = 0;
    let ackAttempts = 0;

    const makePurchase = (
      purchaseId: string,
      overrides: Partial<StoredProxyMediaPurchase>,
    ): StoredProxyMediaPurchase => ({
      purchaseId,
      kind: 'image',
      model: 'google/gemini-nano-banana-3',
      catalogVersion: EXTERNAL_MEDIA_CATALOG.catalogVersion,
      providerOnly: ['google-vertex', 'google-ai-studio'],
      dataCollection: 'deny',
      submitDeadlineAtMs: now + 300_000,
      ceilingMicroUsd: 150_000,
      estimatedMicroUsd: 50_000,
      billing: 'settled',
      billingReason: 'completed',
      userDebitMicroUsd: 50_000,
      provider: 'completed',
      ...overrides,
    });

    const proxyClient = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: '0123456789abcdef0123456789abcdef',
      getToken: () => 'tok-worker-auth-ack',
      ackRetryBackoffMs: [5, 10],
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (u === 'https://private-api.briand.app/v1/external-media/images') {
          imageSubmits += 1;
          return new Response(
            JSON.stringify({
              outcome: 'completed',
              purchaseId: body!.purchaseId,
              model: body!.model,
              b64Json: TINY_PNG_BASE64,
              ceilingMicroUsd: body!.expectedCeilingMicroUsd,
              userDebitMicroUsd: 50_000,
              settlement: 'pending_ack',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('/ack-delivery')) {
          ackAttempts += 1;
          const purchaseId = decodeURIComponent(u.split('/purchases/')[1]!.replace('/ack-delivery', ''));
          if (ackMode === 'settled') {
            return new Response(
              JSON.stringify({
                ok: true,
                purchase: makePurchase(purchaseId, {
                  billing: 'settled',
                  billingReason: 'completed',
                  userDebitMicroUsd: 50_000,
                }),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (ackMode === 'released') {
            return new Response(
              JSON.stringify({
                ok: true,
                purchase: makePurchase(purchaseId, {
                  billing: 'released',
                  billingReason: 'stream_interrupted',
                  userDebitMicroUsd: 0,
                }),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (ackMode === 'deferred') {
            return new Response(
              JSON.stringify({
                ok: true,
                settlement: 'deferred_to_cron',
                purchase: makePurchase(purchaseId, {
                  billing: 'reserved',
                  userDebitMicroUsd: 50_000,
                }),
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ code: 'TEMPORARY_UNAVAILABLE', error: 'Proxy down' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch URL: ${u}`);
      },
    });

    // Direct client verification: ackImageDelivery returns authoritative { purchase, settlement? }.
    ackMode = 'settled';
    const directSettled = await proxyClient.ackImageDelivery('mp_11111111111111111111111111111111');
    assert.equal(directSettled.purchase.billing, 'settled');
    assert.equal(directSettled.purchase.userDebitMicroUsd, 50_000);
    assert.equal(directSettled.settlement, undefined);

    ackMode = 'released';
    const directReleased = await proxyClient.ackImageDelivery('mp_22222222222222222222222222222222');
    assert.equal(directReleased.purchase.billing, 'released');
    assert.equal(directReleased.purchase.userDebitMicroUsd, 0);

    ackMode = 'deferred';
    const directDeferred = await proxyClient.ackImageDelivery('mp_33333333333333333333333333333333');
    assert.equal(directDeferred.purchase.billing, 'reserved');
    assert.equal(directDeferred.settlement, 'deferred_to_cron');

    const env = await createWorkspaceTestEnv({
      prefix: 'media-ack-billing-outcomes',
      now: () => now,
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', { prompt: 'Full-message billing outcome verification image' });
          return inferenceResult('Drafted image.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxyClient,
          pointerStore: pointers,
          nowMs: () => now,
          // Fill the committed placeholder message right to (30 MiB - 10 bytes) so merging TINY_PNG (68 bytes)
          // deterministically fails with `output_too_large` AFTER write-attachment & ackImageDelivery!
          onAfterPlaceholderBeforePointerCommit: async purchaseId => {
            const messages = (
              await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message' })
            ).records!;
            const target = messages.find(
              m =>
                m.data.role === 'assistant' &&
                (m.data.mediaOrder as MessageMediaOrder | undefined)?.purchaseId === purchaseId,
            );
            assert.ok(target, 'Placeholder message must exist');
            const half = MAX_ATTACHMENTS_TOTAL_BYTES / 2;
            await env.dwn.execute({
              operation: 'commit',
              module: BRIAND_PROTOCOL_URI,
              path: 'message',
              recordId: target.id,
              expectedDataCid: target.dataCid,
              operationId: `fill-30mib:${purchaseId}`,
              data: {
                ...target.data,
                attachments: [
                  {
                    recordId: `fill-a-${purchaseId}`,
                    filename: 'part-a.bin',
                    mimeType: 'application/octet-stream',
                    size: half,
                  },
                  {
                    recordId: `fill-b-${purchaseId}`,
                    filename: 'part-b.bin',
                    mimeType: 'application/octet-stream',
                    size: half - 10,
                  },
                ],
              },
            });
          },
        },
      },
    });

    try {
      env.workspace.start();

      const runCase = async (mode: AckMode, idx: number) => {
        ackMode = mode;
        imageSubmits = 0;
        ackAttempts = 0;
        const job = env.workspace.submit(
          env.owner,
          'assistant.turn',
          { text: `Run ack outcome ${mode}`, conversationKey: `conv-ack-outcome-${idx}` },
          `req-ack-outcome-${idx}`,
          { channel: 'site', actorId: env.owner },
        );
        const wait = await env.untilJob(job.id, 'waiting_review');
        env.workspace.decideMediaApproval(env.owner, job.id, buildApproveBody(wait.progress!.pendingMedia!));
        const done = await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });
        const assistant = (done.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
        const order = assistant.mediaOrder as MessageMediaOrder;
        assert.equal(order.status, 'failed');
        assert.equal(order.failureCode, 'output_too_large');
        assert.equal(imageSubmits, 1, `${mode}: must submit image exactly once (zero resubmission)`);
        assert.deepEqual(pointers.listActiveMedia(), [], `${mode}: pointer must be cleared`);
        // Saved attachment MUST remain in DWN for every outcome!
        const saved = await env.dwn.execute({
          operation: 'find-attachment-by-upload-id',
          uploadId: externalMediaUploadId(order.purchaseId),
        });
        assert.ok(saved.attachmentRef?.recordId, `${mode}: saved PNG must be retained in DWN`);
        assert.equal(saved.attachmentRef.mimeType, 'image/png');
        return { content: String(assistant.content), ackAttempts };
      };

      // 1. Settled -> reports dollar-free weekly allowance copy (NEVER "$0.05"!).
      const settled = await runCase('settled', 1);
      assert.equal(settled.ackAttempts, 1);
      assert.match(settled.content, /counted against your weekly image allowance/i);
      assert.doesNotMatch(settled.content, /\$\d|credits/i);

      // 2. Released (cron released before late receipt) -> reports nothing counted against allowance!
      const released = await runCase('released', 2);
      assert.equal(released.ackAttempts, 1);
      assert.match(released.content, /nothing was counted against your weekly allowance/i);
      assert.doesNotMatch(released.content, /\$\d|credits/i);

      // 3. Deferred to cron (billing: 'reserved', settlement: 'deferred_to_cron') -> neutral copy!
      const deferred = await runCase('deferred', 3);
      assert.equal(deferred.ackAttempts, 1);
      assert.doesNotMatch(deferred.content, /\$\d|credits/i);
      assert.doesNotMatch(deferred.content, /nothing was counted/i);
      assert.match(deferred.content, /attachment size limit/i);

      // 4. All 3 ack attempts return 503 (unreachable) -> neutral copy, 3 ack retries, zero resubmission!
      const unreachable = await runCase('unreachable', 4);
      assert.equal(unreachable.ackAttempts, 3);
      assert.doesNotMatch(unreachable.content, /\$\d|credits/i);
      assert.doesNotMatch(unreachable.content, /nothing was counted/i);
      assert.match(unreachable.content, /attachment size limit/i);
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('normalizes generated image/video filename extensions to match sniffed MIME type (.jpg for JPEG, .webp for WebP, .png for PNG)', async () => {
    // 1. Direct helper checks across image & video MIME types and length cap.
    assert.equal(
      normalizeFilenameWithMime('red-origami-crane-desk.png', 'image', 'image/jpeg'),
      'red-origami-crane-desk.jpg',
    );
    assert.equal(
      normalizeFilenameWithMime('red-origami-crane-desk.jpeg', 'image', 'image/jpeg'),
      'red-origami-crane-desk.jpg',
    );
    assert.equal(
      normalizeFilenameWithMime('red-origami-crane-desk.png', 'image', 'image/webp'),
      'red-origami-crane-desk.webp',
    );
    assert.equal(
      normalizeFilenameWithMime('red-origami-crane-desk.jpg', 'image', 'image/png'),
      'red-origami-crane-desk.png',
    );
    assert.equal(normalizeFilenameWithMime('animated-clip.mp4', 'video', 'video/webm'), 'animated-clip.webm');
    assert.equal(normalizeFilenameWithMime('animated-clip.webm', 'video', 'video/mp4'), 'animated-clip.mp4');
    const overlong = normalizeFilenameWithMime(`${'a'.repeat(100)}.png`, 'image', 'image/jpeg');
    assert.ok(overlong.endsWith('.jpg'));
    assert.ok(overlong.length <= 80);

    // 2. Full inline image delivery with JPEG and WebP bytes when draft filename ends in .png:
    // BOTH saved AttachmentRef.filename AND patched mediaOrder.filename MUST reflect the sniffed extension!
    const TINY_JPEG_B64 = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]).toString('base64');
    const TINY_WEBP_B64 = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]).toString('base64');

    const proxy = new FakeMediaProxy();
    let currentImageB64 = TINY_JPEG_B64;
    let currentDraftFilename = 'red-origami-crane-desk.png';
    proxy.onGenerateImage = async req => ({
      outcome: 'completed',
      purchaseId: req.purchaseId,
      model: req.model,
      b64Json: currentImageB64,
      ceilingMicroUsd: req.expectedCeilingMicroUsd,
      userDebitMicroUsd: 37_274,
      settlement: 'pending_ack',
    });

    const env = await createWorkspaceTestEnv({
      prefix: 'media-jpeg-filename-norm',
      inference: createStubInference({
        run: async input => {
          await execTool(input, 'generate_image', {
            prompt: 'A red origami crane on a warm wooden desk',
            filename: currentDraftFilename,
          });
          return inferenceResult('Drafted image.');
        },
      }),
      workspace: {
        externalMediaEnabled: true,
        externalMedia: {
          getProxyClient: () => proxy,
          safety: allowAllSafety(),
        },
      },
    });

    try {
      env.workspace.start();

      for (const tc of [
        {
          b64: TINY_JPEG_B64,
          draftFilename: 'red-origami-crane-desk.png',
          expectedFilename: 'red-origami-crane-desk.jpg',
          expectedMime: 'image/jpeg',
          convKey: 'conv-jpeg-norm-1',
          reqId: 'req-jpeg-norm-1',
        },
        {
          b64: TINY_WEBP_B64,
          draftFilename: 'red-origami-crane-desk.png',
          expectedFilename: 'red-origami-crane-desk.webp',
          expectedMime: 'image/webp',
          convKey: 'conv-webp-norm-2',
          reqId: 'req-webp-norm-2',
        },
        {
          b64: TINY_PNG_BASE64,
          draftFilename: 'red-origami-crane-desk.jpg',
          expectedFilename: 'red-origami-crane-desk.png',
          expectedMime: 'image/png',
          convKey: 'conv-png-norm-03',
          reqId: 'req-png-norm-3',
        },
      ]) {
        currentImageB64 = tc.b64;
        currentDraftFilename = tc.draftFilename;
        const job = env.workspace.submit(
          env.owner,
          'assistant.turn',
          { text: `Generate ${tc.expectedMime}`, conversationKey: tc.convKey },
          tc.reqId,
          { channel: 'site', actorId: env.owner },
        );
        const wait = await env.untilJob(job.id, 'waiting_review');
        env.workspace.decideMediaApproval(env.owner, job.id, buildApproveBody(wait.progress!.pendingMedia!));
        const done = await env.untilJob(job.id, 'succeeded', { failOnUnexpectedWaiting: true });
        const assistant = (done.result as { assistantMessage: Record<string, unknown> }).assistantMessage;
        const order = assistant.mediaOrder as MessageMediaOrder;
        const attachments = assistant.attachments as AttachmentRef[];

        assert.equal(order.status, 'delivered');
        assert.equal(order.filename, tc.expectedFilename);
        assert.equal(attachments.length, 1);
        assert.equal(attachments[0]!.filename, tc.expectedFilename);
        assert.equal(attachments[0]!.mimeType, tc.expectedMime);

        const saved = await env.dwn.execute({
          operation: 'find-attachment-by-upload-id',
          uploadId: externalMediaUploadId(order.purchaseId),
        });
        assert.equal(saved.attachmentRef?.filename, tc.expectedFilename);
        assert.equal(saved.attachmentRef?.mimeType, tc.expectedMime);
      }
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });
});
