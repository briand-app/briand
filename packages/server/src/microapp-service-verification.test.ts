import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { findModule } from '@briand/shared/module-directory';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from './background-job-runner.js';
import type { InferenceProvider } from './inference.js';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { buildAppRepairInstructions, MicroAppService } from './microapps/index.js';
import { WorkerSandboxSecurityError } from './worker-sandbox.js';
import {
  createMicroAppTestEnv,
  makeVerifiedSummary,
  minimalAppSource,
  minimalAppTsx,
  reply,
  simplePlanJson,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';

const EVENTS = findModule('events')!.bundle.definition.module;
const BROKEN_TSX = `import React from 'react'; export default function App() { return <main>{missingSymbol}</main>; }`;

test('MicroAppService feeds APP_RUNTIME_INVALID failures into buildAppRepairInstructions and succeeds on self-healed rebuild', async () => {
  let [buildCalls, genCount] = [0, 0];
  const seenRepairPrompts: any[] = [];

  const env = await createMicroAppTestEnv({
    prefix: 'runtime-repair',
    approveModules: ['events'],
    secret: 'runtime-repair-test-secret-minimum-32-b',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build' && ++buildCalls === 1) {
        throw new MicroAppBuildError(
          'The built app failed headless runtime verification in demo mode.\n1. [EMPTY_MAP] Leaflet map rendered 0 markers.\n2. [RUNAWAY_FETCH_LOOP] photon.komoot.io requested 8 times.',
          'APP_RUNTIME_INVALID',
          422,
        );
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-runtime-repair',
    run: async () =>
      reply(simplePlanJson({ name: 'Events Map', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] })),
    generate: async input => {
      genCount++;
      const payload = JSON.parse(input.prompt);
      if (genCount > 1) {
        assert.equal(input.system, buildAppRepairInstructions());
        seenRepairPrompts.push(payload);
      }
      return reply(
        JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: genCount === 1 ? 'Broken' : 'Healed' })),
      );
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'runtime-repair-1');
    await until(env.ledger, env.owner, job.id, 'succeeded');

    assert.deepEqual([buildCalls, genCount, seenRepairPrompts.length], [2, 2, 1]);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[EMPTY_MAP\]/);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[RUNAWAY_FETCH_LOOP\]/);
    const traces = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_RUNTIME_INVALID');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService enforces release rules: rejects broken runtime builds, retries infra 503 without consuming repairs, and marks exhausted app failed', async () => {
  let mode: 'broken-runtime' | 'infra-503' = 'broken-runtime';
  let [generateCount, failInfraCount] = [0, 0];

  const env = await createMicroAppTestEnv({
    prefix: 'release-rules',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'release-rules-test-secret-minimum-32',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        if (mode === 'broken-runtime') {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [BLANK_RENDER] App rendered blank.',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'failed',
              structuralPassed: false,
              requiredViews: [{ id: 'desktop-overview', completed: true }],
              timedOut: false,
            },
          );
        }
        if (mode === 'infra-503' && failInfraCount < 6) {
          failInfraCount += 1;
          throw new MicroAppBuildError('Remote app builder unavailable (503).', 'APP_BUILDER_UNAVAILABLE', 503);
        }
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-release-rules',
    models: testInferenceModels({
      chat: 'test-chat',
      catalog: 'test-catalog',
      webSearch: 'test-search',
      appPlanning: 'test-planner',
      appCode: 'test-coder',
    }),
    run: async () => {
      const name = mode === 'infra-503' ? 'Infra Resilient App' : 'Events Board';
      return reply(simplePlanJson({ name, uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }));
    },
    generate: async () => {
      generateCount += 1;
      return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: `Events v${generateCount}` })));
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();

    // 1. Persistently broken runtime build fails with APP_BUILD_INVALID.
    const brokenJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'broken-runtime-1',
    );
    const brokenDone = await until(env.ledger, env.owner, brokenJob.id, 'failed');
    assert.equal(brokenDone.error?.code, 'APP_BUILD_INVALID');

    // 2. Persistent 503 infra exhaustion consumes 0 source repairs, marks persisted app 'failed' (not 'building'),
    //    and manual retry verifies checkpointed source without regenerating!
    mode = 'infra-503';
    generateCount = 0;
    failInfraCount = 0;
    const infraJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: [EVENTS], writeModules: [] },
      idempotencyKey: 'infra-503-1',
      maxAttempts: 2,
    });
    env.runner.tick();
    const infraFailed = await until(env.ledger, env.owner, infraJob.id, 'failed');
    assert.equal(infraFailed.attempts, infraFailed.maxAttempts);
    assert.equal(infraFailed.error?.code, 'APP_BUILDER_UNAVAILABLE');
    assert.equal(generateCount, 1);
    assert.equal(infraFailed.progress?.repairs, undefined);
    assert.equal(infraFailed.progress?.verification?.status, 'unavailable');
    const infraApp = (await workspace.apps(env.owner)).apps.find(a => a.name === 'Infra Resilient App');
    assert.equal(infraApp?.status, 'failed', 'exhausted infra retries mark persisted app failed (not building)');

    failInfraCount = 10;
    env.ledger.resume(env.owner, infraJob.id);
    env.runner.tick();
    await until(env.ledger, env.owner, infraJob.id, 'succeeded');
    assert.equal(generateCount, 1, 'manual retry after infra outage reuses checkpointed source');
    const recoveredApp = (await workspace.apps(env.owner)).apps.find(a => a.appId === infraApp!.appId);
    assert.equal(recoveredApp?.status, 'preview');
    assert.ok(recoveredApp?.currentVersion);
  } finally {
    await env.cleanup();
  }
});

