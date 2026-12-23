import assert from 'node:assert/strict';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { BackgroundJobRunner, JobExecutionError } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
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
  const seenBuildPackages: any[] = [];
  const seenGenPrompts: any[] = [];
  const seenRepairPrompts: any[] = [];

  const env = await createMicroAppTestEnv({
    prefix: 'runtime-repair',
    approveModules: ['events'],
    secret: 'runtime-repair-test-secret-minimum-32-b',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls++;
        seenBuildPackages.push(req.package);
        if (buildCalls === 1) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "open-map-pins" failed: Expected at least 1 map marker.\n2. [RUNAWAY_FETCH_LOOP] photon.komoot.io requested 8 times.',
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
          verificationChecks: [
            {
              id: 'open-map-pins',
              description: 'Switch to Map view and verify event pins render',
              steps: [{ action: 'click', target: 'Map', role: 'tab' }],
              expect: [{ kind: 'map_markers', minCount: 1 }, { kind: 'no_alert_error' }],
            },
            {
              id: 'secret-leak-dropped',
              description: 'Should be dropped by credential filter',
              steps: [{ action: 'fill', target: 'Note', value: 'sk-ant-api03-secretvalue12345678901234567890' }],
              expect: [{ kind: 'no_alert_error' }],
            },
          ],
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
      seenGenPrompts.push(payload);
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
    assert.equal(
      seenGenPrompts[0].verificationChecks?.length,
      1,
      'Initial generation receives sanitized verificationChecks with leaked credentials stripped.',
    );
    assert.equal(seenGenPrompts[0].verificationChecks[0].id, 'open-map-pins');
    assert.equal(
      seenBuildPackages[0].verificationChecks?.length,
      1,
      'Build package carries planned verificationChecks to the builder.',
    );
    assert.equal(seenRepairPrompts.length, 1);
    assert.equal(
      seenRepairPrompts[0].verificationChecks?.length,
      1,
      'Repair prompt retains planned verificationChecks.',
    );
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[INTENT_CHECK_FAILED\]/);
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

test('MicroAppService runs multimodal visual QA on preview screenshots, self-heals once, caps visual repairs at 1, and records visualQa usage in build trace', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const samplePreviews = [
    {
      id: 'desktop-overview',
      caption: 'Desktop Overview',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('desktop-shot').toString('base64'),
    },
    {
      id: 'desktop-dark',
      caption: 'Dark Mode',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('dark-shot').toString('base64'),
    },
  ];

  let codeCalls = 0;
  let visualQaCalls = 0;
  let buildCalls = 0;
  const seenVisualQaModels: string[] = [];
  const seenVisualQaImageCounts: number[] = [];
  const seenRepairPrompts: any[] = [];

  const env = await createMicroAppTestEnv({
    prefix: 'visual-qa',
    approveModules: ['events'],
    secret: 'visual-qa-test-secret-minimum-32-bytes',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls++;
        const built = await fallback(req);
        return { ...built, previews: samplePreviews };
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-visual-qa-builder',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Board',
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
      if (input.purpose === 'app-visual-qa') {
        visualQaCalls++;
        seenVisualQaModels.push(input.modelOverride ?? '');
        seenVisualQaImageCounts.push(input.images?.length ?? 0);
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Dark mode buttons have unreadable contrast.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-dark',
                category: 'contrast',
                message: 'Primary button text is dark charcoal on a dark navy surface in dark mode.',
              },
            ],
          }),
          model: input.modelOverride || 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130, cost: 0.002 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      const payload = JSON.parse(input.prompt);
      if (payload.repairSource) {
        assert.equal(input.system, buildAppRepairInstructions({ needsMaps: false }));
        seenRepairPrompts.push(payload);
      }
      return reply(
        JSON.stringify(
          minimalAppSource(EVENTS, 'event', {
            heading: codeCalls === 1 ? 'Low Contrast' : 'High Contrast',
            css: codeCalls === 1 ? 'main{color:#111;background:#121}' : 'main{color:#f5f5f5;background:#121}',
          }),
        ),
      );
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'visual-qa-build-1');
    await until(env.ledger, env.owner, job.id, 'succeeded');

    assert.equal(buildCalls, 2, 'Visual QA blocking defect triggers one rebuild');
    assert.equal(codeCalls, 2, 'Generator ran initial pass + one visual repair pass');
    assert.equal(visualQaCalls, 1, 'MAX_VISUAL_REPAIRS caps visual QA retries at 1');
    assert.deepEqual(seenVisualQaModels, ['deepseek/deepseek-v4.1-flash-1214']);
    assert.deepEqual(seenVisualQaImageCounts, [2]);
    assert.equal(seenRepairPrompts.length, 1);
    assert.match(seenRepairPrompts[0].repairDiagnostics, /\[VISUAL_CONTRAST\] \(desktop-dark\)/);

    const traces = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'trace');
    const buildTrace = traces.find(row => row.data.traceId === job.id)?.data as any;
    assert.equal(buildTrace.codeAttempts?.length, 2);
    assert.equal(buildTrace.codeAttempts[0].buildCheck?.code, 'APP_VISUAL_QA_FAILED');
    assert.equal(buildTrace.codeAttempts[0].visualQa?.pass, false);
    assert.equal(buildTrace.codeAttempts[0].visualQa?.issues?.[0]?.category, 'contrast');
    assert.equal(buildTrace.codeAttempts[1].kind, 'source_repair');
    assert.equal(buildTrace.codeAttempts[1].buildCheck?.ok, true);
    // 10 (plan) + 10 (code 1) + 130 (visual QA) + 10 (code 2) = 160 total tokens
    assert.equal(buildTrace.usage?.totalTokens, 160);
    assert.equal(buildTrace.usage?.cost, 0.002);

    // Explicitly disabling visual QA (models.appVisualQa: null) skips screenshot critique completely.
    visualQaCalls = 0;
    const disabledInference: InferenceProvider = {
      ...inference,
      models: {
        chat: 'test-visual-qa-builder',
        catalog: 'test-visual-qa-builder',
        appPlanning: 'test-visual-qa-builder',
        appCode: 'test-visual-qa-builder',
        appVisualQa: null,
        webSearch: 'test-visual-qa-builder',
      },
    };
    const workspaceDisabled = env.createWorkspace({ inference: disabledInference });
    workspaceDisabled.start();
    const jobDisabled = workspaceDisabled.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'visual-qa-disabled-1',
    );
    await until(env.ledger, env.owner, jobDisabled.id, 'succeeded');
    assert.equal(visualQaCalls, 0, 'Disabled models.appVisualQa skips visual QA even when previews exist');
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService falls back to the last Playwright-verified artifact if visual polish breaks the build', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const samplePreviews = [
    {
      id: 'desktop-dark',
      caption: 'Dark Mode',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('dark-shot').toString('base64'),
    },
  ];

  let codeCalls = 0;
  let firstVersionId = '';
  const env = await createMicroAppTestEnv({
    prefix: 'visual-fallback',
    approveModules: ['events'],
    secret: 'visual-fallback-test-secret-32-bytes',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        const built = await fallback(req);
        if (!firstVersionId) firstVersionId = built.versionId;
        return { ...built, previews: samplePreviews };
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-visual-fallback',
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Safe',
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
      if (input.purpose === 'app-visual-qa') {
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Dark mode button contrast issue.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-dark',
                category: 'contrast',
                message: 'Low contrast button.',
              },
            ],
          }),
          model: 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
          finishReason: 'stop',
        };
      }
      codeCalls++;
      if (codeCalls === 1) {
        return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Working v1' })));
      }
      // Every visual repair attempt outputs broken TSX that fails compilation.
      return reply(
        JSON.stringify({
          tsx: `import React from 'react'; export default function App() { const x: number = "broken"; return <main>{x}</main>; }`,
          css: 'main{padding:16px}',
        }),
      );
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], writeModules: [] }, 'visual-fallback-1');
    await until(env.ledger, env.owner, job.id, 'succeeded');

    const result = env.ledger.get(env.owner, job.id).result as { versionId: string };
    assert.ok(firstVersionId);
    assert.equal(
      result.versionId,
      firstVersionId,
      'Must ship the original verified artifact rather than failing after broken visual polish',
    );
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService sends interactive: false in direct mode and falls back to structural verification when only planner INTENT_CHECK_FAILED persists', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let lastPlanUserMsg: Record<string, unknown> | undefined;
  let buildCalls = 0;
  let sawFallbackWithoutChecks = false;

  const env = await createMicroAppTestEnv({
    prefix: 'intent-fallback',
    approveModules: ['events'],
    secret: 'intent-fallback-test-secret-minimum-32',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        buildCalls++;
        if (req.package?.verificationChecks?.length) {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "impossible_fixture_click" failed: Step 1 (click "Nonexistent Demo Event") could not find a matching visible element.',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'workflow_unverified',
              structuralPassed: true,
              requiredViews: [
                { id: 'desktop-overview', completed: true },
                { id: 'mobile-overview', completed: true },
              ],
              requestedCheckIds: ['impossible_fixture_click'],
              executedCheckIds: ['impossible_fixture_click'],
              passedCheckIds: [],
              failedChecks: [
                {
                  id: 'impossible_fixture_click',
                  kind: 'target_not_found',
                  summary: 'Step 1 could not find Nonexistent Demo Event',
                },
              ],
              timedOut: false,
            },
          );
        }
        sawFallbackWithoutChecks = true;
        return fallback(req);
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-intent-fallback',
    run: async input => {
      const last = input.messages[input.messages.length - 1];
      lastPlanUserMsg = JSON.parse(String(last?.content ?? '{}'));
      return reply(
        JSON.stringify({
          name: 'Events Board',
          description: 'View upcoming events cleanly.',
          dataSources: [],
          verificationChecks: [
            {
              id: 'impossible_fixture_click',
              description: 'Click an invented fixture title',
              steps: [{ action: 'click', target: 'Nonexistent Demo Event', role: 'button' }],
              expect: [{ kind: 'dom_changed' }],
            },
          ],
          workflow: {
            outcome: 'View upcoming events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () => reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Events' }))),
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'intent-fallback-1',
    );
    await until(env.ledger, env.owner, job.id, 'succeeded');
    const done = env.ledger.get(env.owner, job.id);

    assert.equal(lastPlanUserMsg?.interactive, false, 'Direct mode explicitly sends interactive: false to planner');
    assert.equal(
      sawFallbackWithoutChecks,
      true,
      'Must retry once without planner intent checks when only target_not_found persisted',
    );
    assert.equal(buildCalls, 5, '4 full attempts (initial + 3 repairs) followed by 1 structural-only verification');
    const doneResult = done.result as any;
    assert.equal(doneResult?.verification?.status, 'workflow_unverified');
    assert.equal(
      doneResult?.publicationState,
      'held',
      'Automatic publication must be held when workflow checks could not be verified',
    );
    assert.equal(
      doneResult?.publicationRequested,
      false,
      'publicJob must not report publicationRequested=true when held',
    );
    assert.equal(
      env.ledger.list(env.owner, { kind: 'apps.publish' }).length,
      0,
      'No apps.publish child job may be enqueued while publication is held',
    );
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService enforces release rules: rejects broken Save, retries infra 503 without consuming repairs, recovers interrupted polish from checkpoint, and preserves v2 on delayed v1 publish', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  let mode: 'broken-save' | 'infra-503' | 'plan-overlimit' | 'delayed-publish' = 'broken-save';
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
        if (mode === 'broken-save') {
          throw new MicroAppBuildError(
            'The built app failed headless runtime verification in demo mode.\n1. [INTENT_CHECK_FAILED] Intent check "create-event-7-steps" failed: Expected text "Keynote" to appear (visible alert: "Missing required field").',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'failed',
              structuralPassed: true,
              requiredViews: [{ id: 'desktop-overview', completed: true }],
              requestedCheckIds: ['create-event-7-steps'],
              executedCheckIds: ['create-event-7-steps'],
              passedCheckIds: [],
              failedChecks: [
                { id: 'create-event-7-steps', kind: 'validation_error', summary: 'Missing required field' },
              ],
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
      appVisualQa: null,
    }),
    run: async () => {
      planAttemptCount += 1;
      if (mode === 'plan-overlimit' && planAttemptCount === 1) {
        return reply(
          JSON.stringify({
            name: 'Events Board',
            description: 'Manage upcoming events.',
            dataSources: [],
            verificationChecks: [
              {
                id: 'too-many-steps',
                description: 'Over-limit flow',
                steps: Array.from({ length: 11 }, (_, i) => ({
                  action: 'fill',
                  target: `Field ${i}`,
                  value: `Val ${i}`,
                })),
                expect: [{ kind: 'text_visible', text: 'Val 0' }],
              },
            ],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      const futureDay = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
      return reply(
        JSON.stringify({
          name: mode === 'delayed-publish' && planAttemptCount >= 2 ? 'Events Board v2' : 'Events Board',
          description: 'Manage upcoming events.',
          dataSources: [],
          verificationChecks:
            mode === 'delayed-publish'
              ? []
              : [
                  {
                    id: 'create-event-7-steps',
                    description: 'Create an event across 7 steps',
                    steps: [
                      { action: 'click', target: 'Add event', role: 'button' },
                      { action: 'fill', target: 'Title', value: 'Keynote' },
                      { action: 'fill', target: 'Start', value: futureDay },
                      { action: 'fill', target: 'End', value: futureDay },
                      { action: 'fill', target: 'Venue', value: 'Main Hall' },
                      { action: 'fill', target: 'Notes', value: 'Opening session' },
                      { action: 'click', target: 'Save', role: 'button' },
                    ],
                    expect: [{ kind: 'text_visible', text: 'Keynote' }, { kind: 'no_alert_error' }],
                  },
                ],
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

    // 1. Concrete broken Save (validation_error) must NEVER be downgraded to workflow_unverified.
    const brokenJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [], publish: true },
      'broken-save-1',
    );
    await until(env.ledger, env.owner, brokenJob.id, 'failed');
    const brokenDone = env.ledger.get(env.owner, brokenJob.id);
    assert.equal(brokenDone.error?.code, 'APP_BUILD_INVALID');
    assert.equal(
      env.ledger.list(env.owner, { kind: 'apps.publish' }).length,
      0,
      'Failed broken-save build must not enqueue publish',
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

    // 3. Over-limit verification check (11 steps) triggers bounded plan repair instead of truncating; 7-step check survives whole!
    mode = 'plan-overlimit';
    planAttemptCount = 0;
    const planJob = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [EVENTS], writeModules: [] },
      'plan-overlimit-1',
    );
    await until(env.ledger, env.owner, planJob.id, 'succeeded');
    assert.equal(planAttemptCount, 2, 'Over-limit check must trigger bounded plan correction');

    // 4. Delayed v1 publish finishing AFTER v2 build must preserve v2 as currentVersion and keep v1 as publishedVersion!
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

test('MicroAppService recovers the exact last genuinely verified candidate (versionId, digest, source) from durable checkpoint after interrupted visual polish', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const originalSource = minimalAppSource(EVENTS, 'event', { heading: 'Verified Original' });
  let genCalls = 0;
  let readCalls = 0;
  let originalArtifact: any;
  let runnerRef: BackgroundJobRunner | undefined;

  let polishInterrupted!: () => void;
  const polishInterruptedPromise = new Promise<void>(resolve => {
    polishInterrupted = resolve;
  });

  const env = await createMicroAppTestEnv({
    prefix: 'polish-checkpoint',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'polish-checkpoint-secret-minimum-32',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        const built = await fallback(req);
        const withPreview = {
          ...built,
          previews: [
            {
              id: 'desktop-overview',
              caption: 'Desktop',
              width: 1280,
              height: 800,
              viewport: 'desktop' as const,
              mimeType: 'image/jpeg' as const,
              data: Buffer.from('fakejpeg').toString('base64'),
            },
          ],
          verification: {
            status: 'verified' as const,
            structuralPassed: true,
            requiredViews: [
              { id: 'desktop-overview', completed: true },
              { id: 'mobile-overview', completed: true },
              { id: 'connect-screen', completed: true },
            ],
            requestedCheckIds: [],
            executedCheckIds: [],
            passedCheckIds: [],
            failedChecks: [],
            timedOut: false,
          },
        };
        if (!originalArtifact) originalArtifact = withPreview;
        return withPreview;
      }
      readCalls += 1;
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-polish-checkpoint',
    models: testInferenceModels({
      chat: 'test-chat',
      catalog: 'test-catalog',
      webSearch: 'test-search',
      appPlanning: 'test-planner',
      appCode: 'test-coder',
      appVisualQa: 'test-vision',
    }),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Board',
          description: 'View events.',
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
      if (input.purpose === 'app-visual-qa') {
        return reply(
          JSON.stringify({
            pass: false,
            summary: 'Button contrast too low.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-overview',
                category: 'contrast',
                message: 'Increase button contrast.',
              },
            ],
          }),
        );
      }
      genCalls += 1;
      if (genCalls === 1) return reply(JSON.stringify(originalSource));
      // On attempt 1 (genCalls === 2), simulate a real worker restart/interruption by aborting the runner mid-polish
      // after state.lastVerified has been persisted to SQLite.
      if (genCalls === 2) {
        polishInterrupted();
        if (runnerRef) void runnerRef.close();
        throw new JobExecutionError('WORKER_RESTARTED', 'Simulated interruption during polish', true);
      }
      // On attempt 2 (fresh worker with NO in-memory lastVerified), polish generation fails so recovery MUST read
      // state.lastVerified from the SQLite checkpoint!
      throw new Error('Transient polish provider failure after restart');
    },
  };

  runnerRef = env.runner;
  const workspace = env.createWorkspace({ inference });
  const runner2 = new BackgroundJobRunner(env.ledger, { pollMs: 10 });
  try {
    workspace.start();
    const job = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Build your app',
      input: { modules: [EVENTS], writeModules: [] },
      idempotencyKey: 'polish-checkpoint-1',
      maxAttempts: 2,
    });
    env.runner.tick();
    // Wait until attempt 1 persists the polishing_app_visuals checkpoint and runner1 requeues on close().
    await polishInterruptedPromise;
    await env.runner.close();
    const interrupted = env.ledger.get(env.owner, job.id);
    assert.equal(interrupted.status, 'queued', 'Interrupted worker shutdown must requeue the job cleanly');
    assert.equal(
      interrupted.stage,
      'interrupted',
      'Interrupted worker shutdown records interrupted stage while preserving durable checkpoint',
    );
    assert.equal(interrupted.progress?.visualRepairs, 1);

    // Start a brand-new worker runner (empty in-memory state) to resume the interrupted job!
    const coordinator2 = { ...env.coordinator, jobRunner: runner2 } as unknown as CloudCoordinator;
    const workspace2 = new BackgroundWorkspace(coordinator2, { inference });
    workspace2.start();
    runner2.tick();
    await until(env.ledger, env.owner, job.id, 'succeeded');
    const done = env.ledger.get(env.owner, job.id);
    const doneResult = done.result as any;
    assert.equal(
      readCalls,
      1,
      'Resumed worker must reload verified artifact from durable checkpoint rather than rebuilding',
    );
    assert.equal(doneResult.versionId, originalArtifact.versionId, 'Must recover the exact verified versionId');
    const versions = await workspace2.microapps.versions(env.owner, doneResult.app.appId);
    const saved = versions.find(v => v.versionId === doneResult.versionId);
    assert.equal(saved?.artifactDigest, originalArtifact.digest, 'Must recover the exact verified digest');
    assert.equal(saved?.source.tsx, originalSource.tsx, 'Must recover the exact verified source');
    assert.equal(saved?.verification?.status, 'verified', 'Must preserve verified status from durable checkpoint');
    assert.equal(
      saved?.verification?.visualQaStatus,
      'failed',
      'Must preserve visualQaStatus: failed from durable checkpoint',
    );
  } finally {
    await runner2.close();
    await env.cleanup();
  }
});

