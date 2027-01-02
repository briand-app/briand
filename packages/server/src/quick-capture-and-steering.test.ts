import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { findFileReferenceFields, FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { APP_BUILD_CONFIRM_WAIT_CODE } from '@briand/shared/personal-apps';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { APPS_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { createBackgroundRouter } from './background-routes.js';
import { BackgroundWorkspace, type WorkspaceCoordinator } from './background-workspace.js';
import { CaptureService } from './capture/index.js';
import { BackgroundChatService } from './chat/index.js';
import type { OwnerAuth } from './http-error.js';
import {
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  type InferenceProvider,
  type InferenceRequest,
  type InferenceResult,
} from './inference.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { MicroAppService } from './microapps/index.js';
import {
  allowAllSafety,
  createStubInference,
  execTool,
  generateResult,
  inferenceResult,
} from './test-support/background-workspace-harness.js';
import { isCompoundMultiStepRequest, TURN_PLAN_WAIT_CODE } from './turn-plan.js';

const SECRET = Buffer.from('briand-quick-capture-steering-test-secret-32b!');
const OWNER = 'did:dht:quick-capture-owner';
const BOOKMARKS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bookmarks')!;
const BOOKMARKS_URI = BOOKMARKS_BUNDLE.definition.module;
const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const BUDGETS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'budgets')!;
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

function makeRunCtx(
  ledger: BackgroundJobLedger,
  lease: NonNullable<ReturnType<BackgroundJobLedger['claim']>>,
  extra: Record<string, unknown> = {},
) {
  return {
    lease,
    signal: new AbortController().signal,
    assertActive() {},
    checkpoint(stage: string, value: unknown) {
      ledger.checkpoint(lease, stage, value);
    },
    ...extra,
  };
}

function stagePendingPlan(
  ledger: BackgroundJobLedger,
  kind: 'assistant.turn',
  title: string,
  input: Record<string, unknown>,
  idempotencyKey: string,
  steps = [{ id: 's1', title: 'Step 1', enabled: true }],
  summary = 'Test plan',
) {
  const job = ledger.enqueue({ ownerDid: OWNER, kind, title, input, idempotencyKey });
  const lease = ledger.claim(10_000, [kind])!;
  ledger.checkpoint(lease, 'plan_preview', { plan: { summary, steps, status: 'pending' } });
  ledger.wait(lease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });
  return job;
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
    const job = stagePendingPlan(
      ledger,
      'assistant.turn',
      'Compound',
      { text: 'Find events and build an app' },
      'plan-1',
      [
        { id: 's1', title: 'Find events', enabled: true },
        { id: 's2', title: 'Build app', enabled: true },
      ],
      'Two steps.',
    );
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
  for (const [text, opts, expected] of [
    ['What is the weather in Miami?', undefined, false],
    ['Save AAPL to my watchlist.', undefined, false],
    ['Find Art Basel events and save them to my calendar and add venues to Places.', undefined, true],
    ['Find top 5 coffee shops and build an interactive map app.', undefined, true],
    ['Find top 5 Miami restaurants and help me create a dining guide app.', undefined, true],
    [
      "Help me create a dining guide app where I can keep track of restaurants I'd like to visit and rank them.",
      undefined,
      false,
    ],
    ["Find conferences and save them, don't build an app.", undefined, false],
    ['Make me a plan to organize my summer trip and tasks.', undefined, true],
    ['Find coffee shops and build an app', { quickCapture: true }, false],
    ['Find coffee shops and build an app', { voiceMode: true }, false],
    ['Find coffee shops and build an app', { voiceDump: true }, false],
  ] as const) {
    assert.equal(isCompoundMultiStepRequest(text, opts), expected, text);
  }
});

test('#6: TinfoilEhbpProvider injects mid-flight steering between rounds and emits steering events', async () => {
  let round = 0;
  let queued = ['Keep it under two sentences.'];
  const seenUserMessages: string[] = [];
  const emitted: string[] = [];

  const server = await LocalEhbpMockServer.start({
    expectedProxyToken: 'worker-steer-test-token',
    behavior: {
      handle: async req => {
        round += 1;
        const messages = (req.json?.messages ?? []) as Array<{ role: string; content: string }>;
        seenUserMessages.push(...messages.filter(m => m.role === 'user').map(m => String(m.content)));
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
        return {
          status: 200,
          contentType: 'text/event-stream',
          body: sse.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        };
      },
    },
  });

  try {
    const transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-steer-test-token',
        mode: 'router-ehbp',
        allowLoopbackProxyForTests: true,
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const client = new TinfoilEhbpProvider(transport);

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
  } finally {
    await server.stop();
  }
});

