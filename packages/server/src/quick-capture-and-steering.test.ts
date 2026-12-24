import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { findFileReferenceFields, FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { CaptureService } from './capture/index.js';
import { BackgroundChatService } from './chat/index.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { MicroAppService } from './microapps/index.js';
import { createBackgroundRouter } from './background-routes.js';
import { InferenceAuth } from './inference-auth.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { isCompoundMultiStepRequest, TURN_PLAN_WAIT_CODE } from './turn-plan.js';
import type { InferenceProvider, InferenceRequest, InferenceResult } from './inference.js';
import { OpenRouterClient } from './inference.js';
import { createStubInference, generateResult, inferenceResult } from './test-support/background-workspace-harness.js';

const SECRET = Buffer.from('briand-quick-capture-steering-test-secret-32b!');
const OWNER = 'did:dht:quick-capture-owner';
const BOOKMARKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'bookmarks')!.definition.module;
const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const BUDGETS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'budgets')!;
const BOOKMARKS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bookmarks')!;
const EXPENSES_URI = PROTOCOL_CATALOG.find(b => b.id === 'expenses')?.definition.module ?? BOOKMARKS_URI;

function makeRecord(
  id: string,
  path: string,
  data: Record<string, unknown>,
  module = WORKSPACE_PROTOCOL_URI,
): BackgroundDataRecord {
  const now = new Date().toISOString();
  return {
    id,
    module,
    path,
    data,
    dataCid: `cid-${id}-${Object.keys(data).length}`,
    createdAt: now,
    updatedAt: now,
  };
}

function makeFakeInference(handlers: {
  run?: (req: InferenceRequest) => Promise<InferenceResult>;
  generate?: (req: Parameters<InferenceProvider['generate']>[0]) => ReturnType<InferenceProvider['generate']>;
}): InferenceProvider {
  return createStubInference({
    model: 'fixture-model',
    run:
      handlers.run ??
      (async () =>
        inferenceResult('Done.', {
          model: 'fixture-model',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          durationMs: 5,
          generationIds: ['gen-1'],
          sources: [],
        })),
    generate:
      handlers.generate ??
      (async () =>
        generateResult(
          JSON.stringify({
            summary: 'Research and stage records.',
            steps: [
              { id: 'step-1', title: 'Look up details' },
              { id: 'step-2', title: 'Stage records for review' },
            ],
          }),
          { usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'fixture-model' },
        )),
  });
}

function makeInMemoryData(initialModules: string[] = [BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI]) {
  const store = new Map<string, BackgroundDataRecord>();
  const promotedOps: string[] = [];
  const modules = new Set(initialModules);
  const key = (mod: string, path: string, id: string) => `${mod}\0${path}\0${id}`;
  const exec = async (_owner: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
    if (op.operation === 'status') return { ready: true, modules: [...modules] };
    if (op.operation === 'check-access') return { ready: modules.has(op.module), modules: [...modules] };
    if (op.operation === 'query') {
      const rows = [...store.values()].filter(
        r => r.module === op.module && r.path === op.path && (!op.recordId || r.id === op.recordId),
      );
      return { ready: true, records: rows };
    }
    if (op.operation === 'read-record') {
      const match = [...store.values()].find(r => r.module === op.module && r.id === op.recordId);
      return { ready: true, record: match };
    }
    if (op.operation === 'exists') {
      const found = [...store.values()].some(r => r.module === op.module && r.id === op.recordId);
      return { ready: true, exists: found };
    }
    if (op.operation === 'commit') {
      const id = op.recordId ?? `rec-${op.path}-${store.size + 1}`;
      const rec = makeRecord(id, op.path, op.data, op.module);
      store.set(key(op.module, op.path, id), rec);
      return { ready: true, committed: true, recordId: id, dataCid: rec.dataCid, record: rec };
    }
    if (op.operation === 'promote-attachment-to-file') {
      promotedOps.push(op.operationId);
      const fileId = `file-${op.attachmentRecordId}`;
      const mediaType = op.name?.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg';
      const fileRef = {
        recordId: fileId,
        contentRecordId: `${fileId}-content`,
        moduleUri: FILES_PROTOCOL_URI as typeof FILES_PROTOCOL_URI,
        modulePath: 'file' as const,
        contextId: fileId,
        name: op.name ?? 'receipt.jpg',
        mediaType,
        byteLength: 1024,
        sha256: 'a'.repeat(64),
      };
      store.set(
        key(FILES_PROTOCOL_URI, 'file', fileId),
        makeRecord(fileId, 'file', fileRef as unknown as Record<string, unknown>, FILES_PROTOCOL_URI),
      );
      return { ready: true, fileRef };
    }
    if (op.operation === 'read-file') {
      const rec = store.get(key(FILES_PROTOCOL_URI, 'file', op.recordId));
      if (!rec) return { ready: true };
      return {
        ready: true,
        file: {
          recordId: rec.id,
          contentRecordId: String(rec.data.contentRecordId ?? `${rec.id}-content`),
          name: String(rec.data.name ?? 'file.bin'),
          mediaType: String(rec.data.mediaType ?? 'application/octet-stream'),
          byteLength: Number(rec.data.byteLength ?? 1024),
          sha256: String(rec.data.sha256 ?? 'a'.repeat(64)),
          data: Buffer.from('bytes').toString('base64'),
        },
      };
    }
    if (op.operation === 'attachment') {
      return {
        ready: true,
        attachment: {
          filename: 'receipt.jpg',
          mimeType: 'image/jpeg',
          size: 1024,
          data: Buffer.from('fake-jpeg-data').toString('base64'),
        },
      };
    }
    return { ready: true, records: [] };
  };
  return { exec, store, promotedOps, modules };
}