test('MicroAppService preserves held verdict across interrupted appVersion/app writes, enforces owner review vs MCP hold, and keeps fallback 503 as infra', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const validSource = minimalAppSource(EVENTS, 'event', { heading: 'Events' });
  let failVersionWriteOnce = true;
  let failAppWriteOnce = false;
  let failStructuralFallback503 = false;
  let publisherCalls = 0;

  const env = await createMicroAppTestEnv({
    prefix: 'held-retry',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'held-retry-secret-minimum-32-bytes',
    executeBackgroundData: async (_owner, op, opts, fallback) => {
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'appVersion' &&
        failVersionWriteOnce
      ) {
        failVersionWriteOnce = false;
        throw new Error('Simulated transient DWN failure on appVersion write');
      }
      if (
        op.operation === 'commit' &&
        op.module === APPS_PROTOCOL_URI &&
        op.path === 'app' &&
        op.operationId?.endsWith(':app-ready') &&
        failAppWriteOnce
      ) {
        failAppWriteOnce = false;
        throw new Error('Simulated transient DWN failure on app-ready write');
      }
      return fallback(op, opts?.assertActive);
    },
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        if (req.package?.verificationChecks?.length) {
          throw new MicroAppBuildError(
            '1. [INTENT_CHECK_FAILED] Intent check "missing-add-btn" failed: Could not find button "Missing Add".',
            'APP_RUNTIME_INVALID',
            422,
            {
              status: 'workflow_unverified',
              structuralPassed: true,
              requiredViews: [
                { id: 'desktop-overview', completed: true },
                { id: 'mobile-overview', completed: true },
                { id: 'connect-screen', completed: true },
              ],
              requestedCheckIds: ['missing-add-btn'],
              executedCheckIds: ['missing-add-btn'],
              passedCheckIds: [],
              failedChecks: [
                { id: 'missing-add-btn', kind: 'target_not_found', summary: 'Could not find button "Missing Add".' },
              ],
              timedOut: false,
            },
          );
        }
        if (failStructuralFallback503) {
          throw new MicroAppBuildError('Remote builder 503 during structural fallback', 'APP_BUILDER_UNAVAILABLE', 503);
        }
        // Structural-only build returns disk artifact with status: 'verified' & requestedCheckIds: []
        const built = await fallback(req);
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
            requestedCheckIds: [],
            executedCheckIds: [],
            passedCheckIds: [],
            failedChecks: [],
            timedOut: false,
          },
        };
      }
      return fallback(req);
    },
  });

  const inference: InferenceProvider = {
    model: 'test-held-retry',
    models: testInferenceModels(),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Events Hold Test',
          description: 'Events app.',
          dataSources: [],
          verificationChecks: [
            {
              id: 'missing-add-btn',
              description: 'Click missing button',
              steps: [{ action: 'click', target: 'Missing Add', role: 'button' }],
              expect: [{ kind: 'text_visible', text: 'Added' }],
            },
          ],
          workflow: {
            outcome: 'View events.',
            interactions: [
              { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
            ],
          },
        }),
      ),
    generate: async () => reply(JSON.stringify(validSource)),
  };

  const publisher = {
    configured: true,
    publish: async (_owner: string, artifact: any) => {
      publisherCalls += 1;
      return {
        url: `https://${artifact.appId}.on.briand.app`,
        deploymentId: 'dep-1',
        publishedAt: new Date().toISOString(),
      };
    },
  };

  const wsOptions = {
    inference,
    publisher,
    connectorAccess: {
      connectorModuleAccess: () => ({ name: 'Test MCP', read: true, write: true, delete: false }),
      approveConnectorModules: () => {},
    },
  };
  let workspace = env.createWorkspace(wsOptions);
  try {
    workspace.start();

    // 1. Interrupt on first appVersion write after structural fallback -> reopen ledger and resume!
    const job1 = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Build and publish',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-interrupt-version-1',
      maxAttempts: 1,
      origin: {
        channel: 'mcp',
        actorId: 'actor-1',
        grantGeneration: 1,
        grantedScopes: ['apps:manage', 'apps:publish'],
      },
    });
    env.runner.tick();
    await until(env.ledger, env.owner, job1.id, 'failed');

    // Reopen ledger + fresh worker runner and resume the interrupted job
    await env.reopenLedger();
    workspace = env.createWorkspace(wsOptions);
    workspace.start();
    env.ledger.resume(env.owner, job1.id);
    env.runner.tick();
    await until(env.ledger, env.owner, job1.id, 'succeeded');

    const done1 = env.ledger.get(env.owner, job1.id);
    const res1 = done1.result as any;
    assert.equal(
      res1.verification?.status,
      'workflow_unverified',
      'Resumed build MUST retain workflow_unverified instead of upgrading from disk structural artifact',
    );
    assert.equal(res1.publicationState, 'held');
    assert.equal(res1.publicationRequested, false);
    assert.equal(
      env.ledger.list(env.owner, { kind: 'apps.publish' }).length,
      0,
      'Must enqueue zero publish follow-ups',
    );
    assert.equal(publisherCalls, 0, 'Must call publisher zero times');

    // 2. Interrupt AFTER appVersion write and BEFORE app-ready update -> still stays held on resume!
    failVersionWriteOnce = false;
    failAppWriteOnce = true;
    const job2 = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Build and publish 2',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-interrupt-app-2',
      maxAttempts: 1,
    });
    env.runner.tick();
    await until(env.ledger, env.owner, job2.id, 'failed');
    env.ledger.resume(env.owner, job2.id);
    env.runner.tick();
    await until(env.ledger, env.owner, job2.id, 'succeeded');
    const done2 = env.ledger.get(env.owner, job2.id);
    assert.equal((done2.result as any).verification?.status, 'workflow_unverified');
    assert.equal((done2.result as any).publicationState, 'held');
    assert.equal((done2.result as any).publicationRequested, false);
    assert.equal(publisherCalls, 0);

    // 3. Unified manual/MCP release gate on held version:
    //    - ordinary owner publish without review confirmation fails with APP_VERIFICATION_REVIEW_REQUIRED
    const heldAppId = res1.app.appId as string;
    const heldVersionId = res1.versionId as string;
    const unconfirmedPub = workspace.submit(
      env.owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId },
      'pub-no-ack',
    );
    await until(env.ledger, env.owner, unconfirmedPub.id, 'failed');
    assert.equal(env.ledger.get(env.owner, unconfirmedPub.id).error?.code, 'APP_VERIFICATION_REVIEW_REQUIRED');
    assert.equal(publisherCalls, 0);

    //    - wrong version confirmation fails with APP_VERIFICATION_REVIEW_REQUIRED
    const wrongAckPub = workspace.submit(
      env.owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId, acknowledgeUnverifiedVersionId: `v-${'0'.repeat(40)}` },
      'pub-wrong-ack',
    );
    await until(env.ledger, env.owner, wrongAckPub.id, 'failed');
    assert.equal(env.ledger.get(env.owner, wrongAckPub.id).error?.code, 'APP_VERIFICATION_REVIEW_REQUIRED');
    assert.equal(publisherCalls, 0);

    //    - MCP connector publish fails with APP_VERIFICATION_HELD (cannot bypass hold)
    const mcpPub = workspace.submit(
      env.owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId },
      'pub-mcp-held',
      { channel: 'mcp', actorId: 'actor-1', grantGeneration: 1, grantedScopes: ['apps:manage', 'apps:publish'] },
    );
    await until(env.ledger, env.owner, mcpPub.id, 'failed');
    assert.equal(env.ledger.get(env.owner, mcpPub.id).error?.code, 'APP_VERIFICATION_HELD');
    assert.equal(publisherCalls, 0);

    //    - deliberate owner review confirmation tied to exact versionId succeeds!
    const confirmedPub = workspace.submit(
      env.owner,
      'apps.publish',
      { appId: heldAppId, versionId: heldVersionId, acknowledgeUnverifiedVersionId: heldVersionId },
      'pub-confirmed',
    );
    await until(env.ledger, env.owner, confirmedPub.id, 'succeeded');
    assert.equal(publisherCalls, 1);

    // 4. Finding 12: 503 during structural fallback stays APP_BUILDER_UNAVAILABLE (not APP_BUILD_INVALID source exhaustion)
    failStructuralFallback503 = true;
    const job3 = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Fallback 503',
      input: { modules: [EVENTS], writeModules: [], publish: true },
      idempotencyKey: 'held-fallback-503',
      maxAttempts: 1,
    });
    env.runner.tick();
    await until(env.ledger, env.owner, job3.id, 'failed');
    assert.equal(env.ledger.get(env.owner, job3.id).error?.code, 'APP_BUILDER_UNAVAILABLE');
    assert.equal(env.ledger.get(env.owner, job3.id).progress?.verification?.status, 'unavailable');
  } finally {
    await env.cleanup();
  }
});

