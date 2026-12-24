import assert from 'node:assert/strict';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from './background-job-runner.js';
import type { InferenceProvider } from './inference.js';
import { MicroAppBuildError } from './microapp-artifacts.js';
import { buildAppRepairInstructions, MicroAppService } from './microapps/index.js';
import {
  createMicroAppTestEnv,
  minimalAppSource,
  minimalAppTsx,
  reply,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';

test('MicroAppService feeds APP_RUNTIME_INVALID failures into buildAppRepairInstructions and succeeds on self-healed rebuild', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let buildCalls = 0;
  let genCount = 0;
  const seenRepairPrompts: any[] = [];

  const env = await createMicroAppTestEnv({
    prefix: 'runtime-repair',
    approveModules: ['events'],
    secret: 'runtime-repair-test-secret-minimum-32-b',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls++;
        if (buildCalls === 1) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [EMPTY_MAP] Leaflet map rendered 0 markers.\n2. [RUNAWAY_FETCH_LOOP] photon.komoot.io requested 8 times.',
            'APP_RUNTIME_INVALID',
            422,
          );
        }
        return fallback(req);
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-runtime-repair',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Map',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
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

    assert.equal(buildCalls, 2);
    assert.equal(genCount, 2);
    assert.equal(seenRepairPrompts.length, 1);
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

test('MicroAppService enforces release rules: rejects broken runtime builds, retries infra 503 without consuming repairs, and preserves v2 on delayed v1 publish', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let mode: 'broken-runtime' | 'infra-503' | 'delayed-publish' = 'broken-runtime';
  let generateCount = 0;
  let planAttemptCount = 0;
  let failInfraCount = 0;
  let releaseDelayedV1Publish!: () => void;
  const delayedV1PublishGate = new Promise<void>(resolve => {
    releaseDelayedV1Publish = resolve;
  });
  let delayedV1Started!: () => void;
  const delayedV1StartedPromise = new Promise<void>(resolve => {
    delayedV1Started = resolve;
  });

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
        return fallback(req);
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
      planAttemptCount += 1;
      return reply(
        JSON.stringify({
          name: mode === 'delayed-publish' && planAttemptCount >= 2 ? 'Events Board v2' : 'Events Board',
          description: 'Manage upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () => {
      generateCount += 1;
      return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: `Events v${generateCount}` })));
    },
  };

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      if (mode === 'delayed-publish') {
        delayedV1Started();
        await delayedV1PublishGate;
      }
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: `dep-${artifact.versionId.slice(0, 10)}`,
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const workspace = env.createWorkspace({ inference, publisher });
  try {
    workspace.start();

    // 1. Persistently broken runtime build fails with APP_BUILD_INVALID and never enqueues publish.
    const brokenJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'broken-runtime-1',
    );
    await until(env.ledger, env.owner, brokenJob.id, 'failed');
    const brokenDone = env.ledger.get(env.owner, brokenJob.id);
    assert.equal(brokenDone.error?.code, 'APP_BUILD_INVALID');
    assert.equal(
      env.ledger.list(env.owner, { kind: 'apps.publish' }).length,
      0,
      'Failed runtime build must not enqueue publish',
    );

    // 2. Persistent plain 503 infra failures must consume 0 source repairs and never regenerate code on retry!
    mode = 'infra-503';
    generateCount = 0;
    failInfraCount = 0;
    const infraJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: [EVENTS], writeModules: [] },
      idempotencyKey: 'infra-503-1',
      maxAttempts: 1,
    });
    env.runner.tick();
    await until(env.ledger, env.owner, infraJob.id, 'failed');
    const infraFailed = env.ledger.get(env.owner, infraJob.id);
    assert.equal(infraFailed.error?.code, 'APP_BUILDER_UNAVAILABLE');
    assert.equal(generateCount, 1, 'Infra unavailability must NOT regenerate source code');
    assert.equal(infraFailed.progress?.repairs, undefined, 'Infra unavailability must consume 0 source repairs');
    assert.equal(infraFailed.progress?.verification?.status, 'unavailable');

    // Retrying the failed job verifies the SAME checkpointed source without calling generate() again!
    failInfraCount = 10;
    env.ledger.resume(env.owner, infraJob.id);
    env.runner.tick();
    await until(env.ledger, env.owner, infraJob.id, 'succeeded');
    assert.equal(
      generateCount,
      1,
      'Retry after infra interruption re-verifies checkpointed source without regenerating',
    );

    // 3. Delayed v1 publish finishing AFTER v2 build must preserve v2 as currentVersion and keep v1 as publishedVersion!
    mode = 'delayed-publish';
    planAttemptCount = 0;
    const build1 = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'delayed-v1');
    await until(env.ledger, env.owner, build1.id, 'succeeded');
    const build1Done = env.ledger.get(env.owner, build1.id);
    const appId = (build1Done.result as any).app.appId as string;
    const v1 = (build1Done.result as any).versionId as string;

    const pubV1 = workspace.submit(env.owner, 'apps.publish', { appId, versionId: v1 }, 'pub-v1');
    await delayedV1StartedPromise;

    const build2 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], appId, request: 'Version 2 update' },
      'delayed-v2',
    );
    await until(env.ledger, env.owner, build2.id, 'succeeded');
    const build2Done = env.ledger.get(env.owner, build2.id);
    const v2 = (build2Done.result as any).versionId as string;
    assert.notEqual(v2, v1);

    releaseDelayedV1Publish();
    await until(env.ledger, env.owner, pubV1.id, 'succeeded');

    const latestApp = (await workspace.apps(env.owner)).apps.find(a => a.appId === appId);
    assert.equal(latestApp?.currentVersion, v2, 'Delayed v1 publish must NOT revert currentVersion back to v1');
    assert.equal(latestApp?.publishedVersion, v1, 'Delayed v1 publish accurately records publishedVersion = v1');
    assert.equal(latestApp?.publishedUrl, `https://${appId}.on.briand.app`);
    assert.equal(latestApp?.status, 'published');
  } finally {
    await env.cleanup();
  }
});