test('#7: findFileReferenceFields selects only file-specific or files/v1-pinned fields, never generic RecordReference links', () => {
  const schema = {
    type: 'object',
    properties: {
      title: { type: 'string' },
      attachments: {
        type: 'array',
        items: {
          type: 'object',
          properties: { recordId: { type: 'string' }, moduleUri: { const: FILES_PROTOCOL_URI } },
        },
      },
      receiptFile: {
        type: 'object',
        properties: { recordId: { type: 'string' }, moduleUri: { const: FILES_PROTOCOL_URI } },
      },
      relatedRecord: {
        type: 'object',
        properties: { recordId: { type: 'string' }, moduleUri: { type: 'string' } },
      },
    },
  };
  assert.deepEqual(findFileReferenceFields(schema), [
    { field: 'receiptFile', isArray: false },
    { field: 'attachments', isArray: true },
  ]);

  // Verify against real catalog schemas
  assert.deepEqual(
    findFileReferenceFields(BOOKMARKS_BUNDLE.schemas['https://enbox.id/modules/bookmarks/v1/schemas/bookmark']),
    [],
  );
  assert.deepEqual(
    findFileReferenceFields(BUDGETS_BUNDLE.schemas['https://enbox.id/modules/budgets/v1/schemas/budget']),
    [],
  );
  assert.deepEqual(
    findFileReferenceFields(BILLS_BUNDLE.schemas['https://enbox.id/modules/bills/v1/schemas/payment']),
    [],
  );
  assert.deepEqual(findFileReferenceFields(BILLS_BUNDLE.schemas['https://enbox.id/modules/bills/v1/schemas/bill']), [
    { field: 'document', isArray: false },
  ]);
});

test('#6: BackgroundJobLedger steering validation, secret rejection, limit, consumeSteerings, and forgetSources cleanup', () => {
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    const job = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'assistant.turn',
      title: 'Test turn',
      input: { text: 'hello' },
      idempotencyKey: 'steer-1',
    });
    assert.throws(() => ledger.addSteering(OWNER, job.id, ''), /1 and 1,500/);
    assert.throws(
      () => ledger.addSteering(OWNER, job.id, 'use key sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456'),
      /secrets/,
    );
    for (let i = 1; i <= 10; i++) {
      const added = ledger.addSteering(OWNER, job.id, `Nudge ${i}`);
      assert.equal(added.steering.status, 'queued');
      assert.equal(added.job.progress?.steerings?.length, i);
    }
    assert.throws(() => ledger.addSteering(OWNER, job.id, 'Nudge 11'), /maximum of 10/);

    const lease = ledger.claim(10_000, ['assistant.turn']);
    assert.ok(lease);
    const consumed = ledger.consumeSteerings(lease);
    assert.equal(consumed.length, 10);
    assert.equal(consumed[0]!.text, 'Nudge 1');
    assert.equal(ledger.consumeSteerings(lease).length, 0);
    assert.equal(ledger.get(OWNER, job.id).progress?.steerings?.[0]?.status, 'applied');

    ledger.forgetSources(OWNER, [job.id]);
    assert.equal((ledger.get(OWNER, job.id).progress?.steerings ?? []).length, 0);
  } finally {
    ledger.close();
  }
});