test('Phase 4 separate attempt counters, escalation schedule (medium->high, truncation->low), and build deadline cleanup across planning, codegen, and verification', async () => {
  const validTsx = minimalAppTsx(EVENTS, 'event', { heading: 'Events' });
  let hangVerificationOnSignal = false;
  let onVerificationEntered: (() => void) | undefined;

  const env = await createMicroAppTestEnv({
    prefix: 'phase4',
    approveModules: ['events'],
    secret: 'phase4-test-secret-minimum-32-bytes!!',
    appArtifact: async (_owner, req, signal, fallback) => {
      if (req.operation === 'build' && hangVerificationOnSignal) {
        onVerificationEntered?.();
        return await new Promise<AppArtifact>((_resolve, reject) => {
          if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return fallback(req);
    },
  });

  // Scenario A: initial(medium/48k)->broken -> repair1(medium/48k)->broken -> repair2(high/64k)->truncated -> retry(low/48k)->valid
  const recordedCodeCalls: Array<{ reasoningEffort?: string; maxTokens?: number; timeoutMs?: number }> = [];
  let codeAttemptIdx = 0;
  let planName = 'Schedule App';
  const inferenceA: InferenceProvider = {
    model: 'test-phase4-a',
    run: async () =>
      reply(simplePlanJson({ name: planName, uses: [{ module: EVENTS, path: 'event', operation: 'read' }] })),
    generate: async input => {
      codeAttemptIdx++;
      recordedCodeCalls.push({
        reasoningEffort: input.reasoningEffort,
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
      });
      if (hangVerificationOnSignal) return reply(JSON.stringify({ tsx: validTsx, css: 'main{padding:16px}' }));
      if (codeAttemptIdx <= 2) return reply(JSON.stringify({ tsx: BROKEN_TSX, css: 'main{padding:16px}' }));
      if (codeAttemptIdx === 3) return reply('{"tsx":"truncated...', { finishReason: 'length' });
      return reply(JSON.stringify({ tsx: validTsx, css: 'main{padding:16px}' }));
    },
  };
  const workspaceA = env.createWorkspace({ inference: inferenceA });
  try {
    workspaceA.start();
    const jobA = workspaceA.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false },
      'p4-escalation',
    );
    await until(env.ledger, env.owner, jobA.id, 'succeeded');
    assert.deepEqual(
      recordedCodeCalls.map(c => [c.reasoningEffort, c.maxTokens]),
      [
        ['medium', 48_000],
        ['medium', 48_000],
        ['high', 64_000],
        ['low', 48_000],
      ],
    );
    for (const c of recordedCodeCalls)
      assert.ok(typeof c.timeoutMs === 'number' && c.timeoutMs > 0 && c.timeoutMs <= 240_000);
    const jobSummary = env.ledger.get(env.owner, jobA.id);
    assert.deepEqual([jobSummary.progress?.repairs, jobSummary.progress?.formatRepairs], [2, 1]);

    // Scenario B1: Expired build deadline before planning fails immediately with APP_BUILD_DEADLINE.
    const micro = new MicroAppService(workspaceA, {});
    const deadlineJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Deadline test',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-deadline',
    });
    const lease = env.ledger.claim(30_000, ['apps.build'])!;
    assert.equal(lease.job.id, deadlineJob.id);
    await assert.rejects(
      micro.build(lease.input, {
        lease,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 30_000,
        assertActive: () => {},
        checkpoint: (stage, val) => env.ledger.checkpoint(lease, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    env.ledger.fail(lease, { code: 'APP_BUILD_DEADLINE', message: 'deadline' }, { retryable: false });

    // Scenario B2: Expired build deadline AFTER :app-started marks persisted app 'failed'.
    let clockDeadline = Date.now() + 200_000;
    const workspaceB2 = env.createWorkspace({
      inference: {
        model: 'test-phase4-b2',
        run: async () => {
          clockDeadline = Date.now() + 30_000;
          return reply(
            simplePlanJson({
              name: 'Deadline Guard App',
              uses: [{ module: EVENTS, path: 'event', operation: 'read' }],
            }),
          );
        },
        generate: async () => {
          throw new Error('codegen must not run once deadline reserve is reached');
        },
      },
    });
    const microB2 = new MicroAppService(workspaceB2, {});
    const deadlineJob2 = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Deadline after start',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-deadline-b2',
    });
    const lease2 = env.ledger.claim(30_000, ['apps.build'])!;
    assert.equal(lease2.job.id, deadlineJob2.id);
    await assert.rejects(
      microB2.build(lease2.input, {
        lease: lease2,
        signal: new AbortController().signal,
        get deadlineAt() {
          return clockDeadline;
        },
        assertActive: () => {},
        checkpoint: (stage, val) => env.ledger.checkpoint(lease2, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    env.ledger.fail(lease2, { code: 'APP_BUILD_DEADLINE', message: 'deadline' }, { retryable: false });
    assert.equal((await workspaceB2.apps(env.owner)).apps.find(a => a.name === 'Deadline Guard App')?.status, 'failed');

    // Scenario B3: Hard deadline abort DURING verification on final attempt still flips persisted app from 'building' to 'failed'.
    planName = 'Slow Verify App';
    hangVerificationOnSignal = true;
    const vtJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Hard verify timeout',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-hard-verify-timeout',
      maxAttempts: 1,
    });
    const vtLease = env.ledger.claim(30_000, ['apps.build'])!;
    assert.equal(vtLease.job.id, vtJob.id);
    const hardDeadlineAc = new AbortController();
    const hardCancelAc = new AbortController();
    let deadlineReached = false;
    let dynamicDeadlineAt = Date.now() + 600_000;
    onVerificationEntered = () => {
      setTimeout(() => {
        deadlineReached = true;
        dynamicDeadlineAt = Date.now() - 1;
        hardDeadlineAc.abort(new DOMException('Timeout', 'TimeoutError'));
      }, 10);
    };
    await assert.rejects(
      micro.build(vtLease.input, {
        lease: vtLease,
        signal: hardDeadlineAc.signal,
        get deadlineAt() {
          return dynamicDeadlineAt;
        },
        deadlineExceeded: () => deadlineReached && !hardCancelAc.signal.aborted,
        cleanupSignal: hardCancelAc.signal,
        assertLeaseActive: () => env.ledger.assertLease(vtLease),
        cleanupCheckpoint: (stage, val) => env.ledger.checkpoint(vtLease, stage, val),
        assertActive: () => {
          hardDeadlineAc.signal.throwIfAborted();
          env.ledger.assertLease(vtLease);
        },
        checkpoint: (stage, val) => {
          hardDeadlineAc.signal.throwIfAborted();
          env.ledger.checkpoint(vtLease, stage, val);
        },
      }),
    );
    env.ledger.fail(vtLease, { code: 'JOB_TIMED_OUT', message: 'timeout' }, { retryable: false });
    assert.equal((await workspaceA.apps(env.owner)).apps.find(a => a.name === 'Slow Verify App')?.status, 'failed');
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService marks a first build failed immediately on APP_ARTIFACT_TOO_LARGE without wallet rejection prefix and preserves existing previews on rebuild', async () => {
  const sizeMessage =
    'Built app artifact is 16.87 MiB (17,687,985 bytes), exceeding the 16 MiB hosting limit (15.98 MiB max before hosting headers). Reduce the number of writable modules or simplify the app and try again.';
  let failTooLarge = true;
  let buildCalls = 0;

  const env = await createMicroAppTestEnv({
    prefix: 'artifact-too-large',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'artifact-too-large-secret-min-32b',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls += 1;
        if (failTooLarge) throw Object.assign(new Error(sizeMessage), { code: 'APP_ARTIFACT_TOO_LARGE', status: 422 });
      }
      return fallback(req);
    },
  });

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-artifact-too-large',
      models: testInferenceModels(),
      run: async () =>
        reply(
          simplePlanJson({ name: 'Oversized Events', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }),
        ),
      generate: async () => reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Events' }))),
    },
  });
  try {
    workspace.start();
    const firstJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'first-oversized-build',
    );
    const doneFirst = await until(env.ledger, env.owner, firstJob.id, 'failed');
    assert.deepEqual(
      [buildCalls, doneFirst.attempts, doneFirst.error?.code, doneFirst.error?.message],
      [1, 1, 'APP_ARTIFACT_TOO_LARGE', sizeMessage],
    );
    assert.doesNotMatch(doneFirst.error?.message ?? '', /Your wallet did not accept this change/i);

    const listed = (await workspace.apps(env.owner)).apps;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.status, 'failed');
    assert.equal((await workspace.microapps.getOwnerApp(env.owner, listed[0]!.appId))?.status, 'failed');

    // Rebuild of an existing preview app preserves preview status and prior version on APP_ARTIFACT_TOO_LARGE.
    failTooLarge = false;
    buildCalls = 0;
    const okJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'preview-base-build',
    );
    const previewRes = (await until(env.ledger, env.owner, okJob.id, 'succeeded')).result as {
      app: { appId: string };
      versionId: string;
    };

    failTooLarge = true;
    buildCalls = 0;
    const rebuildJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId: previewRes.app.appId, modules: [EVENTS], writeModules: [], request: 'Make it bigger' },
      'oversized-rebuild',
    );
    const doneRebuild = await until(env.ledger, env.owner, rebuildJob.id, 'failed');
    assert.deepEqual([buildCalls, doneRebuild.attempts, doneRebuild.error?.code], [1, 1, 'APP_ARTIFACT_TOO_LARGE']);
    assert.doesNotMatch(doneRebuild.error?.message ?? '', /Your wallet did not accept this change/i);

    const preserved = await workspace.microapps.getOwnerApp(env.owner, previewRes.app.appId);
    assert.equal(preserved?.status, 'preview');
    assert.equal(preserved?.currentVersion, previewRes.versionId);
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService rejects returned failed verification summary (triggering repair) and verifies complete summary', async () => {
  let [buildCalls, genCount] = [0, 0];
  const env = await createMicroAppTestEnv({
    prefix: 'verify-allowlist',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'verify-allowlist-secret-min-32-by',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls += 1;
        const built = await fallback(req);
        return {
          ...built,
          verification:
            buildCalls === 1
              ? {
                  status: 'failed' as const,
                  structuralPassed: false,
                  requiredViews: [{ id: 'desktop-overview', completed: true }],
                  timedOut: false,
                }
              : makeVerifiedSummary(['desktop-overview', 'mobile-overview', 'connect-screen']),
        };
      }
      return fallback(req);
    },
  });

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-verify-allowlist',
      models: testInferenceModels(),
      run: async () =>
        reply(
          simplePlanJson({ name: 'Verified Events', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] }),
        ),
      generate: async () => {
        genCount += 1;
        return reply(
          JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: genCount === 1 ? 'Broken' : 'Verified' })),
        );
      },
    },
  });
  try {
    workspace.start();
    const buildJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'failed-status-repair',
    );
    const buildRes = (await until(env.ledger, env.owner, buildJob.id, 'succeeded')).result as {
      app: { appId: string };
      versionId: string;
    };
    assert.deepEqual([buildCalls, genCount], [2, 2]);
    const [storedVersion] = await workspace.microapps.versions(env.owner, buildRes.app.appId);
    assert.ok(storedVersion);
    assert.equal(storedVersion.verification?.status, 'verified');
  } finally {
    await env.cleanup();
  }
});

