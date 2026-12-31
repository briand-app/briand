import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';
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
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { createBackgroundRouter } from './background-routes.js';
import { BackgroundWorkspace } from './background-workspace.js';
import {
  ExternalMediaProxyClient,
  ExternalMediaProxyError,
  InMemoryActiveMediaPointerStore,
  externalMediaOperationId,
  externalMediaUploadId,
  patchMediaResultOntoMessage,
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
  readonly videoSubmitCalls: VideoSubmitProxyRequest[] = [];
  readonly getPurchaseCalls: Array<{ purchaseId: string; poll?: boolean }> = [];
  readonly downloadCalls: string[] = [];
  readonly cancelCalls: Array<{ purchaseId: string; body: CancelPurchaseProxyRequest }> = [];

  onGenerateImage?: (req: ImageGenerateProxyRequest) => Promise<ImageGenerateProxyResponse>;
  onSubmitVideo?: (req: VideoSubmitProxyRequest) => Promise<VideoSubmitProxyResponse>;
  onGetPurchase?: (purchaseId: string, poll?: boolean) => Promise<StoredProxyMediaPurchase>;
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
      billing: 'settled',
      billingReason: 'completed',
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
    };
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
      estimatedMicroUsd: 350_000,
      billing: 'reserved',
      provider: 'accepted',
      providerJobId: `vid_${req.purchaseId.slice(3, 15)}`,
    };
    this.purchases.set(req.purchaseId, purchase);
    return { outcome: 'accepted', purchase };
  }

  async getPurchase(purchaseId: string, options?: { poll?: boolean }): Promise<StoredProxyMediaPurchase> {
    this.getPurchaseCalls.push({ purchaseId, poll: options?.poll });
    if (this.onGetPurchase) return this.onGetPurchase(purchaseId, options?.poll);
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
        providerOnly: ['google-ai-studio'],
        dataCollection: 'deny',
        submitDeadlineAtMs: Date.now(),
        ceilingMicroUsd: 450_000,
        estimatedMicroUsd: 350_000,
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
      assert.match(stopBodyA.message, /Canceled before sending — you weren’t charged/);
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
      assert.match(stopBodyB.message, /Stopped waiting — the request was already sent, so billing may still apply/);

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
    proxy.onGetPurchase = async (purchaseId, poll) => {
      const p = proxy.purchases.get(purchaseId)!;
      if (!poll) return { ...p };
      pollCount += 1;
      // First poll stays 'accepted' long enough for submit_and_deliver's 900ms deadline to fire,
      // while deliver_only finishes well within 900ms including real Enbox DWN attachment write!
      if (pollCount === 1) {
        await new Promise(resolve => setTimeout(resolve, 1_050));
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
      kindTimeoutMs: { 'media.generate': 900 },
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
            model: 'google/gemini-omni-1.2-flash',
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
            model: 'google/gemini-omni-1.2-flash',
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
      model: 'google/gemini-omni-1.2-flash',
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
      assert.match(msg17.content, /weren’t charged/);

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
            model: 'google/gemini-omni-1.2-flash',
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
        model: 'google/gemini-omni-1.2-flash',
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
          model: 'google/gemini-omni-1.2-flash',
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
            model: 'google/gemini-omni-1.2-flash',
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
        model: 'google/gemini-omni-1.2-flash',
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
      assert.match(String(recInt.data.content), /weren’t charged/);
      assert.equal((recChg.data.mediaOrder as MessageMediaOrder).failureCode, 'undelivered_charged');
      assert.match(String(recChg.data.content), /\$0\.05/);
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
      assert.match(m1.content, /weren’t charged/);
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
      assert.match(m2.content, /weren’t charged/);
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
      assert.match(String(storedM3.data.content), /\$0\.35/);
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

  it('recovers Step 4->5 crashed orphan over HTTP GET /media-orders?reconcile=1&conversationId=... and preserves finishing cancel resumeContext on "Update..." prompts', async () => {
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

      // Part 2 (Bug 2): HTTP GET /media-orders?reconcile=1&conversationId=<id> recovers Step 4->5 orphan from DWN!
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
            model: 'google/gemini-omni-1.2-flash',
            filename: 'http-orphan.mp4',
            submitDeadlineAtMs: now + 60_000,
            status: 'pending',
          },
          createdAt: new Date(now).toISOString(),
        },
      });

      // (a) Passive GET without reconcile=1 NEVER touches orphan even past deadline!
      now += 120_000;
      const passiveRes = await fetch(
        `${http.baseUrl}/media-orders?conversationId=${encodeURIComponent(conv.recordId!)}`,
      );
      assert.equal(passiveRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      // (b) Explicit reconcile=1 BEFORE submitDeadlineAtMs leaves orphan untouched!
      now -= 120_000;
      const beforeDeadlineRes = await fetch(
        `${http.baseUrl}/media-orders?reconcile=1&conversationId=${encodeURIComponent(conv.recordId!)}`,
      );
      assert.equal(beforeDeadlineRes.status, 200);
      assert.equal(proxy.cancelCalls.length, 0);

      // (c) Explicit reconcile=1 AFTER submitDeadlineAtMs recovers orphan from trusted DWN state!
      now += 120_000;
      const recoverRes = await fetch(
        `${http.baseUrl}/media-orders?reconcile=1&conversationId=${encodeURIComponent(conv.recordId!)}`,
      );
      assert.equal(recoverRes.status, 200);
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
      assert.match(String(patchedOrphan.data.content), /weren’t charged/);

      // (d) Paginated orphan discovery: verifies dateSort='createdDescending', limit=100, follows page-2 cursor,
      //     recovers a Step 4->5 orphan on page 2, and stops safely on a repeated cursor.
      const page2PurchaseId = 'mp_99990000000000000000000000000009';
      const page2Msg = await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: 'msg-http-orphan-page2',
        data: {
          logicalId: 'msg-http-orphan-page2',
          conversationId: conv.recordId!,
          role: 'assistant',
          content: 'Creating your video…',
          mediaOrder: {
            purchaseId: page2PurchaseId,
            kind: 'video',
            model: 'google/gemini-omni-1.2-flash',
            filename: 'page2-orphan.mp4',
            submitDeadlineAtMs: now - 1_000,
            status: 'pending',
          },
          createdAt: new Date(now - 60_000).toISOString(),
        },
      });
      const page2Record = (
        await env.dwn.execute({
          operation: 'query',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: page2Msg.recordId!,
        })
      ).records![0]!;

      const seenScanQueries: Array<{ dateSort?: string; limit?: number; cursor?: unknown }> = [];
      const origWorkspaceData = env.workspace.data.bind(env.workspace);
      env.workspace.data = async (ownerDid, req, ctx) => {
        if (req.operation === 'query' && req.path === 'message' && !req.recordId) {
          seenScanQueries.push({ dateSort: req.dateSort, limit: req.limit, cursor: req.cursor });
          if (req.cursor === undefined) {
            return { records: [], cursor: 'page-2-tok' };
          }
          if (req.cursor === 'page-2-tok') {
            return { records: [page2Record], cursor: 'page-2-tok' }; // intentionally repeated cursor -> must terminate!
          }
          return { records: [] };
        }
        return origWorkspaceData(ownerDid, req, ctx);
      };
      try {
        const page2Res = await fetch(
          `${http.baseUrl}/media-orders?reconcile=1&conversationId=${encodeURIComponent(conv.recordId!)}`,
        );
        assert.equal(page2Res.status, 200);
      } finally {
        env.workspace.data = origWorkspaceData;
      }
      assert.equal(seenScanQueries.length, 2, 'Must stop on repeated cursor after page 2');
      assert.deepEqual(seenScanQueries[0], { dateSort: 'createdDescending', limit: 100, cursor: undefined });
      assert.deepEqual(seenScanQueries[1], { dateSort: 'createdDescending', limit: 100, cursor: 'page-2-tok' });
      assert.equal(proxy.cancelCalls.at(-1)?.purchaseId, page2PurchaseId);
      assert.equal(proxy.cancelCalls.at(-1)?.body.suppressIfSubmitted, false);
      const patchedPage2 = (
        await env.dwn.execute({
          operation: 'query',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: page2Msg.recordId!,
        })
      ).records![0]!;
      assert.equal((patchedPage2.data.mediaOrder as MessageMediaOrder).status, 'failed');
      assert.equal((patchedPage2.data.mediaOrder as MessageMediaOrder).failureCode, 'closed_unsubmitted');
    } finally {
      await http.close();
      env.workspace.dispose();
      await env.cleanup();
    }
  });
});