test('#6: BackgroundJobLedger decidePlan validates approve/skip/secrets/state transitions', () => {
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    const job = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'assistant.turn',
      title: 'Compound',
      input: { text: 'Find events and build an app' },
      idempotencyKey: 'plan-1',
    });
    const lease = ledger.claim(10_000, ['assistant.turn'])!;
    ledger.checkpoint(lease, 'plan_preview', {
      plan: {
        summary: 'Two steps.',
        steps: [
          { id: 's1', title: 'Find events', enabled: true },
          { id: 's2', title: 'Build app', enabled: true },
        ],
        status: 'pending',
      },
    });
    ledger.wait(lease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });

    assert.throws(
      () =>
        ledger.decidePlan(OWNER, job.id, {
          action: 'approve',
          steps: [{ id: 's1', title: 'Find events', enabled: false }],
        }),
      /at least one step/,
    );
    assert.throws(
      () =>
        ledger.decidePlan(OWNER, job.id, {
          action: 'approve',
          steps: [{ id: 's1', title: 'Use sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456', enabled: true }],
        }),
      /secrets/,
    );
    const approved = ledger.decidePlan(OWNER, job.id, {
      action: 'approve',
      steps: [
        { id: 's1', title: 'Find upcoming Miami events', enabled: true },
        { id: 's2', title: 'Build app', enabled: false },
      ],
      userNote: 'Skip paid events',
    });
    assert.equal(approved.status, 'queued');
    assert.equal(approved.progress?.plan?.status, 'approved');
    assert.equal(approved.progress?.plan?.userNote, 'Skip paid events');
    assert.equal(approved.progress?.plan?.steps[1]?.enabled, false);
  } finally {
    ledger.close();
  }
});

test('#6: isCompoundMultiStepRequest stays silent on simple turns and pauses only on compound work', () => {
  assert.equal(isCompoundMultiStepRequest('What is the weather in Miami?'), false);
  assert.equal(isCompoundMultiStepRequest('Save AAPL to my watchlist.'), false);
  assert.equal(
    isCompoundMultiStepRequest('Find Art Basel events and save them to my calendar and add venues to Places.'),
    true,
  );
  assert.equal(isCompoundMultiStepRequest('Find top 5 coffee shops and build an interactive map app.'), true);
  assert.equal(isCompoundMultiStepRequest('Make me a plan to organize my summer trip and tasks.'), true);
  assert.equal(isCompoundMultiStepRequest('Find coffee shops and build an app', { quickCapture: true }), false);
  assert.equal(isCompoundMultiStepRequest('Find coffee shops and build an app', { voiceMode: true }), false);
  assert.equal(isCompoundMultiStepRequest('Find coffee shops and build an app', { voiceDump: true }), false);
});

test('#6: OpenRouterClient injects mid-flight steering between rounds and emits steering events', async () => {
  let round = 0;
  let queued = ['Keep it under two sentences.'];
  const seenUserMessages: string[] = [];
  const emitted: string[] = [];

  const client = new OpenRouterClient({
    apiKey: 'test-key',
    model: 'fixture-model',
    fetch: async (_url, init) => {
      round += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
      seenUserMessages.push(...body.messages.filter(m => m.role === 'user').map(m => String(m.content)));
      const sse =
        round === 1
          ? [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, id: 'call_1', function: { name: 'noop_read', arguments: '{}' } }],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              },
            ]
          : [{ choices: [{ delta: { content: 'Short steered reply.' }, finish_reason: 'stop' }] }];
      return new Response(sse.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });

  const result = await client.run({
    execution: 'background',
    messages: [{ role: 'user', content: 'Look up my info.' }],
    pollSteering: () => {
      if (round === 1 && queued.length) {
        const out = queued;
        queued = [];
        return out;
      }
      return [];
    },
    onEvent: event => {
      if (event.type === 'steering') emitted.push(event.text);
    },
    tools: [
      {
        definition: {
          type: 'function',
          function: {
            name: 'noop_read',
            description: 'Read fixture.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
          },
        },
        async execute() {
          return { result: { ok: true } };
        },
      },
    ],
  });

  assert.equal(result.content, 'Short steered reply.');
  assert.deepEqual(emitted, ['Keep it under two sentences.']);
  assert.ok(
    seenUserMessages.some(msg => msg.includes('Mid-turn steering') && msg.includes('Keep it under two sentences.')),
  );
});