test('generator omits delete when ungranted, failed build marks persisted app failed (not building), retry replans cleanly, and failed revision preserves preview', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'harden-f45',
    approveModules: ['events'],
    secret: 'harden-f45-secret-min-32-bytes!!',
    capturePreviews: false,
  });

  let planCalls = 0;
  let sawPriorFailureOnReplan = false;
  const codePrompts: Array<Record<string, unknown>> = [];
  let failCode = true;

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-f45',
      models: testInferenceModels(),
      run: async input => {
        planCalls += 1;
        if (
          planCalls >= 2 &&
          /previous build attempt exhausted repairs/i.test(input.messages.map(m => m.content).join('\n'))
        ) {
          sawPriorFailureOnReplan = true;
        }
        return reply(
          simplePlanJson({
            name: planCalls === 1 ? 'Broken Plan App' : 'Fresh Plan App',
            uses: [
              { module: EVENTS, path: 'event', operation: 'read' },
              { module: EVENTS, path: 'event', operation: 'create' },
              { module: EVENTS, path: 'event', operation: 'update' },
            ],
          }),
        );
      },
      generate: async input => {
        codePrompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
        if (failCode) return reply(JSON.stringify({ tsx: BROKEN_TSX, css: '' }));
        return reply(
          JSON.stringify(
            minimalAppSource(EVENTS, 'event', {
              heading: 'Fresh Plan App',
              extraJsx: `<button onClick={()=>void col.create.run({title:'Demo',startsOn:'2026-12-28',state:'confirmed'})}>Add</button><button onClick={()=>records[0]&&void col.patch.run({id:records[0].record.id,patch:{state:'cancelled'}})}>Cancel</button>`,
            }),
          ),
        );
      },
    },
  });
  try {
    workspace.start();
    const job = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS] }, 'harden-retry-1');
    await until(env.ledger, env.owner, job.id, 'failed');

    // Generator prompt never advertises 'delete' when manifest only grants ['read', 'write'].
    assert.ok(codePrompts.length >= 1);
    const firstModules = codePrompts[0]!.modules as Array<{ paths: Array<{ path: string; operations: string[] }> }>;
    assert.deepEqual(firstModules[0]!.paths.find(p => p.path === 'event')!.operations, ['read', 'create', 'update']);

    // Failed new build marks persisted app 'failed' (not stuck 'building').
    const appsAfterFail = (await workspace.apps(env.owner)).apps;
    assert.equal(appsAfterFail.length, 1);
    assert.equal(appsAfterFail[0]!.status, 'failed');
    const appId = appsAfterFail[0]!.appId;

    // Retrying exhausted build replans cleanly from scratch with failure diagnostics and flips to preview.
    failCode = false;
    env.ledger.resume(env.owner, job.id);
    env.runner.tick();
    await until(env.ledger, env.owner, job.id, 'succeeded');
    assert.deepEqual([planCalls, sawPriorFailureOnReplan], [2, true]);
    const retriedApp = (await workspace.apps(env.owner)).apps.find(a => a.appId === appId)!;
    assert.equal(retriedApp.status, 'preview');
    assert.equal(retriedApp.name, 'Fresh Plan App');
    assert.ok(retriedApp.currentVersion);

    // Failed revision of an existing 'preview' app preserves preview status and prior currentVersion.
    failCode = true;
    const revJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId, modules: [EVENTS], request: 'Broken revision' },
      'harden-rev-fail',
    );
    await until(env.ledger, env.owner, revJob.id, 'failed');
    const afterFailedRev = (await workspace.apps(env.owner)).apps.find(a => a.appId === appId)!;
    assert.deepEqual([afterFailedRev.status, afterFailedRev.currentVersion], ['preview', retriedApp.currentVersion]);
  } finally {
    await env.cleanup();
  }
});

