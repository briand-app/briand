import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import {
  captureDescriptors,
  findModule,
  moduleDirectory,
  moduleParentSetup,
  type DirectoryModule,
} from '@briand/shared/module-directory';
import { BriandProtocol } from '@briand/shared/protocol';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import type { InferenceProvider } from './inference.js';
import { CaptureService, selectStage1CaptureDirectory } from './capture-service.js';
import { chatModuleDirectory } from './chat/index.js';
import { MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { validateImportedSchema } from './schema-validation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';

const openWeightBundle: ProtocolBundle = {
  id: 'custom_open_weight',
  label: 'Open-weight models',
  description: 'Compare open-weight AI models.',
  source: 'imported',
  ...JSON.parse(readFileSync(new URL('../../modules/examples/open-weight-models.json', import.meta.url), 'utf8')),
};

function makeSyntheticImport(
  index: number,
  opts: { workflow?: string; title?: string; keywords?: string[] } = {},
): ProtocolBundle {
  const uri = `https://example.test/modules/synthetic-${index}/v1`;
  const schemaUri = `${uri}/schemas/entry`;
  return {
    id: `custom_synth_${index}`,
    label: opts.title ?? `Synthetic Collection ${index}`,
    description: `Synthetic collection number ${index} for scale tests.`,
    source: 'imported',
    ...(opts.workflow !== undefined ? { workflow: opts.workflow } : {}),
    definition: {
      module: uri,
      published: false,
      metadata: {
        title: opts.title ?? `Synthetic Collection ${index}`,
        description: `Synthetic collection number ${index} for scale tests.`,
      },
      types: {
        entry: { schema: schemaUri, dataFormats: ['application/json'], encryptionRequired: true },
      },
      structure: { entry: {} },
    },
    schemas: {
      [schemaUri]: {
        type: 'object',
        additionalProperties: false,
        properties: { name: { type: 'string', minLength: 1 } },
        required: ['name'],
      },
    },
    capture: { keywords: opts.keywords ?? [`synth${index}`] },
  };
}

test('BrowserProtocolService.import derives capture paths from DWN definition, persists workflow, and rejects contract drift', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  try {
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const uri = 'https://example.test/modules/scoped-notes/v1';
    const schemaA = `${uri}/schemas/note`;
    const schemaB = `${uri}/schemas/internal`;
    const baseDef = {
      module: uri,
      published: false,
      metadata: { title: 'Scoped Notes', description: 'Private notes.' },
      types: {
        note: { schema: schemaA, dataFormats: ['application/json'], encryptionRequired: true },
        internal: { schema: schemaB, dataFormats: ['application/json'], encryptionRequired: true },
      },
      structure: { note: {}, internal: {} },
    };
    const schemas = {
      [schemaA]: {
        type: 'object',
        additionalProperties: false,
        properties: { body: { type: 'string' } },
        required: ['body'],
      },
      [schemaB]: {
        type: 'object',
        additionalProperties: false,
        properties: { flag: { type: 'boolean' } },
        required: ['flag'],
      },
    };

    // Derived captureDescriptors expose all encrypted JSON paths automatically.
    const detail = await browser.import({
      definition: baseDef,
      schemas,
    });
    const stored = await browser.bundle(detail.id);
    assert.deepEqual(
      captureDescriptors(stored)
        .map(p => p.path)
        .sort(),
      ['internal', 'note'],
    );

    // Same-URI different schema is a contract conflict (409).
    await assert.rejects(
      () =>
        browser.import({
          definition: baseDef,
          schemas: {
            ...schemas,
            [schemaA]: {
              type: 'object',
              additionalProperties: false,
              properties: { body: { type: 'string' }, tag: { type: 'string' } },
              required: ['body'],
            },
          },
        }),
      /versioned URI/,
    );
    // Same-URI metadata-only update still succeeds without 409.
    const updatedMeta = await browser.import({
      definition: { ...baseDef, metadata: { title: 'Scoped Notes Revised', description: 'Updated text.' } },
      schemas,
    });
    assert.equal(updatedMeta.label, 'Scoped Notes Revised');

    // Dedicated-workflow import honors read-only / non-generic capture semantics.
    const emptyUri = 'https://example.test/modules/dedicated-only/v1';
    const emptyDetail = await browser.import({
      definition: {
        module: emptyUri,
        published: false,
        metadata: { title: 'Dedicated Only', description: 'Managed only in its own app.' },
        types: {
          item: { schema: `${emptyUri}/schemas/item`, dataFormats: ['application/json'], encryptionRequired: true },
        },
        structure: { item: {} },
      },
      schemas: {
        [`${emptyUri}/schemas/item`]: {
          type: 'object',
          additionalProperties: false,
          properties: { title: { type: 'string' } },
          required: ['title'],
        },
      },
      workflow: 'Open the dedicated app to edit items.',
    });
    assert.equal(emptyDetail.workflow, 'Open the dedicated app to edit items.');
    const emptyBundle = await browser.bundle(emptyDetail.id);
    assert.deepEqual(captureDescriptors(emptyBundle), []);
  } finally {
    await f.close();
  }
});

test('directory scale: filters eligibility before ranking at 53, 60, 61, and 120 collections, paginates chat listing, and batch-describes paths', () => {
  const baseEligible = moduleDirectory().filter(item => captureDescriptors(item.bundle).length > 0);
  const baseCount = baseEligible.length;
  assert.equal(baseCount, 53);

  // At 53, 60, 61, and 120 eligible collections (plus ineligible imports), eligibility filtering precedes ranking.
  const ineligible = Array.from({ length: 10 }, (_, idx) =>
    makeSyntheticImport(900 + idx, {
      workflow: 'Managed in dedicated astronomy app.',
      title: `Telescope Observations Ineligible ${idx}`,
      keywords: ['telescope', 'astronomy'],
    }),
  );
  const target = makeSyntheticImport(500, {
    title: 'Telescope Targets',
    keywords: ['telescope', 'astronomy', 'messier'],
  });

  const makeDir = (extraEligibleCount: number): DirectoryModule[] => {
    const extras = Array.from({ length: Math.max(0, extraEligibleCount - 1) }, (_, idx) =>
      makeSyntheticImport(idx + 1),
    );
    return moduleDirectory([...ineligible, ...extras, ...(extraEligibleCount > 0 ? [target] : [])]);
  };

  for (const totalEligible of [baseCount, 60, 61, 120]) {
    const dir = makeDir(totalEligible - baseCount);
    const chosen = selectStage1CaptureDirectory('Log my telescope astronomy observation', dir, 60);
    assert.ok(chosen.length <= 60);
    assert.equal(chosen.length, Math.min(totalEligible, 60));
    assert.ok(
      chosen.every(item => captureDescriptors(item.bundle).length > 0),
      'every stage-1 candidate is capture-eligible',
    );
    if (totalEligible > baseCount) {
      assert.ok(
        chosen.some(item => item.bundle.definition.module === target.definition.module),
        `target collection must be retained at ${totalEligible} eligible collections`,
      );
    }
    // Explicit URI mention is always retained even in a 120-module directory with no keyword overlap.
    if (totalEligible >= 61) {
      const byUri = selectStage1CaptureDirectory(`Save into ${target.definition.module}`, dir, 60);
      assert.equal(byUri[0]?.bundle.definition.module, target.definition.module);
    }
  }

  // Chat listing paginates cleanly when directory grows past 80 modules.
  const largeDir = makeDir(65);
  const page1 = chatModuleDirectory(largeDir, [], { limit: 40 }) as {
    modules: unknown[];
    total: number;
    hasMore: boolean;
    nextCursor?: string;
  };
  assert.equal(page1.modules.length, 40);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextCursor, '40');
  const page2 = chatModuleDirectory(largeDir, [], { limit: 40, cursor: page1.nextCursor }) as {
    modules: unknown[];
    hasMore: boolean;
  };
  assert.ok(page2.modules.length > 0);
  assert.ok(page1.total > 80);

  // Batch describe returns all five open-weight-models schemas in one bounded tool call.
  const dirWithPilot = moduleDirectory([openWeightBundle]);
  const batch = chatModuleDirectory(dirWithPilot, [], {
    module: openWeightBundle.definition.module,
    paths: ['release', 'artifact', 'benchmark', 'runtime', 'ranking'],
  }) as { paths: Array<{ path: string; schema?: unknown }> };
  assert.deepEqual(
    batch.paths.map(p => p.path),
    ['release', 'artifact', 'benchmark', 'runtime', 'ranking'],
  );
  assert.ok(
    batch.paths.every(p => Boolean(p.schema)),
    'all five schemas returned in one batch call',
  );
});