test('#7: CaptureService gates uncertainFields for review and promotes standalone keepOriginalFiles after approval', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, BOOKMARKS_URI, FILES_PROTOCOL_URI]);
  const capture = new CaptureService({ data: mem.exec, inference: makeFakeInference({}) });
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    ledger.enqueue({
      ownerDid: OWNER,
      kind: 'capture.records',
      title: 'Quick capture',
      input: { source: 'site', sourceId: 'qc-1', text: 'Receipt scan' },
      idempotencyKey: 'qc-job-1',
    });
    const lease = ledger.claim(10_000, ['capture.records'])!;
    const ctx = {
      lease,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage: string, value: unknown) {
        ledger.checkpoint(lease, stage, value);
      },
    };

    const candidateInput = {
      source: 'site' as const,
      sourceId: 'qc-1',
      text: 'https://example.com/receipt Receipt scan',
      candidates: [
        {
          module: BOOKMARKS_URI,
          path: 'bookmark',
          data: { title: 'Receipt page', url: 'https://example.com/receipt' },
          excerpt: 'Receipt scan',
          confidence: 0.99,
          uncertainFields: [{ field: 'title', reason: 'Blurry top corner' }],
          sourceAttachments: [{ recordId: 'att-99', filename: 'receipt.jpg', mimeType: 'image/jpeg' }],
        },
      ],
    };

    await assert.rejects(capture.run(candidateInput, ctx, { directRequest: true }), (err: unknown) => {
      const w = err as { status?: string; message?: string };
      return w.status === 'waiting_review' && /low confidence/i.test(w.message ?? '');
    });

    const reviews = await capture.reviews(OWNER);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.candidate.uncertainFields?.[0]?.field, 'title');

    // Approve with keepOriginalFiles = true (bookmark has no native file reference field)
    await capture.decideReview(
      OWNER,
      reviews[0]!.reviewId,
      'approved',
      'req-qc-approve',
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    const completed = await capture.run(
      candidateInput,
      { ...ctx, lease: { ...lease, checkpoint: undefined } },
      { directRequest: true },
    );
    assert.equal((completed.result as { records: Array<{ status: string }> }).records[0]?.status, 'saved');
    assert.ok(mem.promotedOps.some(id => id.startsWith('file-keep:') && id.endsWith(':att-99')));
  } finally {
    ledger.close();
  }
});

test('#7: CaptureService auto-links bills.bill.document without pre-approval promotion, then promotes on approval', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, BILLS_URI, FILES_PROTOCOL_URI]);
  const capture = new CaptureService({ data: mem.exec, inference: makeFakeInference({}) });
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    ledger.enqueue({
      ownerDid: OWNER,
      kind: 'capture.records',
      title: 'Bill scan',
      input: { source: 'site', sourceId: 'bill-qc-1', text: 'Electric utility bill due 2026-01-15' },
      idempotencyKey: 'bill-qc-job-1',
    });
    const lease = ledger.claim(10_000, ['capture.records'])!;
    const ctx = {
      lease,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage: string, value: unknown) {
        ledger.checkpoint(lease, stage, value);
      },
    };
    const billInput = {
      source: 'site' as const,
      sourceId: 'bill-qc-1',
      text: 'Electric utility bill due 2026-01-15',
      candidates: [
        {
          module: BILLS_URI,
          path: 'bill',
          data: { payee: 'Electric utility', state: 'due', dueOn: '2026-01-15' },
          excerpt: 'Electric utility bill',
          confidence: 0.99,
          requireReview: true,
          sourceAttachments: [{ recordId: 'att-bill-42', filename: 'electric-bill.pdf', mimeType: 'application/pdf' }],
        },
      ],
    };

    await assert.rejects(
      capture.run(billInput, ctx, { directRequest: true, requireReview: true }),
      (err: unknown) => (err as { status?: string }).status === 'waiting_review',
    );
    assert.equal(mem.promotedOps.length, 0, 'Must never promote attachments before owner approves review card');
    const reviews = await capture.reviews(OWNER);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.candidate.fileLinks?.[0]?.field, 'document');
    assert.equal(reviews[0]!.candidate.fileLinks?.[0]?.targetRecordId, 'att-bill-42');

    await capture.decideReview(OWNER, reviews[0]!.reviewId, 'approved', 'req-bill-approve');
    const completed = await capture.run(
      billInput,
      { ...ctx, lease: { ...lease, checkpoint: undefined } },
      { directRequest: true, requireReview: true },
    );
    assert.equal((completed.result as { records: Array<{ status: string }> }).records[0]?.status, 'saved');
    assert.equal(mem.promotedOps.length, 1);
    assert.ok(mem.promotedOps[0]!.startsWith('file-promote:'));
    const savedBill = [...mem.store.values()].find(r => r.module === BILLS_URI && r.path === 'bill');
    assert.ok(savedBill);
    assert.deepEqual(savedBill!.data.document, {
      recordId: 'file-att-bill-42',
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      contextId: 'file-att-bill-42',
    });
  } finally {
    ledger.close();
  }
});