test('applyPostVerifySteerings passes steering diagnostics to rebuild without dropping them or leaking stale prior build errors', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'steering-diag',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'steering-diag-regression-secret-32-bytes!',
  });

  const observedDiagnostics: Array<string | undefined> = [];
  let genAttempt = 0;
  let queuedSteering = false;
  let activeJobId = '';

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-steering-diag',
      models: testInferenceModels(),
      run: async () =>
        reply(simplePlanJson({ name: 'Event Radar', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] })),
      generate: async input => {
        genAttempt += 1;
        observedDiagnostics.push((JSON.parse(input.prompt) as { repairDiagnostics?: string }).repairDiagnostics);
        if (genAttempt === 1) return reply(JSON.stringify({ tsx: BROKEN_TSX, css: 'main{padding:12px}' }));
        if (genAttempt === 2) {
          if (!queuedSteering && activeJobId) {
            queuedSteering = true;
            env.ledger.addSteering(env.owner, activeJobId, 'Add a high-contrast summary banner at the top.');
          }
          return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Clean Build V1' })));
        }
        return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Steered High-Contrast Banner' })));
      },
    },
  });
  try {
    workspace.start();
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false, request: 'Show my upcoming events.' },
      'steering-diag-job-1',
    );
    activeJobId = job.id;
    await until(env.ledger, env.owner, job.id, 'succeeded');

    assert.equal(genAttempt, 3);
    assert.equal(observedDiagnostics[0], undefined);
    assert.match(observedDiagnostics[1] ?? '', /missingSymbol/);
    assert.match(
      observedDiagnostics[2] ?? '',
      /Apply these live user steering instructions[\s\S]*Add a high-contrast summary banner at the top\./,
    );
    assert.doesNotMatch(observedDiagnostics[2] ?? '', /missingSymbol/);
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService does not burn source_repair loops when build_mjs hits gVisor SANDBOX_EXEC_ERROR, SANDBOX_TIMEOUT, or exit 128', async () => {
  type SandboxFaultMode = 'exec_error' | 'exit_128' | 'timeout' | 'healthy';
  let faultMode: SandboxFaultMode = 'exec_error';
  let generateCount = 0;

  const env = await createMicroAppTestEnv({
    prefix: 'build-mjs-sandbox-infra',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'build-mjs-sandbox-infra-secret-32b!!',
    appArtifact: async (_owner, req, signal, fallback) => {
      if (req.operation === 'build' && faultMode !== 'healthy') {
        const mode = faultMode;
        const faultStore = new MicroAppArtifactStore({
          rootDir: `${env.f.dir}/fault-artifacts-${mode}`,
          capturePreviews: false,
          sandboxExecutor: async (workDir, cmd, opts) => {
            if (mode === 'exec_error') {
              throw new WorkerSandboxSecurityError('gVisor sandbox failed to start.', 'SANDBOX_EXEC_ERROR', 500);
            }
            if (mode === 'timeout') {
              throw new WorkerSandboxSecurityError('Sandbox command timed out after 60000ms.', 'SANDBOX_TIMEOUT', 408);
            }
            return {
              command: [...cmd],
              cwd: workDir,
              exitCode: 128,
              stdout: '',
              stderr:
                'running container: starting container: urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer',
              durationMs: 30,
              isolationMode: 'gvisor-runsc',
              profile: opts.profile,
            };
          },
        });
        return faultStore.build(req.package, { signal });
      }
      return fallback(req);
    },
  });

  const workspace = env.createWorkspace({
    inference: {
      model: 'test-build-mjs-infra',
      models: testInferenceModels(),
      run: async () =>
        reply(simplePlanJson({ name: 'Neon Reel', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] })),
      generate: async () => {
        generateCount += 1;
        return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: `Neon Reel v${generateCount}` })));
      },
    },
  });

  try {
    workspace.start();
    const cases: Array<[SandboxFaultMode, string]> = [
      ['exec_error', 'APP_BUILDER_UNAVAILABLE'],
      ['exit_128', 'APP_BUILDER_UNAVAILABLE'],
      ['timeout', 'APP_VERIFICATION_TIMEOUT'],
    ];
    for (const [mode, expectedCode] of cases) {
      faultMode = mode;
      generateCount = 0;
      const job = env.ledger.enqueue({
        ownerDid: env.owner,
        kind: 'apps.build',
        title: `Build (${mode})`,
        input: { modules: [EVENTS], writeModules: [] },
        idempotencyKey: `sbx-infra-${mode}`,
        maxAttempts: 1,
      });
      env.runner.tick();
      const failed = await until(env.ledger, env.owner, job.id, 'failed');
      assert.equal(failed.error?.code, expectedCode, `mode=${mode}`);
      assert.equal(failed.error?.retryable, true, `mode=${mode} must mark infra failure retryable`);
      assert.equal(generateCount, 1, `mode=${mode} must burn 0 LLM source_repair loops`);
      assert.equal(failed.progress?.repairs, undefined, `mode=${mode} must not increment sourceRepairs`);
      assert.equal(failed.progress?.verification?.status, 'unavailable', `mode=${mode}`);

      // Resuming after sandbox recovery verifies checkpointed source with zero extra codegen calls.
      faultMode = 'healthy';
      env.ledger.resume(env.owner, job.id);
      env.runner.tick();
      await until(env.ledger, env.owner, job.id, 'succeeded');
      assert.equal(generateCount, 1, `mode=${mode} recovery must reuse checkpointed source`);
    }
  } finally {
    await env.cleanup();
  }
});