test('#7: CaptureService gates uncertainFields/keepOriginalFiles and auto-links bills.bill.document without pre-approval promotion', async () => {
  const setupCapture = (modules: string[], title: string, input: Record<string, unknown>, key: string) => {
    const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, FILES_PROTOCOL_URI, ...modules]);
    const capture = new CaptureService({ data: mem.exec });
    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
    ledger.enqueue({ ownerDid: OWNER, kind: 'capture.records', title, input, idempotencyKey: key });
    const lease = ledger.claim(10_000, ['capture.records'])!;
    return { mem, capture, ledger, lease, ctx: makeRunCtx(ledger, lease) };
  };

  // 1) uncertainFields gates review and promotes standalone keepOriginalFiles after approval
  const bookmarkInput = {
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
  const s1 = setupCapture([BOOKMARKS_URI], 'Quick capture', bookmarkInput, 'qc-job-1');
  try {
    await assert.rejects(s1.capture.run(bookmarkInput, s1.ctx, { directRequest: true }), (err: unknown) => {
      const w = err as { status?: string; message?: string };
      return w.status === 'waiting_review' && /low confidence/i.test(w.message ?? '');
    });
    const reviews = await s1.capture.reviews(OWNER);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.candidate.uncertainFields?.[0]?.field, 'title');

    await s1.capture.decideReview(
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
    const completed = await s1.capture.run(
      bookmarkInput,
      { ...s1.ctx, lease: { ...s1.lease, checkpoint: undefined } },
      { directRequest: true },
    );
    assert.equal((completed.result as { records: Array<{ status: string }> }).records[0]?.status, 'saved');
    assert.ok(s1.mem.promotedOps.some(id => id.startsWith('file-keep:') && id.endsWith(':att-99')));
  } finally {
    s1.ledger.close();
  }

  // 2) bills.bill.document auto-links without pre-approval promotion, then promotes on approval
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
  const s2 = setupCapture([BILLS_URI], 'Bill scan', billInput, 'bill-qc-job-1');
  try {
    await assert.rejects(
      s2.capture.run(billInput, s2.ctx, { directRequest: true, requireReview: true }),
      (err: unknown) => (err as { status?: string }).status === 'waiting_review',
    );
    assert.equal(s2.mem.promotedOps.length, 0, 'Must never promote attachments before owner approves review card');
    const reviews = await s2.capture.reviews(OWNER);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.candidate.fileLinks?.[0]?.field, 'document');
    assert.equal(reviews[0]!.candidate.fileLinks?.[0]?.targetRecordId, 'att-bill-42');

    await s2.capture.decideReview(OWNER, reviews[0]!.reviewId, 'approved', 'req-bill-approve');
    const completed = await s2.capture.run(
      billInput,
      { ...s2.ctx, lease: { ...s2.lease, checkpoint: undefined } },
      { directRequest: true, requireReview: true },
    );
    assert.equal((completed.result as { records: Array<{ status: string }> }).records[0]?.status, 'saved');
    assert.equal(s2.mem.promotedOps.length, 1);
    assert.ok(s2.mem.promotedOps[0]!.startsWith('file-promote:'));
    const savedBill = [...s2.mem.store.values()].find(r => r.module === BILLS_URI && r.path === 'bill');
    assert.ok(savedBill);
    assert.deepEqual(savedBill!.data.document, {
      recordId: 'file-att-bill-42',
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      contextId: 'file-att-bill-42',
    });
  } finally {
    s2.ledger.close();
  }
});