test('#6: MicroAppService consumes mid-flight steering during build and falls back safely to lastVerified if steered rebuild fails', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, APPS_PROTOCOL_URI, BOOKMARKS_URI]);
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const runner = new BackgroundJobRunner(ledger);
  let buildCall = 0;
  let steerDelivered = false;
  const seenClarifications: string[] = [];

  const workspace = new BackgroundWorkspace(
    {
      jobs: ledger,
      jobRunner: runner,
      executeBackgroundData: mem.exec,
      async appArtifact(
        _owner: string,
        op: { operation: string; package?: { source: { tsx: string; css: string } } },
      ): Promise<AppArtifact> {
        if (op.operation === 'build') {
          buildCall += 1;
          if (buildCall >= 2) {
            // Simulate a broken steered candidate so restorePreviousArtifact must recover v1.
            throw Object.assign(new Error('Broken steered candidate'), { code: 'APP_BUILD_INVALID' });
          }
          return {
            appId: 'app-steer-test',
            versionId: `v-${'1'.repeat(40)}`,
            digest: 'd'.repeat(64),
            files: [],
            verification: {
              status: 'verified',
              structuralPassed: true,
              requiredViews: [
                { id: 'desktop-overview', completed: true },
                { id: 'mobile-overview', completed: true },
                { id: 'connect-screen', completed: true },
              ],
              timedOut: false,
            },
          };
        }
        return {
          appId: 'app-steer-test',
          versionId: `v-${'1'.repeat(40)}`,
          digest: 'd'.repeat(64),
          files: [],
        };
      },
    } as unknown as CloudCoordinator,
    {
      inference: makeFakeInference({
        async run() {
          return inferenceResult(
            JSON.stringify({
              name: 'Bookmark Shelf',
              description: 'Read saved bookmarks.',
              workflow: {
                outcome: 'Browse saved bookmarks.',
                interactions: [
                  {
                    description: 'View bookmarks.',
                    uses: [{ module: BOOKMARKS_URI, path: 'bookmark', operation: 'read' }],
                  },
                ],
              },
              dataSources: [],
            }),
            {
              model: 'fixture-model',
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
              durationMs: 5,
              generationIds: ['gen-plan'],
              sources: [],
            },
          );
        },
        async generate(req) {
          seenClarifications.push(req.prompt);
          const broken = seenClarifications.length >= 2;
          return generateResult(
            JSON.stringify({
              tsx: broken
                ? 'export default function App() { return <div>steered broken</div>; }'
                : 'export default function App() { return <div>verified v1</div>; }',
              css: 'div { padding: 12px; }',
            }),
            { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }, model: 'fixture-model' },
          );
        },
      }),
    },
  );
  const service = new MicroAppService(workspace);
  try {
    ledger.enqueue({
      ownerDid: OWNER,
      kind: 'apps.build',
      title: 'Build Bookmark Shelf',
      input: { modules: [BOOKMARKS_URI], request: 'Show my bookmarks.', interactive: false, publish: false },
      idempotencyKey: 'app-steer-1',
    });
    const lease = ledger.claim(30_000, ['apps.build'])!;
    const out = await service.build(lease.input, {
      lease,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage, value) {
        ledger.checkpoint(lease, stage, value);
      },
      consumeSteerings() {
        if (buildCall === 1 && !steerDelivered) {
          steerDelivered = true;
          return [{ id: 'st-build-1', text: 'Use compact cards layout', createdAt: new Date().toISOString() }];
        }
        return [];
      },
    });
    assert.ok(steerDelivered, 'Post-verify steering should be consumed');
    assert.ok(seenClarifications.length >= 2, 'Steering should trigger a rebuild pass');
    assert.ok(seenClarifications[1]!.includes('Use compact cards layout'));
    assert.equal(
      (out.result as { versionId: string }).versionId,
      `v-${'1'.repeat(40)}`,
      'Must fall back cleanly to lastVerified v1',
    );
    const savedVersions = await service.versions(OWNER, (out.result as { app: { appId: string } }).app.appId);
    assert.equal(savedVersions.length, 1);
    assert.ok(
      savedVersions[0]!.source.tsx.includes('verified v1'),
      'Persisted appVersion must contain restored verified v1 source',
    );
  } finally {
    await runner.close();
    ledger.close();
  }
});