test('moduleParentSetup explains cross-module parents and dedicated containers clearly', () => {
  const catalog = moduleDirectory().map(item => item.bundle);
  const devices = findModule('devices')!.bundle;
  const devicesSetup = moduleParentSetup(devices, catalog);
  assert.equal(devicesSetup.hasOwnRoot, false);
  assert.match(devicesSetup.summary ?? '', /Belongings/);
  assert.equal(devicesSetup.requirements[0]?.crossModule, true);
  assert.equal(devicesSetup.requirements[0]?.canCreateParentFromChat, true);

  // Pantry now derives its own `pantry` root directly from the DWN definition (no longer a dead-end container).
  const pantry = findModule('pantry')!.bundle;
  const pantrySetup = moduleParentSetup(pantry, catalog);
  assert.equal(pantrySetup.hasOwnRoot, true);
  assert.equal(pantrySetup.requirements.find(r => r.childPath === 'pantry/item')?.canCreateParentFromChat, true);

  // Tasks now uses inline task/editor & task/viewer roles directly on root tasks without a collaboration space shadow path.
  const tasks = findModule('tasks')!.bundle;
  const tasksSetup = moduleParentSetup(tasks, catalog);
  assert.equal(tasksSetup.hasOwnRoot, true);
  assert.equal(tasksSetup.requirements.find(r => r.childPath === 'task/checklistItem')?.canCreateParentFromChat, true);

  const expenses = findModule('expenses')!.bundle;
  const expensesSetup = moduleParentSetup(expenses, catalog);
  assert.equal(expensesSetup.hasOwnRoot, true);
  assert.equal(expensesSetup.requirements.length, 0);
});