test('Phase 4 separate attempt counters, escalation schedule (medium->high, truncation->low), visual polish isolation, and 720s build deadline budgeting', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const validTsx = minimalAppTsx(EVENTS, 'event', { heading: 'Events' });
  const brokenTsx = `import React from 'react'; export default function App() { return <main>{missingSymbol}</main>; }`;
  const samplePreviews = [
    {
      id: 'desktop-overview',
      caption: 'Desktop',
      mimeType: 'image/jpeg' as const,
      width: 1280,
      height: 800,
      viewport: 'desktop' as const,
      data: Buffer.from('shot').toString('base64'),
    },
  ];

  const env = await createMicroAppTestEnv({
    prefix: 'phase4',
    approveModules: ['events'],
    secret: 'phase4-test-secret-minimum-32-bytes!!',
    appArtifact: async (_owner, req, _signal, fallback) => {
      if (req.operation === 'build') {
        const built = await fallback(req);
        return { ...built, previews: samplePreviews };
      }
      return fallback(req);
    },
  });

  // Scenario A: Escalation + Truncation Precedence + Visual Polish Isolation
  // Attempt 1 (initial): medium / 48000 -> broken TSX -> sourceRepairs becomes 1
  // Attempt 2 (1st source repair): medium / 48000 -> broken TSX -> sourceRepairs becomes 2
  // Attempt 3 (2nd source repair): high / 64000 -> truncated (finishReason='length') -> formatRepairs becomes 1, lastCodeTruncated=true
  // Attempt 4 (truncation retry): low / 48000 (precedence!) -> valid TSX -> compiles!
  // Visual QA fails -> visualRepairs becomes 1, sourceRepairs stays 2!
  // Attempt 5 (visual polish): medium / 48000 (NOT high, because visual polish is isolated!) -> valid TSX -> succeeds!
  const recordedCodeCalls: Array<{ reasoningEffort?: string; maxTokens?: number; timeoutMs?: number }> = [];
  let codeAttemptIdx = 0;
  let vqaTriggered = false;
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
      if (input.purpose === 'app-visual-qa') {
        vqaTriggered = true;
        return {
          content: JSON.stringify({
            pass: false,
            summary: 'Fix header contrast.',
            issues: [
              {
                severity: 'blocking',
                screenshotId: 'desktop-overview',
                category: 'contrast',
                message: 'Low header contrast.',
              },
            ],
          }),
          model: 'deepseek/deepseek-v4.1-flash-1214',
          reasoningDetails: [],
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
          finishReason: 'stop',
        };
      }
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
    assert.equal(vqaTriggered, true, 'visual QA runs even after 2 source repairs');
    assert.equal(recordedCodeCalls.length, 5);
    assert.deepEqual(
      recordedCodeCalls.map(c => [c.reasoningEffort, c.maxTokens]),
      [
        ['medium', 48_000], // initial
        ['medium', 48_000], // 1st source repair
        ['high', 64_000], // 2nd source repair
        ['low', 48_000], // truncation retry takes precedence over 2nd+ source repair
        ['medium', 48_000], // visual polish stays at medium/48k, never escalates to high
      ],
    );
    for (const c of recordedCodeCalls) {
      assert.ok(
        typeof c.timeoutMs === 'number' && c.timeoutMs > 0 && c.timeoutMs <= 240_000,
        'bounded timeoutMs passed to codegen',
      );
    }
    const jobSummary = env.ledger.get(env.owner, jobA.id);
    assert.equal(
      jobSummary.progress?.repairs,
      2,
      'sourceRepairs stays 2 (visual polish did not inflate sourceRepairs)',
    );
    assert.equal(jobSummary.progress?.visualRepairs, 1);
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
        // After planning succeeds, advance deadline inside the 90s finalize reserve so codegen stops cleanly.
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