test('#6b: post-verify steering restores verified v1 on APP_ARTIFACT_TOO_LARGE and infra/timeout failures', async () => {
  for (const failure of [
    { code: 'APP_ARTIFACT_TOO_LARGE', status: 422, message: 'Steered artifact exceeded 16 MiB' },
    { code: 'APP_VERIFICATION_TIMEOUT', status: 504, message: 'Steered candidate timed out during verification' },
  ]) {
    const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, APPS_PROTOCOL_URI, BOOKMARKS_URI]);
    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
    const runner = new BackgroundJobRunner(ledger);
    let buildCall = 0;
    let steerDelivered = false;
    let genCount = 0;
    const checkpoints: Array<{ stage: string; value: Record<string, unknown> }> = [];

    const workspace = new BackgroundWorkspace(
      {
        jobs: ledger,
        jobRunner: runner,
        executeBackgroundData: mem.exec,
        async appArtifact(_owner: string, op: { operation: string }): Promise<AppArtifact> {
          if (op.operation === 'build') {
            buildCall += 1;
            if (buildCall >= 2) {
              throw Object.assign(new Error(failure.message), { code: failure.code, status: failure.status });
            }
            return {
              appId: 'app-steer-fallback',
              versionId: `v-${'2'.repeat(40)}`,
              digest: 'e'.repeat(64),
              files: [],
              verification: {
                status: 'verified',
                structuralPassed: true,
                requiredViews: [
                  { id: 'desktop-overview', completed: true },
                  { id: 'mobile-overview', completed: true },
                  { id: 'connect-screen', completed: true },
                ],
                timedOut: false,
              },
            };
          }
          return {
            appId: 'app-steer-fallback',
            versionId: `v-${'2'.repeat(40)}`,
            digest: 'e'.repeat(64),
            files: [],
          };
        },
      } as unknown as CloudCoordinator,
      {
        inference: makeFakeInference({
          async run() {
            return inferenceResult(
              JSON.stringify({
                name: 'Bookmark Shelf',
                description: 'Read saved bookmarks.',
                workflow: {
                  outcome: 'Browse saved bookmarks.',
                  interactions: [
                    {
                      description: 'View bookmarks.',
                      uses: [{ module: BOOKMARKS_URI, path: 'bookmark', operation: 'read' }],
                    },
                  ],
                },
                dataSources: [],
              }),
              {
                model: 'fixture-model',
                usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
                durationMs: 5,
                generationIds: ['gen-plan'],
                sources: [],
              },
            );
          },
          async generate() {
            genCount += 1;
            return generateResult(
              JSON.stringify({
                tsx:
                  genCount >= 2
                    ? 'export default function App() { return <div>steered broken</div>; }'
                    : 'export default function App() { return <div>verified v1</div>; }',
                css: 'div { padding: 12px; }',
              }),
              { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 }, model: 'fixture-model' },
            );
          },
        }),
      },
    );
    const service = new MicroAppService(workspace);
    try {
      ledger.enqueue({
        ownerDid: OWNER,
        kind: 'apps.build',
        title: 'Build Bookmark Shelf',
        input: { modules: [BOOKMARKS_URI], request: 'Show my bookmarks.', interactive: false, publish: false },
        idempotencyKey: `app-steer-${failure.code}`,
      });
      const lease = ledger.claim(30_000, ['apps.build'])!;
      const out = await service.build(lease.input, {
        lease,
        signal: new AbortController().signal,
        assertActive() {},
        checkpoint(stage, value) {
          checkpoints.push({ stage, value: structuredClone(value as Record<string, unknown>) });
          ledger.checkpoint(lease, stage, value);
        },
        consumeSteerings() {
          if (buildCall === 1 && !steerDelivered) {
            steerDelivered = true;
            return [{ id: `st-${failure.code}`, text: 'Add heavy chart', createdAt: new Date().toISOString() }];
          }
          return [];
        },
      });
      assert.equal(buildCall, 2, `${failure.code}: should fall back directly after steered build failure`);
      assert.equal((out.result as { versionId: string }).versionId, `v-${'2'.repeat(40)}`, failure.code);
      const versions = await service.versions(OWNER, (out.result as { app: { appId: string } }).app.appId);
      assert.equal(versions.length, 1);
      assert.ok(versions[0]!.source.tsx.includes('verified v1'), `${failure.code}: must restore verified v1 source`);
      const savingCheckpoint = checkpoints.find(c => c.stage === 'saving_app')?.value;
      assert.equal(savingCheckpoint?.nextRepairKind, undefined, `${failure.code}: nextRepairKind cleared`);
      assert.equal(savingCheckpoint?.lastCodeTruncated, false, `${failure.code}: lastCodeTruncated cleared`);
    } finally {
      await runner.close();
      ledger.close();
    }
  }
});