test('cross-module placement handles permissions, 0/1/2 parents, ambiguity selection, automatic abstention, and batch parent creation against real DWN', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'cross-placement-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'cross-module-placement-test-secret-0123456789',
  });
  const BELONGINGS = findModule('belongings')!.bundle;
  const DEVICES = findModule('devices')!.bundle;
  const deviceUri = DEVICES.definition.module;
  const belongingsUri = BELONGINGS.definition.module;

  let generation = 0;
  const sealSession = async (bundles: ProtocolBundle[]) => {
    generation += 1;
    const moduleRequests = [BriandProtocol.definition, ...bundles.map(b => b.definition)].map(module => ({
      module,
      permissions: ['read', 'write'],
    }));
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  try {
    await sealSession([]);
    const capture = new CaptureService({
      data: (_owner, op, context) => runtime.executeBackgroundData(op, context?.lease.expiresAt ?? Date.now() + 30_000),
    });

    const runCapture = async (
      sourceId: string,
      text: string,
      candidates: Array<{
        module: string;
        path: string;
        data: Record<string, unknown>;
        excerpt?: string;
        confidence?: number;
      }>,
      directRequest: boolean,
    ) => {
      const input = { source: 'site' as const, sourceId, text, candidates };
      const job = ledger.enqueue({
        ownerDid: owner,
        title: text,
        kind: 'capture.records',
        input,
        idempotencyKey: sourceId,
      });
      const lease = ledger.claim(60_000, ['capture.records']);
      assert.ok(lease);
      try {
        const outcome = await capture.run(
          input,
          {
            lease,
            signal: AbortSignal.timeout(60_000),
            assertActive: () => ledger.assertLease(lease),
            checkpoint: (stage, value) => ledger.checkpoint(lease, stage, value),
          },
          { directRequest },
        );
        ledger.complete(lease, outcome.result);
        return { job: ledger.get(owner, job.id), outcome };
      } catch (error) {
        const err = error as { status?: string; code?: string; message?: string; result?: unknown };
        if (err.status === 'waiting_permission' || err.status === 'waiting_review') {
          ledger.wait(lease, err.status, { code: err.code ?? 'WAIT', message: err.message ?? 'Waiting' }, err.result);
          return { job: ledger.get(owner, job.id), wait: err };
        }
        ledger.fail(lease, { code: err.code ?? 'ERR', message: err.message ?? String(error) }, { retryable: false });
        return { job: ledger.get(owner, job.id), error: err };
      }
    };

    const resumeCapture = async (jobId: string, directRequest: boolean) => {
      ledger.resume(owner, jobId);
      const lease = ledger.claim(60_000, ['capture.records']);
      assert.ok(lease);
      try {
        const outcome = await capture.run(
          lease.input,
          {
            lease,
            signal: AbortSignal.timeout(60_000),
            assertActive: () => ledger.assertLease(lease),
            checkpoint: (stage, value) => ledger.checkpoint(lease, stage, value),
          },
          { directRequest },
        );
        ledger.complete(lease, outcome.result);
        return { job: ledger.get(owner, jobId), outcome };
      } catch (error) {
        const err = error as { status?: string; code?: string; message?: string; result?: unknown };
        if (err.status === 'waiting_permission' || err.status === 'waiting_review') {
          ledger.wait(lease, err.status, { code: err.code ?? 'WAIT', message: err.message ?? 'Waiting' }, err.result);
          return { job: ledger.get(owner, jobId), wait: err };
        }
        ledger.fail(lease, { code: err.code ?? 'ERR', message: err.message ?? String(error) }, { retryable: false });
        return { job: ledger.get(owner, jobId), error: err };
      }
    };

    // 1. Before permissions are granted, direct nested Devices save stages a review carrying Belongings (read) + Devices (write) in ONE wait.
    const permRes = await runCapture(
      'cross-perm-1',
      'Save my MacBook Pro device specs.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'macOS 15', operatingState: 'active' },
          excerpt: 'Save my MacBook Pro device specs.',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(permRes.job.status, 'waiting_review');
    const requiredAccess = (permRes.job.result as { requiredAccess?: Record<string, string> }).requiredAccess;
    assert.deepEqual(requiredAccess, { [belongingsUri]: 'read', [deviceUri]: 'write' });
    const stagedPermReviews = (await capture.reviews(owner)).filter(r => r.jobId === permRes.job.id);
    assert.equal(stagedPermReviews.length, 1);

    // Owner approves the proposed record and grants Belongings + Devices, then resumes with ZERO parents: must fail with PARENT_RECORD_REQUIRED (never create a dummy parent!).
    await f.approveModule(BELONGINGS);
    await f.approveModule(DEVICES);
    await sealSession([BELONGINGS, DEVICES]);
    await capture.decideReview(
      owner,
      stagedPermReviews[0].reviewId,
      'approved',
      'approve-cross-perm-1',
      stagedPermReviews[0].candidate.data,
    );
    const zeroParentRes = await resumeCapture(permRes.job.id, true);
    assert.equal(zeroParentRes.job.status, 'failed');
    assert.equal(zeroParentRes.job.error?.code, 'PARENT_RECORD_REQUIRED');
    assert.match(zeroParentRes.job.error?.message ?? '', /Belongings/);
    assert.equal((await capture.records(owner, belongingsUri, 'item')).length, 0, 'never creates a dummy parent');

    // Automatic capture with 0 parents abstains silently.
    const autoZero = await runCapture(
      'cross-auto-zero',
      'My laptop runs macOS 15.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'macOS 15', operatingState: 'active' },
          excerpt: 'My laptop runs macOS 15.',
          confidence: 0.99,
        },
      ],
      false,
    );
    assert.equal(autoZero.job.status, 'succeeded');
    assert.deepEqual((autoZero.outcome?.result as { records?: unknown[] })?.records, []);
    assert.equal((await capture.records(owner, belongingsUri, 'item')).length, 0);

    // 2. Same-batch cross-module parent + child with distinct child-specific excerpt links across modules and writes parent first!
    const batchRes = await runCapture(
      'cross-batch-1',
      'Save my ThinkPad X1 laptop running Ubuntu 24.04.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'Ubuntu 24.04', operatingState: 'active' },
          excerpt: 'ThinkPad X1 laptop running Ubuntu 24.04',
          confidence: 0.99,
        },
        {
          module: belongingsUri,
          path: 'item',
          data: { name: 'ThinkPad X1', state: 'owned', category: 'electronics' },
          excerpt: 'ThinkPad X1 laptop',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(batchRes.job.status, 'succeeded', `${batchRes.job.status}: ${batchRes.job.error?.message}`);
    const itemsAfterBatch = await capture.records(owner, belongingsUri, 'item');
    assert.equal(itemsAfterBatch.length, 1);
    const thinkpadCtx = itemsAfterBatch[0].contextId!;
    const devicesUnderThinkpad = await capture.records(
      owner,
      deviceUri,
      'item/device',
      undefined,
      undefined,
      thinkpadCtx,
    );
    assert.equal(devicesUnderThinkpad.length, 1);
    assert.equal(devicesUnderThinkpad[0].data.operatingSystem, 'Ubuntu 24.04');

    // 3. One existing parent in Belongings -> direct child attaches automatically.
    const singleParentRes = await runCapture(
      'cross-one-parent',
      'Save device info for my workstation.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'Debian 13', operatingState: 'active' },
          excerpt: 'Save device info for my workstation.',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(singleParentRes.job.status, 'succeeded');
    assert.equal((await capture.records(owner, deviceUri, 'item/device', undefined, undefined, thinkpadCtx)).length, 2);

    // 4. Add a second Belongings parent -> now 2 parents exist!
    const secondItemRes = await runCapture(
      'add-second-belonging',
      'Save my Mac Studio.',
      [
        {
          module: belongingsUri,
          path: 'item',
          data: { name: 'Mac Studio', state: 'owned', category: 'electronics' },
          excerpt: 'Save my Mac Studio.',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(secondItemRes.job.status, 'succeeded');
    const allItems = await capture.records(owner, belongingsUri, 'item');
    assert.equal(allItems.length, 2);
    const macStudioCtx = allItems.find(item => item.data.name === 'Mac Studio')!.contextId!;

    // 4a. Automatic extraction with 2 ambiguous parents abstains!
    const autoAmbig = await runCapture(
      'cross-auto-ambig',
      'My computer runs Fedora 42.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'Fedora 42', operatingState: 'active' },
          excerpt: 'My computer runs Fedora 42.',
          confidence: 0.99,
        },
      ],
      false,
    );
    assert.equal(autoAmbig.job.status, 'succeeded');
    assert.equal(
      (await capture.records(owner, deviceUri, 'item/device', undefined, undefined, macStudioCtx)).length,
      0,
    );

    // 4b. Direct request with 2 ambiguous parents asks the owner to pick the parent via parentChoices!
    const ambigDirect = await runCapture(
      'cross-direct-ambig',
      'Save my desktop device running macOS 15.4.',
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'macOS 15.4', operatingState: 'active' },
          excerpt: 'Save my desktop device running macOS 15.4.',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(ambigDirect.job.status, 'waiting_review');
    assert.equal(ambigDirect.job.error?.code, 'CAPTURE_PARENT_REQUIRED');
    const reviews = (await capture.reviews(owner)).filter(r => r.jobId === ambigDirect.job.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].parentChoices?.length, 2);

    // Reject arbitrary contextId not in parentChoices, then approve selecting Mac Studio.
    await assert.rejects(
      () =>
        capture.decideReview(
          owner,
          reviews[0].reviewId,
          'approved',
          'bad-parent',
          undefined,
          undefined,
          'forged-context',
        ),
      /parent records offered/,
    );
    await capture.decideReview(
      owner,
      reviews[0].reviewId,
      'approved',
      'pick-mac-studio',
      undefined,
      undefined,
      macStudioCtx,
    );
    const resumedDirect = await resumeCapture(ambigDirect.job.id, true);
    assert.equal(
      resumedDirect.job.status,
      'succeeded',
      `${resumedDirect.job.status}: ${resumedDirect.job.error?.message}`,
    );
    const macDevices = await capture.records(owner, deviceUri, 'item/device', undefined, undefined, macStudioCtx);
    assert.equal(macDevices.length, 1);
    assert.equal(macDevices[0].data.operatingSystem, 'macOS 15.4');

    // 5. Finding #3: Unrelated new parent in the same batch MUST NOT steal a child belonging to an existing item!
    const textUnrelated = 'Save my Mac Studio running macOS 16 and add a separate new keyboard to Belongings.';
    // Order A (child first, unrelated new parent second) with broad shared excerpt -> ambiguous, asks owner rather than attaching to New keyboard!
    const orderA = await runCapture(
      'unrelated-order-a',
      textUnrelated,
      [
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
          excerpt: textUnrelated,
          confidence: 0.99,
        },
        {
          module: belongingsUri,
          path: 'item',
          data: { name: 'New keyboard', state: 'owned', category: 'electronics' },
          excerpt: textUnrelated,
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(orderA.job.status, 'waiting_review', `${orderA.job.status}: ${orderA.job.error?.message}`);
    assert.equal(orderA.job.error?.code, 'CAPTURE_PARENT_REQUIRED');
    const allItemsAfterA = await capture.records(owner, belongingsUri, 'item');
    const keyboardCtx = allItemsAfterA.find(item => item.data.name === 'New keyboard')!.contextId!;
    assert.equal(
      (await capture.records(owner, deviceUri, 'item/device', undefined, undefined, keyboardCtx)).length,
      0,
      'New keyboard never receives macOS 16',
    );
    const reviewA = (await capture.reviews(owner)).find(r => r.jobId === orderA.job.id)!;
    assert.ok(reviewA.parentChoices!.some(c => c.contextId === macStudioCtx));
    await capture.decideReview(
      owner,
      reviewA.reviewId,
      'approved',
      'pick-mac-order-a',
      undefined,
      undefined,
      macStudioCtx,
    );
    const doneA = await resumeCapture(orderA.job.id, true);
    assert.equal(doneA.job.status, 'succeeded');

    // Order B (unrelated new parent first, child second) with child-specific excerpt -> attaches directly to Mac Studio!
    const textOrderB = 'Save my Mac Studio running macOS 16.1 and add a separate Desk lamp to Belongings.';
    const orderB = await runCapture(
      'unrelated-order-b',
      textOrderB,
      [
        {
          module: belongingsUri,
          path: 'item',
          data: { name: 'Desk lamp', state: 'owned', category: 'furniture' },
          excerpt: 'add a separate Desk lamp to Belongings',
          confidence: 0.99,
        },
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'macOS 16.1', operatingState: 'active' },
          excerpt: 'Mac Studio running macOS 16.1',
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(orderB.job.status, 'succeeded', `${orderB.job.status}: ${orderB.job.error?.message}`);
    const deskLampCtx = (await capture.records(owner, belongingsUri, 'item')).find(
      item => item.data.name === 'Desk lamp',
    )!.contextId!;
    assert.equal(
      (await capture.records(owner, deviceUri, 'item/device', undefined, undefined, deskLampCtx)).length,
      0,
      'Desk lamp never receives macOS 16.1',
    );
    assert.ok(
      (await capture.records(owner, deviceUri, 'item/device', undefined, undefined, macStudioCtx)).some(
        d => d.data.operatingSystem === 'macOS 16.1',
      ),
    );

    // Rejected new parent in review: dismissed new Belonging never gets saved and never appears as a parent choice!
    await capture.setPolicy(owner, belongingsUri, 'review', 'require-review-belongings');
    const textRejectParent = 'Save my workstation running Linux 6.14 and add a separate Studio monitor to Belongings.';
    const rejectParentJob = await runCapture(
      'unrelated-reject-parent',
      textRejectParent,
      [
        {
          module: belongingsUri,
          path: 'item',
          data: { name: 'Studio monitor', state: 'owned', category: 'electronics' },
          excerpt: textRejectParent,
          confidence: 0.99,
        },
        {
          module: deviceUri,
          path: 'item/device',
          data: { kind: 'computer', operatingSystem: 'Linux 6.14', operatingState: 'active' },
          excerpt: textRejectParent,
          confidence: 0.99,
        },
      ],
      true,
    );
    assert.equal(rejectParentJob.job.status, 'waiting_review');
    const monitorReview = (await capture.reviews(owner)).find(
      r => r.jobId === rejectParentJob.job.id && r.candidate.module === belongingsUri,
    )!;
    await capture.decideReview(owner, monitorReview.reviewId, 'dismissed', 'dismiss-monitor');
    const afterDismissMonitor = await resumeCapture(rejectParentJob.job.id, true);
    assert.equal(afterDismissMonitor.job.status, 'waiting_review');
    assert.equal(afterDismissMonitor.job.error?.code, 'CAPTURE_PARENT_REQUIRED');
    const deviceChoiceAfterDismiss = (await capture.reviews(owner)).find(
      r => r.jobId === rejectParentJob.job.id && r.candidate.module === deviceUri,
    )!;
    assert.ok(
      !deviceChoiceAfterDismiss.parentChoices?.some(c => c.label.includes('Studio monitor')),
      'dismissed parent never offered as choice',
    );
    await capture.decideReview(
      owner,
      deviceChoiceAfterDismiss.reviewId,
      'approved',
      'pick-thinkpad-linux',
      undefined,
      undefined,
      thinkpadCtx,
    );
    const doneRejectParent = await resumeCapture(rejectParentJob.job.id, true);
    assert.equal(doneRejectParent.job.status, 'succeeded');
    assert.ok(!(await capture.records(owner, belongingsUri, 'item')).some(i => i.data.name === 'Studio monitor'));
    assert.ok(
      (await capture.records(owner, deviceUri, 'item/device', undefined, undefined, thinkpadCtx)).some(
        d => d.data.operatingSystem === 'Linux 6.14',
      ),
    );
    await capture.setPolicy(owner, belongingsUri, 'requested', 'restore-belongings-policy');

    // 6. Finding #5c: 3-level ancestor chain (devices/item/device/configuration) resolves from root without PARENT_REQUIRED!
    const configDirect = await runCapture(
      'three-level-config',
      'Save my Mac Studio SSH hardening config.',
      [
        {
          module: deviceUri,
          path: 'item/device/configuration',
          data: { name: 'SSH Hardening', recordedAt: '2026-01-15T12:00:00Z', description: 'Key-only auth' },
          excerpt: 'Save my Mac Studio SSH hardening config.',
          confidence: 0.99,
        },
      ],
      true,
    );
    // Mac Studio has multiple device records now, so it asks to pick which device with breadcrumb labels!
    assert.equal(
      configDirect.job.status,
      'waiting_review',
      `${configDirect.job.status}: ${configDirect.job.error?.message}`,
    );
    assert.equal(configDirect.job.error?.code, 'CAPTURE_PARENT_REQUIRED');
    const configReview = (await capture.reviews(owner)).find(r => r.jobId === configDirect.job.id)!;
    assert.ok(configReview.parentChoices!.length >= 2);
    assert.ok(
      configReview.parentChoices!.every(choice => choice.contextId.includes('/')),
      '3-level parent choices carry full <itemId>/<deviceId> contextId',
    );
    assert.ok(
      configReview.parentChoices!.some(choice => choice.label.includes('Mac Studio')),
      'breadcrumb includes root belonging label',
    );
    const chosenDeviceCtx = configReview.parentChoices![0].contextId;
    await capture.decideReview(
      owner,
      configReview.reviewId,
      'approved',
      'pick-device-for-config',
      undefined,
      undefined,
      chosenDeviceCtx,
    );
    const doneConfig = await resumeCapture(configDirect.job.id, true);
    assert.equal(doneConfig.job.status, 'succeeded', `${doneConfig.job.status}: ${doneConfig.job.error?.message}`);
    const savedConfigs = await capture.records(
      owner,
      deviceUri,
      'item/device/configuration',
      undefined,
      undefined,
      chosenDeviceCtx,
    );
    assert.equal(savedConfigs.length, 1);
    assert.equal(savedConfigs[0].data.name, 'SSH Hardening');
  } finally {
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Wave 1 regressions (#4 & #5): known-parent review approval/replay, public records_save parent placement, and passive capture abstention', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'wave1-regression-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'wave1-regression-test-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  const ACCOUNTS = findModule('financial-accounts')!.bundle;
  const HOLDINGS = findModule('investment-holdings')!.bundle;
  const DEVICES = findModule('devices')!.bundle;
  const accountsUri = ACCOUNTS.definition.module;
  const holdingsUri = HOLDINGS.definition.module;
  const devicesUri = DEVICES.definition.module;

  let generation = 0;
  const sealSession = async (bundles: ProtocolBundle[]) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write'] },
      ...bundles.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  let zeroParentToolResult: Record<string, unknown> | undefined;
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      const saveTool = input.tools?.find(t => t.definition.function.name === 'records_save');
      const last = input.messages.at(-1)?.content ?? '';
      if (input.research === false) {
        return {
          content: 'Saved your holding.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'scripted',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      if (last.includes('ZERO_ACCOUNTS_HOLDING') && saveTool) {
        const res = await saveTool.execute(
          {
            module: holdingsUri,
            path: 'account/position',
            records: [
              { instrument: { symbol: 'NVDA', assetClass: 'stock' }, quantity: '10', asOf: '2026-01-15T12:00:00Z' },
            ],
          },
          { signal: new AbortController().signal, callId: 'save-zero' },
        );
        zeroParentToolResult = res.result as Record<string, unknown>;
        return {
          content: 'You need an account first.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'scripted',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      if (last.includes('AMBIGUOUS_ACCOUNTS_HOLDING') && saveTool) {
        await saveTool.execute(
          {
            module: holdingsUri,
            path: 'account/position',
            records: [
              { instrument: { symbol: 'AAPL', assetClass: 'stock' }, quantity: '5', asOf: '2026-01-15T12:00:00Z' },
            ],
          },
          { signal: new AbortController().signal, callId: 'save-ambig' },
        );
        return {
          content: 'Please choose which account.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'scripted',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      if (last.includes('KNOWN_PARENT_HOLDING:') && saveTool) {
        const ctx = last.split('KNOWN_PARENT_HOLDING:')[1].trim();
        await saveTool.execute(
          {
            module: holdingsUri,
            path: 'account/position',
            parentContextId: ctx,
            records: [
              { instrument: { symbol: 'MSFT', assetClass: 'stock' }, quantity: '12', asOf: '2026-01-15T12:00:00Z' },
            ],
          },
          { signal: new AbortController().signal, callId: 'save-known' },
        );
        return {
          content: 'Please confirm saving MSFT.',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          subagents: [],
          model: 'scripted',
          durationMs: 1,
          generationIds: [],
          finishReason: 'stop',
          toolRuns: [],
          actions: [],
        };
      }
      return {
        content: 'Done.',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        subagents: [],
        model: 'scripted',
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference });
  const waitUntil = async (fn: () => boolean, label: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    await f.approveModule(ACCOUNTS);
    await f.approveModule(HOLDINGS);
    await sealSession([ACCOUNTS, HOLDINGS]);
    workspace.start();

    // A. Finding #5b: Passive capture on Devices when NEITHER Belongings nor Devices is granted abstains cleanly (no broken review!).
    const passiveNoGrant = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'passive-devices-no-grant',
        text: 'My work laptop runs macOS 15.',
        candidates: [
          {
            module: devicesUri,
            path: 'item/device',
            data: { kind: 'computer', operatingSystem: 'macOS 15', operatingState: 'active' },
            excerpt: 'My work laptop runs macOS 15.',
            confidence: 0.99,
          },
        ],
      },
      'passive-no-grant-1',
    );
    await waitUntil(
      () =>
        ['succeeded', 'failed', 'waiting_review', 'waiting_permission'].includes(
          ledger.get(owner, passiveNoGrant.id).status,
        ),
      'passive no-grant',
    );
    assert.equal(
      ledger.get(owner, passiveNoGrant.id).status,
      'succeeded',
      'passive capture abstains instead of staging an incomplete access review',
    );
    assert.equal((await workspace.reviews(owner)).filter(r => r.jobId === passiveNoGrant.id).length, 0);

    // B. Finding #5a: Real chat records_save without parentContextId with 0 accounts returns structured parent_setup_required!
    const zeroTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'ZERO_ACCOUNTS_HOLDING I hold 10 NVDA shares, please record them in my investment holdings',
        conversationKey: 'wave1-zero-conv-0001',
      },
      'wave1-zero-1',
    );
    await waitUntil(() => ledger.get(owner, zeroTurn.id).status === 'succeeded', 'zero accounts turn');
    assert.equal(zeroParentToolResult?.status, 'parent_setup_required');
    assert.equal(zeroParentToolResult?.code, 'PARENT_RECORD_REQUIRED');

    // Seed TWO brokerage accounts!
    const acctJob = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'seed-two-accounts',
        text: 'Save Fidelity Brokerage and Vanguard IRA accounts.',
        candidates: [
          {
            module: accountsUri,
            path: 'account',
            data: { name: 'Fidelity Brokerage', kind: 'investment', currency: 'USD' },
            excerpt: 'Fidelity Brokerage',
            confidence: 0.99,
          },
          {
            module: accountsUri,
            path: 'account',
            data: { name: 'Vanguard IRA', kind: 'investment', currency: 'USD' },
            excerpt: 'Vanguard IRA',
            confidence: 0.99,
          },
        ],
      },
      'seed-two-accts',
    );
    await waitUntil(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, acctJob.id).status),
      'seed accounts',
    );
    if (ledger.get(owner, acctJob.id).status === 'waiting_review') {
      const revs = (await workspace.reviews(owner)).filter(r => r.jobId === acctJob.id);
      await workspace.decideReviews(
        owner,
        revs.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
        'approve-accts',
      );
    }
    await waitUntil(() => ledger.get(owner, acctJob.id).status === 'succeeded', 'seed accounts done');
    const accounts = await workspace.capture.records(owner, accountsUri, 'account');
    assert.equal(accounts.length, 2);
    const fidelityCtx = accounts.find(a => a.data.name === 'Fidelity Brokerage')!.contextId!;
    const vanguardCtx = accounts.find(a => a.data.name === 'Vanguard IRA')!.contextId!;

    // C. Finding #4: Known-parent sensitive review (no parentChoices!) approves cleanly on omitted parentContextId AND on unchanged replay, while rejecting substitution!
    const knownTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: `KNOWN_PARENT_HOLDING:${fidelityCtx}`,
        conversationKey: 'wave1-known-conv-0002',
      },
      'wave1-known-1',
    );
    await waitUntil(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, knownTurn.id).status),
      'known parent review',
    );
    assert.equal(ledger.get(owner, knownTurn.id).status, 'waiting_review');
    const knownReview = (await workspace.reviews(owner)).find(r => r.jobId === knownTurn.id)!;
    assert.equal(knownReview.candidate.parentContextId, fidelityCtx);
    assert.equal(knownReview.parentChoices, undefined);

    // Substituting the OTHER account must be rejected!
    await assert.rejects(
      () =>
        workspace.capture.decideReview(
          owner,
          knownReview.reviewId,
          'approved',
          'bad-sub',
          knownReview.candidate.data,
          undefined,
          vanguardCtx,
        ),
      /fixed parent record/,
    );
    // Replaying the unchanged bound parentContextId succeeds cleanly (no INVALID_REVIEW_PARENT)!
    await workspace.decideReviews(
      owner,
      [
        {
          reviewId: knownReview.reviewId,
          verdict: 'approved',
          data: knownReview.candidate.data,
          parentContextId: fidelityCtx,
        },
      ],
      'approve-known-parent-replay',
    );
    await waitUntil(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, knownTurn.id).status),
      'known parent done',
    );
    assert.equal(
      ledger.get(owner, knownTurn.id).status,
      'succeeded',
      `${ledger.get(owner, knownTurn.id).error?.message}`,
    );
    const fidelityPositions = await workspace.capture.records(
      owner,
      holdingsUri,
      'account/position',
      undefined,
      undefined,
      fidelityCtx,
    );
    assert.equal(fidelityPositions.length, 1);
    assert.equal((fidelityPositions[0].data.instrument as { symbol: string }).symbol, 'MSFT');

    // D. Finding #5a: Real chat records_save WITHOUT parentContextId when 2 accounts exist stages CAPTURE_PARENT_REQUIRED!
    const ambigTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'AMBIGUOUS_ACCOUNTS_HOLDING I hold 5 AAPL shares, please record them in my investment holdings',
        conversationKey: 'wave1-ambig-conv-0003',
      },
      'wave1-ambig-1',
    );
    await waitUntil(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, ambigTurn.id).status),
      'ambig accounts review',
    );
    assert.equal(ledger.get(owner, ambigTurn.id).status, 'waiting_review');
    assert.equal(ledger.get(owner, ambigTurn.id).error?.code, 'CAPTURE_PARENT_REQUIRED');
    const ambigReview = (await workspace.reviews(owner)).find(r => r.jobId === ambigTurn.id)!;
    assert.equal(ambigReview.parentChoices?.length, 2);
    await workspace.decideReviews(
      owner,
      [
        {
          reviewId: ambigReview.reviewId,
          verdict: 'approved',
          data: ambigReview.candidate.data,
          parentContextId: vanguardCtx,
        },
      ],
      'approve-ambig-vanguard',
    );
    await waitUntil(
      () => ['succeeded', 'failed', 'waiting_review'].includes(ledger.get(owner, ambigTurn.id).status),
      'ambig turn progress',
    );
    if (ledger.get(owner, ambigTurn.id).status === 'waiting_review') {
      const nextRevs = (await workspace.reviews(owner)).filter(r => r.jobId === ambigTurn.id && r.status === 'pending');
      if (nextRevs.length) {
        await workspace.decideReviews(
          owner,
          nextRevs.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
          'approve-ambig-fields',
        );
      }
    }
    await waitUntil(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, ambigTurn.id).status),
      'ambig turn finish',
    );
    assert.equal(
      ledger.get(owner, ambigTurn.id).status,
      'succeeded',
      `${ledger.get(owner, ambigTurn.id).error?.message}`,
    );
    const vanguardPositions = await workspace.capture.records(
      owner,
      holdingsUri,
      'account/position',
      undefined,
      undefined,
      vanguardCtx,
    );
    assert.equal(vanguardPositions.length, 1);
    assert.equal((vanguardPositions[0].data.instrument as { symbol: string }).symbol, 'AAPL');
    assert.equal(
      (await workspace.capture.records(owner, holdingsUri, 'account/position', undefined, undefined, fidelityCtx))
        .length,
      1,
      'Fidelity untouched',
    );
  } finally {
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Finding #14b: chat module_directory and MCP protocol_list enforce byte budgets even on the first/single oversized schema and account for response envelope', async () => {
  const uri = 'https://example.test/modules/oversized-schema/v1';
  const hugeSchemaUri = `${uri}/schemas/huge`;
  const smallSchemaUri = `${uri}/schemas/small`;
  const hugeProps: Record<string, unknown> = {};
  for (let i = 0; i < 320; i++) {
    hugeProps[`very_long_descriptive_field_name_${String(i).padStart(3, '0')}`] = {
      type: 'string',
      enum: [`option_alpha_value_${i}`, `option_beta_value_${i}`, `option_gamma_value_${i}`],
      description: `Detailed description for field ${i}: ${'x'.repeat(160)}`,
    };
  }
  const hugeBundle: ProtocolBundle = {
    id: 'custom_oversized',
    label: 'Oversized Collection',
    description: 'Collection with a single very large schema and one compact schema.',
    source: 'imported',
    definition: {
      module: uri,
      published: false,
      metadata: { title: 'Oversized Collection', description: 'Tests envelope and first-item byte limits.' },
      types: {
        huge: { schema: hugeSchemaUri, dataFormats: ['application/json'], encryptionRequired: true },
        small: { schema: smallSchemaUri, dataFormats: ['application/json'], encryptionRequired: true },
      },
      structure: { huge: {}, small: {} },
    },
    schemas: {
      [hugeSchemaUri]: {
        type: 'object',
        properties: hugeProps,
        required: ['very_long_descriptive_field_name_000', 'very_long_descriptive_field_name_001'],
        additionalProperties: false,
      },
      [smallSchemaUri]: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
    },
  };

  // 1. Chat module_directory: oversized FIRST path in paths[] AND single path request stay <= 32,000 bytes!
  const dir = moduleDirectory([hugeBundle]);
  const chatBatch = chatModuleDirectory(dir, [uri], { module: uri, paths: ['huge', 'small'] }) as Record<string, any>;
  const chatBatchBytes = Buffer.byteLength(JSON.stringify(chatBatch), 'utf8');
  assert.ok(chatBatchBytes <= 32_000, `chat batch response exceeded budget: ${chatBatchBytes} bytes`);
  assert.ok(chatBatch.omittedPaths?.includes('huge'), 'oversized first path must be listed in omittedPaths');
  assert.match(String(chatBatch.hint ?? ''), /exceeded|budget|schemaSummary/i);
  const hugeChatEntry = chatBatch.paths.find((p: any) => p.path === 'huge');
  assert.equal(hugeChatEntry?.schemaOmitted, true);
  assert.deepEqual(hugeChatEntry?.schemaSummary?.required, [
    'very_long_descriptive_field_name_000',
    'very_long_descriptive_field_name_001',
  ]);
  const smallChatEntry = chatBatch.paths.find((p: any) => p.path === 'small');
  assert.ok(smallChatEntry?.schema, 'subsequent compact path still fits after oversized first item is omitted');

  const chatSingle = chatModuleDirectory(dir, [uri], { module: uri, path: 'huge' }) as Record<string, any>;
  const chatSingleBytes = Buffer.byteLength(JSON.stringify(chatSingle), 'utf8');
  assert.ok(chatSingleBytes <= 32_000, `chat single-path response exceeded budget: ${chatSingleBytes} bytes`);
  assert.equal(chatSingle.schemaOmitted, true);
  assert.deepEqual(chatSingle.schemaSummary?.required, [
    'very_long_descriptive_field_name_000',
    'very_long_descriptive_field_name_001',
  ]);
  assert.match(String(chatSingle.hint ?? ''), /exceeds|schemaSummary/i);

  // 2. MCP protocol_list: oversized FIRST path in paths[] AND single path request stay <= 24,000 bytes!
  const mcpOwner = 'did:jwk:budget-owner';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid: mcpOwner,
    clientId: 'mcp-budget-client',
    allowedProtocols: [uri],
  });
  const mcpStore = Object.assign(new InMemoryMcpStore(), { liveModuleScopes: async () => [uri] });
  const mcp = new MemoryMcpServer({
    ownerDid: mcpOwner,
    connectorEntry: entry,
    store: mcpStore,
    background: { capture: { directory: async () => dir } } as any,
  });

  const mcpBatch = (await mcp.callTool('protocol_list', { module: uri, paths: ['huge', 'small'] })) as Record<
    string,
    any
  >;
  const mcpBatchBytes = Buffer.byteLength(JSON.stringify(mcpBatch), 'utf8');
  assert.ok(mcpBatchBytes <= 24_000, `MCP batch protocol_list exceeded 24KB budget: ${mcpBatchBytes} bytes`);
  assert.match(String(mcpBatch.next ?? ''), /exceed|size limit/i);
  const hugeMcpPath = mcpBatch.module.paths.find((p: any) => p.path === 'huge');
  assert.equal(hugeMcpPath?.fieldsOmitted, true);
  assert.equal(hugeMcpPath?.fieldCount, 320);
  assert.deepEqual(hugeMcpPath?.required, [
    'very_long_descriptive_field_name_000',
    'very_long_descriptive_field_name_001',
  ]);
  const smallMcpPath = mcpBatch.module.paths.find((p: any) => p.path === 'small');
  assert.ok(smallMcpPath?.fields?.name, 'subsequent compact path still renders fields in MCP');

  const mcpSingle = (await mcp.callTool('protocol_list', { module: uri, path: 'huge' })) as Record<string, any>;
  const mcpSingleBytes = Buffer.byteLength(JSON.stringify(mcpSingle), 'utf8');
  assert.ok(mcpSingleBytes <= 24_000, `MCP single protocol_list exceeded 24KB budget: ${mcpSingleBytes} bytes`);
  assert.equal(mcpSingle.module.paths[0]?.fieldsOmitted, true);
  assert.match(String(mcpSingle.next ?? ''), /exceed|size limit/i);

  // Recheck #14: A 61-child module with parentSetup stays strictly within chat (32KB) and MCP (24KB) byte limits!
  const multiUri = 'https://example.test/modules/sixty-one-children/v1';
  const multiTypes: Record<string, any> = {
    root: { schema: `${multiUri}/schemas/root`, dataFormats: ['application/json'], encryptionRequired: true },
  };
  const multiRootStructure: Record<string, any> = {};
  const multiSchemas: Record<string, any> = {
    [`${multiUri}/schemas/root`]: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  };
  const multiCapturePaths: string[] = [];
  for (let i = 0; i < 61; i++) {
    const childName = `child${i}`;
    multiTypes[childName] = {
      schema: `${multiUri}/schemas/${childName}`,
      dataFormats: ['application/json'],
      encryptionRequired: true,
    };
    multiRootStructure[childName] = {};
    multiSchemas[`${multiUri}/schemas/${childName}`] = {
      type: 'object',
      properties: { title: { type: 'string', description: `Child ${i} description` } },
      required: ['title'],
    };
    multiCapturePaths.push(`root/${childName}`);
  }
  const multiBundle: ProtocolBundle = {
    id: 'custom_61_children',
    label: 'Sixty-One Children Collection',
    description: 'Parent root with 61 child paths.',
    source: 'imported',
    definition: {
      module: multiUri,
      published: false,
      metadata: { title: 'Sixty-One Children Collection', description: 'Tests parentSetup response bounding.' },
      types: multiTypes,
      structure: { root: multiRootStructure },
    },
    schemas: multiSchemas,
  };
  const multiDir = moduleDirectory([multiBundle]);
  const chat61Batch = chatModuleDirectory(multiDir, [multiUri], { module: multiUri, paths: ['root/child0'] }) as Record<
    string,
    any
  >;
  assert.ok(
    Buffer.byteLength(JSON.stringify(chat61Batch), 'utf8') <= 32_000,
    '61-child chat paths response must stay <= 32KB',
  );
  assert.equal(chat61Batch.parentSetup?.requirements?.length, 1, 'chat paths[] filters parentSetup to requested child');
  const chat61Default = chatModuleDirectory(multiDir, [multiUri], { module: multiUri }) as Record<string, any>;
  assert.ok(
    Buffer.byteLength(JSON.stringify(chat61Default), 'utf8') <= 32_000,
    '61-child chat default response must stay <= 32KB',
  );

  const multiEntry = await createDefaultLocalConnectorEntry({
    ownerDid: mcpOwner,
    clientId: 'mcp-61-client',
    allowedProtocols: [multiUri],
  });
  const multiStore = Object.assign(new InMemoryMcpStore(), { liveModuleScopes: async () => [multiUri] });
  const multiMcp = new MemoryMcpServer({
    ownerDid: mcpOwner,
    connectorEntry: multiEntry,
    store: multiStore,
    background: { capture: { directory: async () => multiDir } } as any,
  });
  const mcp61One = (await multiMcp.callTool('protocol_list', { module: multiUri, path: 'root/child0' })) as Record<
    string,
    any
  >;
  assert.ok(
    Buffer.byteLength(JSON.stringify(mcp61One), 'utf8') <= 24_000,
    '61-child MCP single path response must stay <= 24KB',
  );
  assert.equal(mcp61One.module.parentSetup?.requirements?.length, 1);
  const mcp61All = (await multiMcp.callTool('protocol_list', { module: multiUri })) as Record<string, any>;
  assert.ok(
    Buffer.byteLength(JSON.stringify(mcp61All), 'utf8') <= 24_000,
    '61-child MCP default response must stay <= 24KB',
  );
});