test('Phase 4 separate attempt counters, escalation schedule (medium->high, truncation->low), and 720s build deadline budgeting', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const validTsx = minimalAppTsx(EVENTS, 'event', { heading: 'Events' });
  const brokenTsx = `import React from 'react'; export default function App() { return <main>{missingSymbol}</main>; }`;

  const env = await createMicroAppTestEnv({
    prefix: 'phase4',
    approveModules: ['events'],
    secret: 'phase4-test-secret-minimum-32-bytes!!',
  });

  // Scenario A: Escalation + Truncation Precedence
  // Attempt 1 (initial): medium / 48000 -> broken TSX -> sourceRepairs becomes 1
  // Attempt 2 (1st source repair): medium / 48000 -> broken TSX -> sourceRepairs becomes 2
  // Attempt 3 (2nd source repair): high / 64000 -> truncated (finishReason='length') -> formatRepairs becomes 1, lastCodeTruncated=true
  // Attempt 4 (truncation retry): low / 48000 (precedence!) -> valid TSX -> compiles!
  const recordedCodeCalls: Array<{ reasoningEffort?: string; maxTokens?: number; timeoutMs?: number }> = [];
  let codeAttemptIdx = 0;
  const inferenceA: InferenceProvider = {
    model: 'test-phase4-a',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Schedule App',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async input => {
      codeAttemptIdx++;
      recordedCodeCalls.push({
        reasoningEffort: input.reasoningEffort,
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
      });
      if (codeAttemptIdx <= 2) {
        return reply(JSON.stringify({ tsx: brokenTsx, css: 'main{padding:16px}' }));
      }
      if (codeAttemptIdx === 3) {
        return {
          ...reply('{"tsx":"truncated...'),
          finishReason: 'length',
        };
      }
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
    assert.equal(recordedCodeCalls.length, 4);
    assert.deepEqual(
      recordedCodeCalls.map(c => [c.reasoningEffort, c.maxTokens]),
      [
        ['medium', 48_000], // initial
        ['medium', 48_000], // 1st source repair
        ['high', 64_000], // 2nd source repair
        ['low', 48_000], // truncation retry takes precedence over 2nd+ source repair
      ],
    );
    for (const c of recordedCodeCalls) {
      assert.ok(
        typeof c.timeoutMs === 'number' && c.timeoutMs > 0 && c.timeoutMs <= 240_000,
        'bounded timeoutMs passed to codegen',
      );
    }
    const jobSummary = env.ledger.get(env.owner, jobA.id);
    assert.equal(jobSummary.progress?.repairs, 2);
    assert.equal(jobSummary.progress?.formatRepairs, 1);

    // Scenario B1: Expired build deadline before planning fails immediately with APP_BUILD_DEADLINE (zero replan loop).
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
    const ac = new AbortController();
    await assert.rejects(
      micro.build(lease.input, {
        lease,
        signal: ac.signal,
        deadlineAt: Date.now() + 30_000,
        assertActive: () => {},
        checkpoint: (stage, val) => env.ledger.checkpoint(lease, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    env.ledger.fail(lease, { code: 'APP_BUILD_DEADLINE', message: 'deadline' }, { retryable: false });

    // Scenario B2: Expired build deadline AFTER :app-started marks persisted app 'failed' (never stuck 'building').
    let clockDeadline = Date.now() + 200_000;
    const deadlineAfterStartInference: InferenceProvider = {
      model: 'test-phase4-b2',
      run: async () => {
        clockDeadline = Date.now() + 30_000;
        return reply(
          JSON.stringify({
            name: 'Deadline Guard App',
            description: 'Browse upcoming events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      },
      generate: async () => {
        throw new Error('codegen must not run once deadline reserve is reached');
      },
    };
    const workspaceB2 = env.createWorkspace({ inference: deadlineAfterStartInference });
    const microB2 = new MicroAppService(workspaceB2, {});
    const deadlineJob2 = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Deadline after start test',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'p4-deadline-b2',
    });
    const lease2 = env.ledger.claim(30_000, ['apps.build'])!;
    assert.equal(lease2.job.id, deadlineJob2.id);
    const ac2 = new AbortController();
    await assert.rejects(
      microB2.build(lease2.input, {
        lease: lease2,
        signal: ac2.signal,
        get deadlineAt() {
          return clockDeadline;
        },
        assertActive: () => {},
        checkpoint: (stage, val) => env.ledger.checkpoint(lease2, stage, val),
      }),
      (err: unknown) =>
        err instanceof JobExecutionError && err.code === 'APP_BUILD_DEADLINE' && err.retryable === false,
    );
    const persistedApps = (await workspaceB2.apps(env.owner)).apps;
    const failedApp = persistedApps.find(a => a.name === 'Deadline Guard App');
    assert.ok(failedApp, 'started app record exists');
    assert.equal(failedApp.status, 'failed', 'terminal deadline cleanup flips started app from building to failed');
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService marks a first build failed immediately on APP_ARTIFACT_TOO_LARGE without wallet rejection prefix and preserves existing previews on rebuild', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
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
        if (failTooLarge) {
          throw Object.assign(new Error(sizeMessage), { code: 'APP_ARTIFACT_TOO_LARGE', status: 422 });
        }
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-artifact-too-large',
    models: testInferenceModels(),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Oversized Events',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Events' }))),
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();

    // 1. First build fails immediately on attempt 1, transitions saved app building -> failed, and omits wallet prefix.
    const firstJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'first-oversized-build',
    );
    await until(env.ledger, env.owner, firstJob.id, 'failed');
    const doneFirst = env.ledger.get(env.owner, firstJob.id);
    assert.equal(buildCalls, 1, 'oversized build must not loop or retry');
    assert.equal(doneFirst.status, 'failed');
    assert.equal(doneFirst.attempts, 1);
    assert.equal(doneFirst.error?.code, 'APP_ARTIFACT_TOO_LARGE');
    assert.equal(doneFirst.error?.message, sizeMessage);
    assert.doesNotMatch(doneFirst.error?.message ?? '', /Your wallet did not accept this change/i);

    const listed = (await workspace.apps(env.owner)).apps;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.status, 'failed', 'first build failure must flip saved app from building to failed');
    const directRead = await workspace.microapps.getOwnerApp(env.owner, listed[0]!.appId);
    assert.equal(directRead?.status, 'failed');

    // 2. Rebuild of an existing preview app preserves preview status and prior version on APP_ARTIFACT_TOO_LARGE.
    failTooLarge = false;
    buildCalls = 0;
    const okJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'preview-base-build',
    );
    await until(env.ledger, env.owner, okJob.id, 'succeeded');
    const previewRes = env.ledger.get(env.owner, okJob.id).result as { app: { appId: string }; versionId: string };

    failTooLarge = true;
    buildCalls = 0;
    const rebuildJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId: previewRes.app.appId, modules: [EVENTS], writeModules: [], request: 'Make it bigger' },
      'oversized-rebuild',
    );
    await until(env.ledger, env.owner, rebuildJob.id, 'failed');
    const doneRebuild = env.ledger.get(env.owner, rebuildJob.id);
    assert.equal(buildCalls, 1);
    assert.equal(doneRebuild.attempts, 1);
    assert.equal(doneRebuild.error?.code, 'APP_ARTIFACT_TOO_LARGE');
    assert.doesNotMatch(doneRebuild.error?.message ?? '', /Your wallet did not accept this change/i);

    const preserved = await workspace.microapps.getOwnerApp(env.owner, previewRes.app.appId);
    assert.equal(preserved?.status, 'preview', 'failed rebuild must preserve prior preview status');
    assert.equal(preserved?.currentVersion, previewRes.versionId);
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService rejects returned failed verification summary (triggering repair) and enforces publish verification allowlist', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let buildCalls = 0;
  let genCount = 0;
  let publishCalls = 0;

  const env = await createMicroAppTestEnv({
    prefix: 'verify-allowlist',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'verify-allowlist-secret-min-32-by',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls += 1;
        const built = await fallback(req);
        if (buildCalls === 1) {
          // Return an artifact with status: 'failed' (without throwing) — verify-phase must reject and trigger repair.
          return {
            ...built,
            verification: {
              status: 'failed' as const,
              structuralPassed: false,
              requiredViews: [{ id: 'desktop-overview', completed: true }],
              timedOut: false,
            },
          };
        }
        return {
          ...built,
          verification: {
            status: 'verified' as const,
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
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-verify-allowlist',
    models: testInferenceModels(),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Verified Events',
          description: 'Browse upcoming events.',
          dataSources: [],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => {
      genCount += 1;
      return reply(
        JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: genCount === 1 ? 'Broken' : 'Verified' })),
      );
    },
  };

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      publishCalls += 1;
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: `dep-${publishCalls}`,
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const workspace = env.createWorkspace({ inference, publisher });
  try {
    workspace.start();

    // 1. Returned `{ status: 'failed', structuralPassed: false }` triggers source repair instead of persisting a broken preview.
    const buildJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: false },
      'failed-status-repair',
    );
    await until(env.ledger, env.owner, buildJob.id, 'succeeded');
    assert.equal(buildCalls, 2, 'failed verification summary must trigger a repair rebuild');
    assert.equal(genCount, 2, 'failed verification summary must invoke source repair generation');
    const buildRes = env.ledger.get(env.owner, buildJob.id).result as { app: { appId: string }; versionId: string };
    const { appId } = buildRes.app;
    const { versionId } = buildRes;

    // 2. Missing, malformed, or unrecognized verification in stored DWN appVersion is rejected by publish allowlist.
    const [storedVersion] = await workspace.microapps.versions(env.owner, appId);
    assert.ok(storedVersion);
    const { verification: _originalVerification, ...versionWithoutVerification } = storedVersion as unknown as Record<
      string,
      unknown
    >;
    for (const [label, payload] of [
      ['missing-verification', versionWithoutVerification],
      [
        'unrecognized-status',
        {
          ...versionWithoutVerification,
          verification: { status: 'workflow_unverified', structuralPassed: false, requiredViews: [], timedOut: false },
        },
      ],
      ['malformed-null', { ...versionWithoutVerification, verification: null }],
      ['malformed-empty-object', { ...versionWithoutVerification, verification: {} }],
    ] as const) {
      await workspace.capture.upsertModule(
        env.owner,
        APPS_PROTOCOL_URI,
        'appVersion',
        `${appId}:${versionId}`,
        payload,
        `tamper-${label}`,
      );
      const pubJob = workspace.submit(env.owner, 'apps.publish', { appId, versionId }, `publish-${label}`);
      await until(env.ledger, env.owner, pubJob.id, 'failed');
      const failedPub = env.ledger.get(env.owner, pubJob.id);
      assert.equal(failedPub.error?.code, 'APP_NOT_PUBLISHABLE', `${label}: must fail with APP_NOT_PUBLISHABLE`);
    }
    assert.equal(publishCalls, 0, 'publisher must never be invoked for malformed/unrecognized verification');

    // 3. Restoring valid complete verification allows publish to succeed.
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appId}:${versionId}`,
      storedVersion as unknown as Record<string, unknown>,
      'restore-valid-verification',
    );
    const okPub = workspace.submit(env.owner, 'apps.publish', { appId, versionId }, 'publish-valid');
    await until(env.ledger, env.owner, okPub.id, 'succeeded');
    assert.equal(publishCalls, 1);
  } finally {
    await env.cleanup();
  }
});