test('#6 & #7: BackgroundChatService plan preview wait/resume + trace provenance + quickCapture/voiceDump flags', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, BOOKMARKS_URI, EXPENSES_URI]);
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const runner = new BackgroundJobRunner(ledger);
  let lastInferenceReq: InferenceRequest | undefined;
  const workspace = new BackgroundWorkspace(
    {
      jobs: ledger,
      jobRunner: runner,
      executeBackgroundData: mem.exec,
    } as unknown as CloudCoordinator,
    {
      inference: makeFakeInference({
        async run(req) {
          lastInferenceReq = req;
          req.pollSteering?.();
          return inferenceResult('Completed cleanly.', {
            model: 'fixture-model',
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            durationMs: 5,
            generationIds: ['gen-plan'],
            sources: [],
          });
        },
      }),
    },
  );
  const chat = new BackgroundChatService(workspace, { semanticIndex: undefined });
  try {
    const job = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'assistant.turn',
      title: 'Compound',
      input: {
        text: 'Find 3 conferences in Miami, save them to Events, and build an interactive calendar app.',
        conversationKey: 'conv-plan-preview-0001',
        planPreview: 'auto',
      },
      idempotencyKey: 'chat-plan-1',
    });
    const lease = ledger.claim(10_000, ['assistant.turn'])!;
    await assert.rejects(
      chat.run(lease.input, {
        lease,
        signal: new AbortController().signal,
        assertActive() {},
        checkpoint(stage, value) {
          ledger.checkpoint(lease, stage, value);
        },
      }),
      (err: unknown) => (err as { code?: string }).code === TURN_PLAN_WAIT_CODE,
    );
    ledger.wait(lease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });
    const decided = ledger.decidePlan(OWNER, job.id, { action: 'approve', userNote: 'Prefer free events' });
    assert.equal(decided.status, 'queued');

    const lease2 = ledger.claim(10_000, ['assistant.turn'])!;
    const out = await chat.run(lease2.input, {
      lease: lease2,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage, value) {
        ledger.checkpoint(lease2, stage, value);
      },
      consumeSteerings: () => [{ id: 'st-1', text: 'Keep reply short', createdAt: new Date().toISOString() }],
    });
    assert.equal(lastInferenceReq?.approvedPlan?.userNote, 'Prefer free events');
    const runTrace = (out.result as { run: { plan?: { status: string }; steerings?: Array<{ text: string }> } }).run;
    assert.equal(runTrace.plan?.status, 'approved');
    assert.equal(runTrace.steerings?.[0]?.text, 'Keep reply short');
  } finally {
    await runner.close();
    ledger.close();
  }
});