test('Recheck #3, #5 & #S1: empty-wallet shared-text MCP batch never attaches device to keyboard, 51 belongings resolve #51 accurately, fresh-wallet replay handles PARENT_RECORD_REQUIRED, and MCP enforces ancestor scope', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'recheck-placement-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'recheck-placement-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  const BELONGINGS = findModule('belongings')!.bundle;
  const DEVICES = findModule('devices')!.bundle;
  const ACCOUNTS = findModule('financial-accounts')!.bundle;
  const HOLDINGS = findModule('investment-holdings')!.bundle;
  const belongingsUri = BELONGINGS.definition.module;
  const devicesUri = DEVICES.definition.module;
  const accountsUri = ACCOUNTS.definition.module;
  const holdingsUri = HOLDINGS.definition.module;

  let generation = 0;
  const sealSession = async (bundles: ProtocolBundle[]) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
      ...bundles.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  let replayToolResult: Record<string, unknown> | undefined;
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
    run: async input => {
      const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
      const res = await saveTool.execute(
        {
          module: holdingsUri,
          path: 'account/position',
          records: [
            { instrument: { symbol: 'NVDA', assetClass: 'stock' }, quantity: '10', asOf: '2026-11-16T12:00:00Z' },
          ],
        },
        { signal: new AbortController().signal, callId: 'fresh-wallet-holding' },
      );
      replayToolResult = res.result as Record<string, unknown>;
      return {
        content: 'Please create a Financial Account first.',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        subagents: [],
        model: 'scripted',
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop' as const,
        toolRuns: [],
        actions: [],
      };
    },
  };

  const connectorGrants = new Map<string, { read: boolean; write: boolean }>();
  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    connectorAccess: {
      connectorModuleAccess: (_owner, _actor, _gen, module) => {
        const g = connectorGrants.get(module);
        return { name: 'Test MCP', read: Boolean(g?.read), write: Boolean(g?.write) };
      },
      approveConnectorModules: (_owner, _actor, _gen, modules, access) => {
        for (const mod of modules) {
          const prev = connectorGrants.get(mod) ?? { read: false, write: false };
          connectorGrants.set(mod, { read: true, write: prev.write || access === 'write' });
        }
      },
    },
  });

  const waitUntil = async (fn: () => boolean, label: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    await sealSession([]);
    workspace.start();

    // 1. Recheck #5: Fresh wallet with 0 Financial Accounts + missing permissions -> stages review with requiredAccess;
    //    after owner approves + grants, replay at background-chat.ts catches PARENT_RECORD_REQUIRED cleanly instead of failing!
    const freshTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Save my 10 NVDA shares in investment holdings',
        conversationKey: 'recheck5-fresh-wallet-01',
      },
      'recheck5-fresh-1',
    );
    await waitUntil(
      () =>
        ['waiting_review', 'waiting_permission', 'failed', 'succeeded'].includes(
          ledger.get(owner, freshTurn.id).status,
        ),
      'fresh wallet review wait',
    );
    assert.equal(ledger.get(owner, freshTurn.id).status, 'waiting_review');
    assert.deepEqual(
      (ledger.get(owner, freshTurn.id).result as { requiredAccess?: Record<string, string> })?.requiredAccess,
      {
        [accountsUri]: 'read',
        [holdingsUri]: 'write',
      },
    );
    const freshReviews = (await workspace.reviews(owner)).filter(r => r.jobId === freshTurn.id);
    assert.equal(freshReviews.length, 1);
    await f.approveModule(ACCOUNTS);
    await f.approveModule(HOLDINGS);
    await sealSession([ACCOUNTS, HOLDINGS]);
    await workspace.decideReviews(
      owner,
      freshReviews.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
      'approve-recheck5-fresh-1',
    );
    await waitUntil(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, freshTurn.id).status),
      'fresh wallet replay finishes',
    );
    assert.equal(
      ledger.get(owner, freshTurn.id).status,
      'succeeded',
      `${ledger.get(owner, freshTurn.id).error?.message}`,
    );
    assert.equal(replayToolResult?.status, 'parent_setup_required');
    assert.equal(replayToolResult?.code, 'PARENT_RECORD_REQUIRED');

    // 2. Recheck #5 & #S1: MCP Devices save WITHOUT Belongings scope asks for BOTH Belongings (read) + Devices (write),
    //    and a connector granted ONLY Devices (not Belongings) is blocked from reading Belongings!
    const mcpOrigin = { channel: 'mcp' as const, actorId: 'spiffe://test/mcp-client', grantGeneration: 1 };
    const mcpNoPerms = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'mcp',
        sourceId: 'mcp-devices-no-perms',
        text: 'Save my Mac Studio running macOS 16.',
        candidates: [
          {
            module: devicesUri,
            path: 'item/device',
            data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
            excerpt: 'Save my Mac Studio running macOS 16.',
            confidence: 0.99,
          },
        ],
      },
      'mcp-no-perms-1',
      mcpOrigin,
    );
    await waitUntil(
      () => ['waiting_permission', 'failed', 'succeeded'].includes(ledger.get(owner, mcpNoPerms.id).status),
      'mcp combined permission wait',
    );
    assert.equal(ledger.get(owner, mcpNoPerms.id).status, 'waiting_permission');
    const permReq = (
      ledger.get(owner, mcpNoPerms.id).result as {
        permissionRequest?: { modules?: string[]; moduleAccess?: Record<string, string> };
      }
    )?.permissionRequest;
    assert.ok(
      permReq?.modules?.includes(belongingsUri),
      `MCP Devices wait must request Belongings too: ${JSON.stringify(permReq)}`,
    );
    assert.ok(
      permReq?.modules?.includes(devicesUri),
      `MCP Devices wait must request Devices too: ${JSON.stringify(permReq)}`,
    );

    // Grant worker Belongings + Devices, but grant CONNECTOR ONLY Devices (NOT Belongings!) -> must STILL wait on Belongings!
    await f.approveModule(BELONGINGS);
    await f.approveModule(DEVICES);
    await sealSession([ACCOUNTS, HOLDINGS, BELONGINGS, DEVICES]);
    connectorGrants.set(devicesUri, { read: true, write: true });
    const mcpChildOnly = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'mcp',
        sourceId: 'mcp-devices-child-only',
        text: 'Save my Mac Studio running macOS 16.',
        candidates: [
          {
            module: devicesUri,
            path: 'item/device',
            data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
            excerpt: 'Save my Mac Studio running macOS 16.',
            confidence: 0.99,
          },
        ],
      },
      'mcp-child-only-1',
      mcpOrigin,
    );
    await waitUntil(
      () => ['waiting_permission', 'failed', 'succeeded'].includes(ledger.get(owner, mcpChildOnly.id).status),
      'mcp missing ancestor connector scope',
    );
    assert.equal(ledger.get(owner, mcpChildOnly.id).status, 'waiting_permission');
    const ancPerm = (ledger.get(owner, mcpChildOnly.id).result as { permissionRequest?: { modules?: string[] } })
      ?.permissionRequest;
    assert.ok(ancPerm?.modules?.includes(belongingsUri), 'connector lacking Belongings scope must not read Belongings');

    // 3. Recheck #3a: Empty wallet + MCP submitting TWO unlinked candidates with shared request text ->
    //    macOS 16 must NEVER be auto-attached to the keyboard!
    connectorGrants.set(belongingsUri, { read: true, write: true });
    const sharedText = 'Save my Mac Studio running macOS 16 and add a separate new keyboard to Belongings.';
    const emptyBatch = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'mcp',
        sourceId: 'mcp-empty-shared-text',
        text: sharedText,
        candidates: [
          {
            module: belongingsUri,
            path: 'item',
            data: { name: 'keyboard', state: 'owned', category: 'electronics' },
            excerpt: sharedText,
            confidence: 0.99,
          },
          {
            module: devicesUri,
            path: 'item/device',
            data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
            excerpt: sharedText,
            confidence: 0.99,
          },
        ],
      },
      'mcp-empty-shared-1',
      mcpOrigin,
    );
    await waitUntil(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, emptyBatch.id).status),
      'empty shared-text review',
    );
    // Approve the keyboard belonging if waiting on review; device MUST NOT auto-save under keyboard!
    let guard = 0;
    while (ledger.get(owner, emptyBatch.id).status === 'waiting_review' && guard++ < 4) {
      const revs = (await workspace.reviews(owner)).filter(r => r.jobId === emptyBatch.id && r.status === 'pending');
      const kbRev = revs.find(r => r.candidate.module === belongingsUri);
      if (kbRev) {
        await workspace.decideReviews(
          owner,
          [{ reviewId: kbRev.reviewId, verdict: 'approved', data: kbRev.candidate.data }],
          `approve-kb-${guard}`,
        );
        await waitUntil(
          () =>
            ledger.get(owner, emptyBatch.id).status !== 'running' &&
            ledger.get(owner, emptyBatch.id).status !== 'queued',
          'after kb',
        );
      } else {
        break;
      }
    }
    assert.equal(
      ledger.get(owner, emptyBatch.id).status,
      'waiting_review',
      'device must pause for explicit parent confirmation instead of auto-attaching to keyboard',
    );
    assert.equal(ledger.get(owner, emptyBatch.id).error?.code, 'CAPTURE_PARENT_REQUIRED');
    const kbRecords = await workspace.capture.records(owner, belongingsUri, 'item');
    assert.equal(kbRecords.length, 1);
    assert.equal(
      (await workspace.capture.records(owner, devicesUri, 'item/device', undefined, undefined, kbRecords[0].contextId))
        .length,
      0,
      'OS must NOT be stored under keyboard!',
    );

    // 4. Recheck #3b: With 51 Belongings and devices under #1 and #51, a configuration requested for #51 lands under #51 (NOT #1)!
    for (let i = 2; i <= 51; i++) {
      const res = await workspace.data(owner, {
        operation: 'commit',
        module: belongingsUri,
        path: 'item',
        operationId: `seed-belonging-${i}`,
        data: { name: i === 51 ? 'Mac Studio Ultra' : `Storage Box ${i}`, state: 'owned', category: 'electronics' },
      });
      assert.equal(res.committed, true);
    }
    const allBelongings = await workspace.capture.records(owner, belongingsUri, 'item');
    assert.equal(allBelongings.length, 51);
    const firstBelonging = allBelongings.find(b => b.data.name === 'keyboard')!;
    const lastBelonging = allBelongings.find(b => b.data.name === 'Mac Studio Ultra')!;
    const dev1 = await workspace.data(owner, {
      operation: 'commit',
      module: devicesUri,
      path: 'item/device',
      parentContextId: firstBelonging.contextId,
      operationId: 'seed-dev-1',
      data: { kind: 'other', operatingSystem: 'Firmware 1.0', operatingState: 'active' },
    });
    const dev51 = await workspace.data(owner, {
      operation: 'commit',
      module: devicesUri,
      path: 'item/device',
      parentContextId: lastBelonging.contextId,
      operationId: 'seed-dev-51',
      data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
    });
    const dev1Ctx = `${firstBelonging.contextId}/${dev1.recordId}`;
    const dev51Ctx = `${lastBelonging.contextId}/${dev51.recordId}`;

    const cfgJob = workspace.submit(
      owner,
      'capture.records',
      {
        source: 'site',
        sourceId: 'config-for-51st',
        text: 'Save DNS configuration for my Mac Studio Ultra.',
        candidates: [
          {
            module: devicesUri,
            path: 'item/device/configuration',
            data: {
              name: 'Mac Studio Ultra DNS',
              recordedAt: '2026-11-16T12:00:00Z',
              description: 'Private DNS profile',
            },
            excerpt: 'Mac Studio Ultra DNS',
            confidence: 0.99,
          },
        ],
      },
      'cfg-51st-1',
    );
    await waitUntil(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, cfgJob.id).status),
      '51st config',
    );
    if (ledger.get(owner, cfgJob.id).status === 'waiting_review') {
      const revs = (await workspace.reviews(owner)).filter(r => r.jobId === cfgJob.id && r.status === 'pending');
      assert.equal(revs.length, 1);
      assert.equal(revs[0].candidate.parentContextId, dev51Ctx, 'configuration must target 51st belonging device');
      await workspace.decideReviews(
        owner,
        [{ reviewId: revs[0].reviewId, verdict: 'approved', data: revs[0].candidate.data }],
        'approve-cfg-51',
      );
      await waitUntil(
        () => ['succeeded', 'failed'].includes(ledger.get(owner, cfgJob.id).status),
        '51st config committed',
      );
    }
    assert.equal(ledger.get(owner, cfgJob.id).status, 'succeeded');
    assert.equal(
      (await workspace.capture.records(owner, devicesUri, 'item/device/configuration', undefined, undefined, dev51Ctx))
        .length,
      1,
      'config landed under #51',
    );
    assert.equal(
      (await workspace.capture.records(owner, devicesUri, 'item/device/configuration', undefined, undefined, dev1Ctx))
        .length,
      0,
      'config must NOT land under #1',
    );
  } finally {
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Step 3 (Topic 2): records_save creates a nested parent (item/device) under an existing grandparent (belongings/item) with explicit or auto-resolved parentContextId', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'nested-parent-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'nested-parent-test-secret-0123456789012345',
  });
  const BELONGINGS = findModule('belongings')!.bundle;
  const DEVICES = findModule('devices')!.bundle;
  const belongingsUri = BELONGINGS.definition.module;
  const devicesUri = DEVICES.definition.module;

  let generation = 0;
  const sealSession = async (bundles: ProtocolBundle[]) => {
    generation += 1;
    const moduleRequests = [BriandProtocol.definition, ...bundles.map(b => b.definition)].map(module => ({
      module,
      permissions: ['read', 'write'],
    }));
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  let turnIdx = 0;
  const inference = {
    model: 'test-nested-parent',
    run: async (input: {
      tools?: Array<{
        definition: { function: { name: string } };
        execute(args: Record<string, unknown>, ctx: any): Promise<{ result: unknown }>;
      }>;
    }) => {
      turnIdx += 1;
      const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
      if (turnIdx === 1) {
        // Auto-resolved grandparent (parent.parentContextId omitted; single belonging exists).
        const res = await saveTool.execute(
          {
            module: devicesUri,
            path: 'item/device/configuration',
            parent: {
              path: 'item/device',
              data: { kind: 'computer', operatingSystem: 'macOS 16', operatingState: 'active' },
            },
            records: [
              { name: 'Auto-Resolved VPN', recordedAt: '2026-12-01T10:00:00Z', description: 'WireGuard profile' },
            ],
          },
          { signal: AbortSignal.timeout(30_000) },
        );
        assert.notEqual((res.result as any).status, 'invalid_records', JSON.stringify(res.result));
        return {
          content: 'Saved device and VPN config.',
          model: 'test',
          durationMs: 1,
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          reasoningDetails: [],
          generationIds: [],
          toolRuns: [],
          subagents: [],
          sources: [],
          actions: [],
          finishReason: 'stop',
        };
      }
      // Explicit grandparent parentContextId passed inside parent.
      const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
      const items = (
        await readTool.execute({ module: belongingsUri, path: 'item' }, { signal: AbortSignal.timeout(30_000) })
      ).result as { records: Array<{ contextId: string }> };
      const res = await saveTool.execute(
        {
          module: devicesUri,
          path: 'item/device/configuration',
          parent: {
            path: 'item/device',
            parentContextId: items.records[0].contextId,
            data: { kind: 'phone', operatingSystem: 'iOS 19', operatingState: 'active' },
          },
          records: [{ name: 'Explicit Parent APN', recordedAt: '2026-12-02T10:00:00Z', description: 'Carrier APN' }],
        },
        { signal: AbortSignal.timeout(30_000) },
      );
      assert.notEqual((res.result as any).status, 'invalid_records', JSON.stringify(res.result));
      return {
        content: 'Saved phone and APN config.',
        model: 'test',
        durationMs: 1,
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        reasoningDetails: [],
        generationIds: [],
        toolRuns: [],
        subagents: [],
        sources: [],
        actions: [],
        finishReason: 'stop',
      };
    },
    generate: async () => ({
      content: '{}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
  } as any;

  const coordinator = {
    jobs: ledger,
    jobRunner: undefined as any,
    executeBackgroundData: async (_owner: string, op: any, options?: { expiresAt?: () => number }) =>
      runtime.executeBackgroundData(op, options?.expiresAt?.() ?? Date.now() + 30_000),
  } as unknown as CloudCoordinator;
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  (coordinator as any).jobRunner = runner;
  const workspace = new BackgroundWorkspace(coordinator, { inference });

  const waitUntil = async (fn: () => boolean, label: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (fn()) return;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    await f.approveModule(BELONGINGS);
    await f.approveModule(DEVICES);
    await sealSession([BELONGINGS, DEVICES]);
    workspace.start();

    const belonging = await workspace.data(owner, {
      operation: 'commit',
      module: belongingsUri,
      path: 'item',
      operationId: 'seed-nested-belonging-1',
      data: { name: 'MacBook Pro 16', state: 'owned', category: 'electronics' },
    });
    const belongingCtx = belonging.recordId!;

    // 1. Nested parent with auto-resolved grandparent.
    const j1 = workspace.submit(
      owner,
      'assistant.turn',
      {
        conversationKey: 'conv-nested-parent',
        text: 'Save my MacBook Pro device and its Auto-Resolved VPN configuration.',
      },
      'nested-turn-1',
    );
    await waitUntil(
      () => ['succeeded', 'failed', 'waiting_review'].includes(ledger.get(owner, j1.id).status),
      'nested turn 1',
    );
    assert.equal(ledger.get(owner, j1.id).status, 'succeeded', JSON.stringify(ledger.get(owner, j1.id).error));

    const devicesAfter1 = await workspace.capture.records(
      owner,
      devicesUri,
      'item/device',
      undefined,
      undefined,
      belongingCtx,
    );
    assert.equal(devicesAfter1.length, 1);
    const configs1 = await workspace.capture.records(
      owner,
      devicesUri,
      'item/device/configuration',
      undefined,
      undefined,
      devicesAfter1[0].contextId,
    );
    assert.equal(configs1.length, 1);
    assert.equal(configs1[0].data.name, 'Auto-Resolved VPN');

    // 2. Nested parent with explicit parent.parentContextId.
    const j2 = workspace.submit(
      owner,
      'assistant.turn',
      {
        conversationKey: 'conv-nested-parent',
        text: 'Save my phone device and Explicit Parent APN configuration.',
      },
      'nested-turn-2',
    );
    await waitUntil(
      () => ['succeeded', 'failed', 'waiting_review'].includes(ledger.get(owner, j2.id).status),
      'nested turn 2',
    );
    assert.equal(ledger.get(owner, j2.id).status, 'succeeded', JSON.stringify(ledger.get(owner, j2.id).error));

    const devicesAfter2 = await workspace.capture.records(
      owner,
      devicesUri,
      'item/device',
      undefined,
      undefined,
      belongingCtx,
    );
    assert.equal(devicesAfter2.length, 2);
    const phoneDevice = devicesAfter2.find(d => d.data.kind === 'phone')!;
    assert.ok(phoneDevice?.contextId);
    const configs2 = await workspace.capture.records(
      owner,
      devicesUri,
      'item/device/configuration',
      undefined,
      undefined,
      phoneDevice.contextId,
    );
    assert.equal(configs2.length, 1);
    assert.equal(configs2[0].data.name, 'Explicit Parent APN');
  } finally {
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});