test('#6 & #6b: MicroAppService consumes post-verify steering and restores verified v1 on build/size/timeout failures', async () => {
  const cases = [
    {
      code: 'APP_BUILD_INVALID',
      status: undefined,
      message: 'Broken steered candidate',
      note: 'Use compact cards layout',
      versionId: `v-${'1'.repeat(40)}`,
      expectSingleRebuild: false,
    },
    {
      code: 'APP_ARTIFACT_TOO_LARGE',
      status: 422,
      message: 'Steered artifact exceeded 16 MiB',
      note: 'Add heavy chart',
      versionId: `v-${'2'.repeat(40)}`,
      expectSingleRebuild: true,
    },
    {
      code: 'APP_VERIFICATION_TIMEOUT',
      status: 504,
      message: 'Steered candidate timed out during verification',
      note: 'Add heavy chart',
      versionId: `v-${'2'.repeat(40)}`,
      expectSingleRebuild: true,
    },
  ] as const;

  const planJson = JSON.stringify({
    name: 'Bookmark Shelf',
    description: 'Read saved bookmarks.',
    workflow: {
      outcome: 'Browse saved bookmarks.',
      interactions: [
        { description: 'View bookmarks.', uses: [{ module: BOOKMARKS_URI, path: 'bookmark', operation: 'read' }] },
      ],
    },
    dataSources: [],
  });

  for (const c of cases) {
    const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, APPS_PROTOCOL_URI, BOOKMARKS_URI]);
    const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
    const runner = new BackgroundJobRunner(ledger);
    let buildCall = 0;
    let steerDelivered = false;
    const seenClarifications: string[] = [];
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
              throw Object.assign(new Error(c.message), {
                code: c.code,
                ...(c.status !== undefined ? { status: c.status } : {}),
              });
            }
            return {
              appId: 'app-steer-test',
              versionId: c.versionId,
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
          return { appId: 'app-steer-test', versionId: c.versionId, digest: 'd'.repeat(64), files: [] };
        },
      } as unknown as WorkspaceCoordinator,
      {
        inference: makeFakeInference({
          run: async () =>
            inferenceResult(planJson, {
              model: 'fixture-model',
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
              durationMs: 5,
              generationIds: ['gen-plan'],
              sources: [],
            }),
          generate: async req => {
            seenClarifications.push(req.prompt);
            return generateResult(
              JSON.stringify({
                tsx:
                  seenClarifications.length >= 2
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
        idempotencyKey: `app-steer-${c.code}`,
      });
      const lease = ledger.claim(30_000, ['apps.build'])!;
      const out = await service.build(
        lease.input,
        makeRunCtx(ledger, lease, {
          checkpoint(stage: string, value: unknown) {
            checkpoints.push({ stage, value: structuredClone(value as Record<string, unknown>) });
            ledger.checkpoint(lease, stage, value);
          },
          consumeSteerings() {
            if (buildCall === 1 && !steerDelivered) {
              steerDelivered = true;
              return [{ id: `st-${c.code}`, text: c.note, createdAt: new Date().toISOString() }];
            }
            return [];
          },
        }),
      );
      assert.ok(steerDelivered, `${c.code}: post-verify steering should be consumed`);
      assert.ok(seenClarifications.length >= 2 && seenClarifications[1]!.includes(c.note), c.code);
      if (c.expectSingleRebuild)
        assert.equal(buildCall, 2, `${c.code}: falls back directly after steered build failure`);
      assert.equal((out.result as { versionId: string }).versionId, c.versionId, c.code);
      const savedVersions = await service.versions(OWNER, (out.result as { app: { appId: string } }).app.appId);
      assert.equal(savedVersions.length, 1);
      assert.ok(savedVersions[0]!.source.tsx.includes('verified v1'), `${c.code}: restores verified v1 source`);
      const savingCheckpoint = checkpoints.find(cp => cp.stage === 'saving_app')?.value;
      assert.equal(savingCheckpoint?.nextRepairKind, undefined, `${c.code}: nextRepairKind cleared`);
      assert.equal(savingCheckpoint?.lastCodeTruncated, false, `${c.code}: lastCodeTruncated cleared`);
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
    { jobs: ledger, jobRunner: runner, executeBackgroundData: mem.exec } as unknown as WorkspaceCoordinator,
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
      chat.run(lease.input, makeRunCtx(ledger, lease)),
      (err: unknown) => (err as { code?: string }).code === TURN_PLAN_WAIT_CODE,
    );
    ledger.wait(lease, 'waiting_review', { code: TURN_PLAN_WAIT_CODE, message: 'Review plan' });
    const decided = ledger.decidePlan(OWNER, job.id, { action: 'approve', userNote: 'Prefer free events' });
    assert.equal(decided.status, 'queued');

    const lease2 = ledger.claim(10_000, ['assistant.turn'])!;
    const out = await chat.run(
      lease2.input,
      makeRunCtx(ledger, lease2, {
        consumeSteerings: () => [{ id: 'st-1', text: 'Keep reply short', createdAt: new Date().toISOString() }],
      }),
    );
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
    { jobs: ledger, jobRunner: runner, executeBackgroundData: mem.exec } as unknown as WorkspaceCoordinator,
    { inference: makeFakeInference({}) },
  );
  const auth: OwnerAuth = {
    account: () => OWNER,
    principal: () => OWNER,
    async requireManagement() {
      return OWNER;
    },
  };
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

    // /jobs/:id/confirm-build validates body, credentials, writeModules subset, and waiting state
    const appJob = ledger.enqueue({
      ownerDid: OWNER,
      kind: 'apps.build',
      title: 'Confirm dining guide',
      input: {
        modules: [BOOKMARKS_URI],
        writeModules: [BOOKMARKS_URI],
        request: 'Initial dining guide app',
        requireConfirmation: true,
      },
      idempotencyKey: 'http-confirm-build-1',
      initialWait: {
        status: 'waiting_review',
        stage: 'awaiting_build_confirmation',
        code: APP_BUILD_CONFIRM_WAIT_CODE,
        message: 'Review before building.',
        result: {
          confirmBuild: {
            request: 'Initial dining guide app',
            modules: [BOOKMARKS_URI],
            moduleLabels: ['Bookmarks'],
            writeModules: [BOOKMARKS_URI],
          },
        },
      },
    });
    const extraFieldRes = await fetch(`${base}/jobs/${appJob.id}/confirm-build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'Updated', extra: true }),
    });
    assert.equal(extraFieldRes.status, 400);

    const credRes = await fetch(`${base}/jobs/${appJob.id}/confirm-build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'Use sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456' }),
    });
    assert.equal(credRes.status, 400);

    const badModuleRes = await fetch(`${base}/jobs/${appJob.id}/confirm-build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ writeModules: [BILLS_URI] }),
    });
    assert.equal(badModuleRes.status, 400);

    const confirmRes = await fetch(`${base}/jobs/${appJob.id}/confirm-build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request: 'Dining guide with exact address.', writeModules: [] }),
    });
    assert.equal(confirmRes.status, 202);
    const confirmBody = (await confirmRes.json()) as { job: { status: string; stage: string } };
    assert.equal(confirmBody.job.status, 'queued');
    assert.equal(confirmBody.job.stage, 'queued');

    const conflictRes = await fetch(`${base}/jobs/${appJob.id}/confirm-build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(conflictRes.status, 409);
  } finally {
    server.close();
    await runner.close();
    ledger.close();
  }
});

test('Batch 1 regressions: decideTurnPlan rejects malformed non-object steps with 400 (never 500) and Pass-2 resumes re-inject appliedSteerings + user-role approvedPlan', async () => {
  const mem = makeInMemoryData([BRIAND_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, BOOKMARKS_URI]);
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const fakeRunner = { register() {}, start() {}, tick() {}, onJobTimedOut: () => () => {}, async close() {} };
  const seenRequests: InferenceRequest[] = [];
  let passCount = 0;

  const workspace = new BackgroundWorkspace(
    { jobs: ledger, jobRunner: fakeRunner, executeBackgroundData: mem.exec } as unknown as WorkspaceCoordinator,
    {
      safety: allowAllSafety(),
      inference: makeFakeInference({
        run: async req => {
          seenRequests.push(req);
          passCount++;
          if (passCount === 1) {
            const notes = req.pollSteering?.() ?? [];
            assert.deepEqual(notes, ['Use concise bullet points and exclude paid events.']);
            await execTool(
              req,
              'records_save',
              {
                module: BOOKMARKS_URI,
                path: 'bookmark',
                records: [{ url: 'https://miami.example/free', title: 'Free Miami Conf' }],
                requireReview: true,
              },
              'save-steer-1',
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
    const planJob = stagePendingPlan(
      ledger,
      'assistant.turn',
      'Malformed plan test',
      {
        text: 'Find 3 conferences in Miami, save them, and build a calendar app.',
        conversationKey: 'conv-bad-plan-0001',
        planPreview: 'always',
      },
      'bad-plan-1',
      [{ id: 's1', title: 'Step 1', enabled: true }],
      'Plan',
    );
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
        chat.run(
          leasePass1.input,
          makeRunCtx(ledger, leasePass1, {
            consumeSteerings: () => [
              {
                id: 'st-pass1',
                text: 'Use concise bullet points and exclude paid events.',
                createdAt: new Date().toISOString(),
              },
            ],
          }),
        ),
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
    await chat.run(leasePass2.input, makeRunCtx(ledger, leasePass2, { consumeSteerings: () => [] }));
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