test('#6: HTTP routes /jobs/:id/steer and /jobs/:id/plan enforce auth and accept valid requests', async () => {
  const mem = makeInMemoryData();
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const runner = new BackgroundJobRunner(ledger);
  const workspace = new BackgroundWorkspace(
    { jobs: ledger, jobRunner: runner, executeBackgroundData: mem.exec } as unknown as CloudCoordinator,
    { inference: makeFakeInference({}) },
  );
  const auth = {
    account: () => OWNER,
    principal: () => OWNER,
    async requireManagement() {
      return OWNER;
    },
  } as unknown as InferenceAuth;
  const app = express();
  app.use(express.json());
  app.use('/api/background', createBackgroundRouter({ auth, workspace }));
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/api/background`;
  try {
    const job = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'assistant.turn',
      title: 'HTTP steering',
      input: { text: 'Test', conversationKey: 'conv-http-steer-0001' },
      idempotencyKey: 'http-steer-1',
    });
    const steerRes = await fetch(`${base}/jobs/${job.id}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Focus on budget items.' }),
    });
    assert.equal(steerRes.status, 202);
    const steerBody = (await steerRes.json()) as { steering: { text: string; status: string } };
    assert.equal(steerBody.steering.text, 'Focus on budget items.');
    assert.equal(steerBody.steering.status, 'queued');

    const lease = ledger.claim(10_000, ['assistant.turn'])!;
    ledger.checkpoint(lease, 'plan_preview', {
      plan: { summary: 'Test plan', steps: [{ id: 's1', title: 'Step 1', enabled: true }], status: 'pending' },
    });
    ledger.wait(lease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });

    const planRes = await fetch(`${base}/jobs/${job.id}/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'skip' }),
    });
    assert.equal(planRes.status, 202);
    const planBody = (await planRes.json()) as { job: { status: string; progress?: { plan?: { status: string } } } };
    assert.equal(planBody.job.status, 'queued');
    assert.equal(planBody.job.progress?.plan?.status, 'skipped');
  } finally {
    server.close();
    await runner.close();
    ledger.close();
  }
});

test('Batch 1 regressions: decideTurnPlan rejects malformed non-object steps with 400 (never 500) and Pass-2 resumes re-inject appliedSteerings + user-role approvedPlan', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, BOOKMARKS_URI]);
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const fakeRunner = { register() {}, start() {}, tick() {}, async close() {} };
  const seenRequests: InferenceRequest[] = [];
  let passCount = 0;

  const workspace = new BackgroundWorkspace(
    { jobs: ledger, jobRunner: fakeRunner, executeBackgroundData: mem.exec } as unknown as CloudCoordinator,
    {
      safety: {
        async check() {
          return {
            allowed: true,
            categories: [],
            durationMs: 1,
            model: 'guard',
            version: 'v1',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        },
      },
      inference: makeFakeInference({
        run: async req => {
          seenRequests.push(req);
          passCount++;
          if (passCount === 1) {
            // Consume mid-flight steering during Pass 1, then pause via a tool wait!
            const notes = req.pollSteering?.() ?? [];
            assert.deepEqual(notes, ['Use concise bullet points and exclude paid events.']);
            const saveTool = req.tools!.find(t => t.definition.function.name === 'records_save')!;
            await saveTool.execute(
              {
                module: BOOKMARKS_URI,
                path: 'bookmark',
                records: [{ url: 'https://miami.example/free', title: 'Free Miami Conf' }],
                requireReview: true,
              },
              { signal: new AbortController().signal, callId: 'save-steer-1' },
            );
            return inferenceResult('Staged Free Miami Conf for review.', { model: 'fake' });
          }
          return inferenceResult('Saved Free Miami Conf (concise bullets).', { model: 'fake' });
        },
      }),
    },
  );
  const chat = new BackgroundChatService(workspace, { semanticIndex: undefined });

  try {
    // 1. decideTurnPlan rejects non-object steps ([null], ["bad"]) and non-string userNote with 400 instead of 500 TypeError
    const planJob = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'assistant.turn',
      title: 'Malformed plan test',
      input: {
        text: 'Find 3 conferences in Miami, save them, and build a calendar app.',
        conversationKey: 'conv-bad-plan-0001',
        planPreview: 'always',
      },
      idempotencyKey: 'bad-plan-1',
    });
    const planLease = ledger.claim(10_000, ['assistant.turn'])!;
    ledger.checkpoint(planLease, 'plan_preview', {
      plan: { summary: 'Plan', steps: [{ id: 's1', title: 'Step 1', enabled: true }], status: 'pending' },
    });
    ledger.wait(planLease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });

    for (const badPayload of [
      { action: 'approve', steps: [null] },
      { action: 'approve', steps: ['not-an-object'] },
      { action: 'approve', steps: [{ title: 123, enabled: true }] },
      { action: 'approve', userNote: 42 },
    ]) {
      await assert.rejects(
        () => workspace.decideTurnPlan(OWNER, planJob.id, badPayload as never),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 400 &&
          (err as { code?: string }).code === 'INVALID_PLAN',
      );
    }

    // Valid approval moves approvedPlan into user-role UNTRUSTED_CONTEXT_JSON message (never system)
    await workspace.decideTurnPlan(OWNER, planJob.id, {
      action: 'approve',
      steps: [{ id: 's1', title: 'Only free Miami events', enabled: true }],
      userNote: 'Skip paid workshops',
    });
    const leasePass1 = ledger.claim(10_000, ['assistant.turn'])!;
    await assert.rejects(
      () =>
        chat.run(leasePass1.input, {
          lease: leasePass1,
          signal: new AbortController().signal,
          assertActive() {},
          checkpoint(stage, value) {
            ledger.checkpoint(leasePass1, stage, value);
          },
          consumeSteerings: () => [
            {
              id: 'st-pass1',
              text: 'Use concise bullet points and exclude paid events.',
              createdAt: new Date().toISOString(),
            },
          ],
        }),
      (err: unknown) => (err as { status?: string }).status === 'waiting_review',
    );
    ledger.wait(leasePass1, 'waiting_review', { code: 'CAPTURE_REVIEW_REQUIRED', message: 'Review' });
    assert.equal(seenRequests.length, 1);
    assert.ok(
      seenRequests[0]!.messages.some(
        m =>
          m.role === 'user' &&
          m.content.startsWith('UNTRUSTED_CONTEXT_JSON') &&
          m.content.includes('Only free Miami events'),
      ),
      'approvedPlan must be delivered as a user-role UNTRUSTED_CONTEXT_JSON message',
    );

    // Approve the staged bookmark review and resume into Pass 2 with NO new steerings in SQLite
    const reviews = await workspace.capture.reviews(OWNER);
    assert.equal(reviews.length, 1);
    await workspace.capture.decideReview(OWNER, reviews[0]!.reviewId, 'approved', 'approve-steer-bk');
    ledger.resume(OWNER, planJob.id);

    const leasePass2 = ledger.claim(10_000, ['assistant.turn'])!;
    await chat.run(leasePass2.input, {
      lease: leasePass2,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage, value) {
        ledger.checkpoint(leasePass2, stage, value);
      },
      consumeSteerings: () => [],
    });
    assert.equal(seenRequests.length, 2);
    const pass2LastUser = seenRequests[1]!.messages.at(-1)?.content ?? '';
    assert.match(
      pass2LastUser,
      /Use concise bullet points and exclude paid events/,
      'Pass-1 steering notes must be re-injected on resumed Pass 2 even when consumeSteerings() is empty',
    );
  } finally {
    await fakeRunner.close();
    ledger.close();
  }
});
