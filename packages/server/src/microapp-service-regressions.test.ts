import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { findModule } from '@briand/shared/module-directory';
import type { PersonalApp } from '@briand/shared/personal-apps';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import type { InferenceProvider } from './inference.js';
import { detectAppPromptCapabilities, planningModule, validateAppWorkflow } from './microapp-planning.js';
import { MicroAppService } from './microapps/index.js';
import { resolveBuildAccess } from './microapps/permissions.js';
import {
  createMicroAppTestEnv,
  createMockR2Publisher,
  minimalAppSource,
  minimalAppTsx,
  parsePlanningPayload,
  reply,
  testInferenceModels,
  until,
} from './test-support/microapp-test-harness.js';

test('PR #23 regressions: delete-only revisions, implicit files/v1 diff, singular question guards, literal fetch() detection, and hard-timeout verification cleanup', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const RECEIPTS = findModule('receipts')!.bundle.definition.module;
  const FILES = 'https://enbox.id/modules/files/v1';

  // 1) P2 #5: detectAppPromptCapabilities matches literal-URL fetch('...'), fetch("..."), and fetch(`...`).
  for (const snippet of [
    `fetch('https://api.frankfurter.dev/v1/latest')`,
    `fetch("https://api.open-meteo.com/v1/forecast")`,
    'fetch(`https://api.coinbase.com/v2/prices/BTC-USD/spot`)',
  ]) {
    const caps = detectAppPromptCapabilities({
      request: 'Tweak spacing.',
      moduleUris: [EVENTS],
      previousSource: { tsx: `export default function App(){ void ${snippet}; return null; }`, css: '' },
      stage: 'generation',
    });
    assert.equal(caps.needsExternalData, true, `must detect retained external fetch for ${snippet}`);
  }

  // 2) P1 #4: planningModule + validateAppWorkflow enforce delete-only bindings without promoting to write.
  const eventsEntry = findModule('events')!;
  const deleteOnlyPlanMod = planningModule(
    eventsEntry,
    { module: EVENTS, fingerprint: 'fp', paths: ['event'], permissions: ['read', 'delete'] },
    false,
    true,
  );
  assert.equal(deleteOnlyPlanMod.mayRequestWrite, false);
  assert.equal(deleteOnlyPlanMod.mayRequestDelete, true);
  assert.deepEqual(deleteOnlyPlanMod.paths[0].operations, ['read', 'delete']);
  assert.throws(
    () =>
      validateAppWorkflow(
        {
          outcome: 'Create events.',
          interactions: [{ description: 'Add event.', uses: [{ module: EVENTS, path: 'event', operation: 'create' }] }],
        },
        [deleteOnlyPlanMod],
      ),
    /Write operations are not available/,
  );
  const validDeleteWorkflow = validateAppWorkflow(
    {
      outcome: 'Clean up old events.',
      interactions: [
        { description: 'Delete stale event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
      ],
    },
    [deleteOnlyPlanMod],
  );
  assert.equal(validDeleteWorkflow.interactions[0].uses[0].operation, 'delete');

  // 3) End-to-end MicroAppService checks for P1 #4, P2 #2, P2 #3, P2 #4:
  let hangVerificationOnSignal = false;
  let onVerificationEntered: (() => void) | undefined;
  const env = await createMicroAppTestEnv({
    prefix: 'pr23-apps',
    approveModules: ['events', 'receipts'],
    secret: 'pr23-apps-regression-secret-32-bytes!',
    appArtifact: async (_owner, req, signal, fallback) => {
      if (req.operation === 'build' && hangVerificationOnSignal) {
        onVerificationEntered?.();
        return await new Promise<AppArtifact>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      return fallback(req);
    },
  });

  const validEventsDeleteTsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const col=app.collection('${EVENTS}','event');const{records}=useStore(col);return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.map(r=><button key={r.record.id} type="button" onClick={()=>void col.delete.run(r.record.id)}>Remove</button>)}</main>}`;
  const validEventsReadTsx = minimalAppTsx(EVENTS, 'event');
  const validReceiptsTsx = minimalAppTsx(RECEIPTS, 'receipt');

  let phase:
    | 'delete_only_init'
    | 'delete_only_revise'
    | 'receipts_init'
    | 'receipts_revise'
    | 'singular_direct'
    | 'singular_omitted'
    | 'singular_repeat'
    | 'verify_timeout' = 'delete_only_init';
  let observedDeleteRevisePlanPayload: any;
  let observedReceiptsRevisePreviousApp: any;
  let singularDirectCalls = 0;
  let singularOmittedCalls = 0;
  let singularRepeatCalls = 0;

  const inference: InferenceProvider = {
    model: 'test-pr23-apps',
    run: async input => {
      const payload = parsePlanningPayload(input.messages);
      if (phase === 'delete_only_init') {
        return reply(
          JSON.stringify({
            name: 'Event Cleaner',
            description: 'Delete stale events.',
            dataSources: [],
            workflow: {
              outcome: 'Delete stale events.',
              interactions: [
                { description: 'Delete event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'delete_only_revise') {
        observedDeleteRevisePlanPayload = payload;
        return reply(
          JSON.stringify({
            name: 'Event Cleaner',
            description: 'Delete stale events with dark theme.',
            dataSources: [],
            workflow: {
              outcome: 'Delete stale events.',
              interactions: [
                { description: 'Delete event.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'receipts_init') {
        return reply(
          JSON.stringify({
            name: 'Receipt Vault',
            description: 'Browse receipts.',
            dataSources: [],
            workflow: {
              outcome: 'Browse receipts.',
              interactions: [
                { description: 'List receipts.', uses: [{ module: RECEIPTS, path: 'receipt', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'receipts_revise') {
        observedReceiptsRevisePreviousApp = payload.previousApp;
        return reply(
          JSON.stringify({
            name: 'Receipt Vault',
            description: 'Browse receipts in green theme.',
            dataSources: [],
            workflow: {
              outcome: 'Browse receipts.',
              interactions: [
                { description: 'List receipts.', uses: [{ module: RECEIPTS, path: 'receipt', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_direct') {
        singularDirectCalls++;
        if (singularDirectCalls === 1) {
          return reply(JSON.stringify({ question: 'Board or list?' }));
        }
        return reply(
          JSON.stringify({
            name: 'Direct Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_omitted') {
        singularOmittedCalls++;
        if (singularOmittedCalls === 1) {
          // Exact same singular question response as singular_direct, used to verify the
          // intentional interactive: false vs omitted (undefined) contract side by side.
          return reply(JSON.stringify({ question: 'Board or list?' }));
        }
        return reply(
          JSON.stringify({
            name: 'Omitted Interactive Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      if (phase === 'singular_repeat') {
        singularRepeatCalls++;
        if (singularRepeatCalls <= 2) {
          return reply(
            JSON.stringify({ question: singularRepeatCalls === 1 ? 'First question?' : 'Second loop question?' }),
          );
        }
        return reply(
          JSON.stringify({
            name: 'Answered Events',
            description: 'View events.',
            dataSources: [],
            workflow: {
              outcome: 'View events.',
              interactions: [
                { description: 'List events.', uses: [{ module: EVENTS, path: 'event', operation: 'read' }] },
              ],
            },
          }),
        );
      }
      return reply(
        JSON.stringify({
          name: 'Slow Verify App',
          description: 'View events.',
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
    generate: async input => {
      const isReceipts = input.prompt.includes(RECEIPTS);
      const isDeletePhase = phase === 'delete_only_init' || phase === 'delete_only_revise';
      return reply(
        JSON.stringify({
          tsx: isReceipts ? validReceiptsTsx : isDeletePhase ? validEventsDeleteTsx : validEventsReadTsx,
          css: 'main{padding:16px}',
        }),
      );
    },
  };

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();

    // P1 #4: Existing delete-only app revised with "Keep current access" (writeModules omitted)
    // stays strictly ['read', 'delete'] and NEVER becomes writable!
    phase = 'delete_only_init';
    const delInit = workspace.submit(env.owner, 'apps.build', { modules: [EVENTS], publish: false }, 'pr23-del-init');
    await until(env.ledger, env.owner, delInit.id, 'succeeded');
    const delApp = (env.ledger.get(env.owner, delInit.id).result as { app: PersonalApp }).app;
    assert.deepEqual(delApp.manifest.bindings[0].permissions, ['read', 'delete']);

    phase = 'delete_only_revise';
    const delRev = workspace.submit(
      env.owner,
      'apps.build',
      {
        appId: delApp.appId,
        modules: [EVENTS],
        request: 'Switch to a darker color palette.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-del-rev',
    );
    await until(env.ledger, env.owner, delRev.id, 'succeeded');
    assert.equal(
      observedDeleteRevisePlanPayload.modules[0].mayRequestWrite,
      false,
      'delete-only binding must keep mayRequestWrite=false on Keep current access revision',
    );
    assert.equal(
      observedDeleteRevisePlanPayload.modules[0].mayRequestDelete,
      true,
      'delete-only binding preserves mayRequestDelete=true',
    );
    assert.deepEqual(observedDeleteRevisePlanPayload.modules[0].paths[0].operations, ['read', 'delete']);
    const revisedDelApp = (env.ledger.get(env.owner, delRev.id).result as { app: PersonalApp }).app;
    assert.deepEqual(
      revisedDelApp.manifest.bindings[0].permissions,
      ['read', 'delete'],
      'manifest binding must remain strictly read+delete (no write promotion)',
    );

    // P2 #4: Styling-only revision of Receipts app (with auto-attached files/v1) never reports files/v1 as removed.
    phase = 'receipts_init';
    const recInit = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [RECEIPTS], writeModules: [], publish: false },
      'pr23-rec-init',
    );
    await until(env.ledger, env.owner, recInit.id, 'succeeded');
    const recApp = (env.ledger.get(env.owner, recInit.id).result as { app: PersonalApp }).app;
    assert.ok(
      recApp.manifest.bindings.some(b => b.module === FILES),
      'initial Receipts build auto-attached files/v1',
    );

    phase = 'receipts_revise';
    const recRev = workspace.submit(
      env.owner,
      'apps.build',
      {
        appId: recApp.appId,
        modules: [RECEIPTS],
        request: 'Use a green accent color.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-rec-rev',
    );
    await until(env.ledger, env.owner, recRev.id, 'succeeded');
    assert.equal(
      observedReceiptsRevisePreviousApp?.removedModules,
      undefined,
      'implicit files/v1 dependency must not be listed in removedModules',
    );

    // P2 #3a (paired): Compare the exact same singular { question: "Board or list?" } response
    // under interactive: false (rejected -> replans directly) vs interactive omitted (pauses once -> builds after answer).
    phase = 'singular_direct';
    const dirJob = workspace.submit(
      env.owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Show my events.',
        interactive: false,
        publish: false,
      },
      'pr23-singular-direct',
    );
    await until(env.ledger, env.owner, dirJob.id, 'succeeded');
    assert.equal(singularDirectCalls, 2, 'interactive: false rejected singular question and replanned without pausing');

    phase = 'singular_omitted';
    const omittedJob = workspace.submit(
      env.owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Show my events.',
        publish: false,
      },
      'pr23-singular-omitted',
    );
    await until(env.ledger, env.owner, omittedJob.id, 'waiting_review');
    const omittedWait = env.ledger.get(env.owner, omittedJob.id).result as { question?: string };
    assert.equal(
      omittedWait?.question,
      'Board or list?',
      'omitted interactive intentionally allows a single blocking singular question',
    );
    env.ledger.answer(env.owner, omittedJob.id, 'Board', false);
    env.runner.tick();
    await until(env.ledger, env.owner, omittedJob.id, 'succeeded');
    assert.equal(singularOmittedCalls, 2, 'omitted interactive resumes cleanly after the single question is answered');

    // P2 #3b: After the user answers once, a repeated singular { question } is rejected instead of looping.
    phase = 'singular_repeat';
    const repJob = workspace.submit(
      env.owner,
      'apps.build',
      {
        modules: [EVENTS],
        writeModules: [],
        request: 'Organize events.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-singular-repeat',
    );
    await until(env.ledger, env.owner, repJob.id, 'waiting_review');
    env.ledger.answer(env.owner, repJob.id, 'Use a timeline.', false);
    env.runner.tick();
    await until(env.ledger, env.owner, repJob.id, 'succeeded');
    assert.equal(
      singularRepeatCalls,
      3,
      'repeated singular question after clarification was rejected and replanned instead of pausing a second time',
    );

    // P2 #2: Hard deadline abort DURING verification on final attempt still flips persisted app from 'building' to 'failed'.
    phase = 'verify_timeout';
    hangVerificationOnSignal = true;
    const micro = new MicroAppService(workspace, {});
    const vtJob = env.ledger.enqueue({
      ownerDid: env.owner,
      kind: 'apps.build',
      title: 'Hard verify timeout',
      input: { modules: [EVENTS], writeModules: [], publish: false },
      idempotencyKey: 'pr23-hard-verify-timeout',
      maxAttempts: 1,
    });
    const vtLease = env.ledger.claim(30_000, ['apps.build'])!;
    assert.equal(vtLease.job.id, vtJob.id);
    const hardDeadlineController = new AbortController();
    const hardCancelController = new AbortController();
    let deadlineReached = false;
    let dynamicDeadlineAt = Date.now() + 600_000;
    onVerificationEntered = () => {
      setTimeout(() => {
        deadlineReached = true;
        dynamicDeadlineAt = Date.now() - 1;
        hardDeadlineController.abort(new DOMException('Timeout', 'TimeoutError'));
      }, 10);
    };
    await assert.rejects(
      micro.build(vtLease.input, {
        lease: vtLease,
        signal: hardDeadlineController.signal,
        get deadlineAt() {
          return dynamicDeadlineAt;
        },
        deadlineExceeded: () => deadlineReached && !hardCancelController.signal.aborted,
        cleanupSignal: hardCancelController.signal,
        assertLeaseActive: () => env.ledger.assertLease(vtLease),
        cleanupCheckpoint: (stage, val) => env.ledger.checkpoint(vtLease, stage, val),
        assertActive: () => {
          hardDeadlineController.signal.throwIfAborted();
          env.ledger.assertLease(vtLease);
        },
        checkpoint: (stage, val) => {
          hardDeadlineController.signal.throwIfAborted();
          env.ledger.checkpoint(vtLease, stage, val);
        },
      }),
    );
    env.ledger.fail(vtLease, { code: 'JOB_TIMED_OUT', message: 'timeout' }, { retryable: false });
    const appsAfterHardTimeout = (await workspace.apps(env.owner)).apps;
    const timedOutApp = appsAfterHardTimeout.find(a => a.name === 'Slow Verify App');
    assert.ok(timedOutApp, 'started app record exists after hard verification timeout');
    assert.equal(
      timedOutApp.status,
      'failed',
      'hard timeout during verification must flip draft from building to failed',
    );

    // P1 follow-up: "Keep current access" does NOT expand a read-only parent collection, and
    // "Allow edits on added" (writeModules: [...existingWrites, ...added]) preserves existing
    // read-only AND delete-only collections while making only newly added collections writable!
    hangVerificationOnSignal = false;
    const ACCOUNTS = findModule('financial-accounts')!.bundle.definition.module;
    const HOLDINGS = findModule('investment-holdings')!.bundle.definition.module;
    const PLACES = findModule('places')!.bundle.definition.module;
    await env.f.approveModule(findModule('financial-accounts')!.bundle);
    await env.f.approveModule(findModule('investment-holdings')!.bundle);
    await env.f.approveModule(findModule('places')!.bundle);

    // Seed an existing app with read-only parent ACCOUNTS + writable child HOLDINGS + delete-only EVENTS.
    const seededAppId = 'app-perm-rev-123456';
    const seededApp: PersonalApp = {
      schemaVersion: 1,
      appId: seededAppId,
      name: 'Portfolio Cleaner',
      description: 'Read accounts, update holdings, delete stale events.',
      status: 'preview',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      manifest: {
        schemaVersion: 1,
        appId: seededAppId,
        name: 'Portfolio Cleaner',
        description: 'Read accounts, update holdings, delete stale events.',
        runtimeVersion: 1,
        bindings: [
          { module: ACCOUNTS, fingerprint: 'seed-acc', paths: ['account'], permissions: ['read'] },
          { module: HOLDINGS, fingerprint: 'seed-hold', paths: ['account/position'], permissions: ['read', 'write'] },
          { module: EVENTS, fingerprint: 'seed-ev', paths: ['event'], permissions: ['read', 'delete'] },
        ],
        dataSources: [],
      },
    };
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'seed-perm-app',
    );

    const observedPermPayloads: Array<any> = [];
    const permInference: InferenceProvider = {
      model: 'test-perm-rev',
      run: async input => {
        const p = parsePlanningPayload(input.messages);
        observedPermPayloads.push(p);
        const mods = p.modules.map((m: { module: string }) => m.module);
        return reply(
          JSON.stringify({
            name: 'Portfolio Cleaner',
            description: 'Updated.',
            dataSources: [],
            workflow: {
              outcome: 'Browse accounts and manage holdings.',
              interactions: [
                { description: 'Read accounts.', uses: [{ module: ACCOUNTS, path: 'account', operation: 'read' }] },
                {
                  description: 'Update holdings.',
                  uses: [{ module: HOLDINGS, path: 'account/position', operation: 'update' }],
                },
                { description: 'Delete stale events.', uses: [{ module: EVENTS, path: 'event', operation: 'delete' }] },
                ...(mods.includes(PLACES)
                  ? [{ description: 'Add places.', uses: [{ module: PLACES, path: 'place', operation: 'create' }] }]
                  : []),
              ],
            },
          }),
        );
      },
      generate: async input => {
        const hasPlaces = JSON.parse(input.prompt).manifest.bindings.some(
          (b: { module: string }) => b.module === PLACES,
        );
        const tsx = `import React from 'react';import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const acc=useStore(app.collection('${ACCOUNTS}','account'));const holdFamily=app.collection('${HOLDINGS}','account/position');const holdCol=holdFamily.within(acc.records[0]?.record.contextId??'c');const holds=useStore(holdCol);const evCol=app.collection('${EVENTS}','event');const evs=useStore(evCol);${hasPlaces ? `const plCol=app.collection('${PLACES}','place');const pls=useStore(plCol);` : ''}return <main>{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{holds.records.length}{evs.records.length}${hasPlaces ? '{pls.records.length}' : ''}<button onClick={()=>void holdCol.patch.run({id:'1',patch:{quantity:'2'}})}>Upd</button><button onClick={()=>void evCol.delete.run('1')}>Del</button>${hasPlaces ? `<button onClick={()=>void plCol.create.run({name:'Spot'})}>Add</button>` : ''}</main>}`;
        return reply(JSON.stringify({ tsx, css: 'main{padding:16px}' }));
      },
    };
    const permWorkspace = env.createWorkspace({ inference: permInference });
    permWorkspace.start();

    // (a) Keep current access (writeModules omitted / revisionAccess: 'keep'): read-only parent ACCOUNTS
    // MUST NOT expand to write, and write-only HOLDINGS MUST NOT expand to delete!
    const keepJob = permWorkspace.submit(
      env.owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS],
        revisionAccess: 'keep',
        request: 'Refresh typography.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-keep-parent-ro',
    );
    await until(env.ledger, env.owner, keepJob.id, 'succeeded');
    type PlanMod = {
      module: string;
      mayRequestWrite: boolean;
      mayRequestDelete?: boolean;
      paths: Array<{ operations: string[] }>;
    };
    const effectiveDelete = (m: PlanMod | undefined) => (m ? (m.mayRequestDelete ?? m.mayRequestWrite) : undefined);
    const keepMods = observedPermPayloads[0].modules as PlanMod[];
    assert.equal(
      keepMods.find(m => m.module === ACCOUNTS)?.mayRequestWrite,
      false,
      'Keep current access must NOT expand read-only parent to writable',
    );
    assert.equal(effectiveDelete(keepMods.find(m => m.module === ACCOUNTS)), false);
    assert.equal(keepMods.find(m => m.module === HOLDINGS)?.mayRequestWrite, true);
    assert.equal(
      effectiveDelete(keepMods.find(m => m.module === HOLDINGS)),
      false,
      'Keep current access must NOT expand write-only binding to delete',
    );
    assert.equal(keepMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(keepMods.find(m => m.module === EVENTS)?.mayRequestWrite, false);
    assert.equal(effectiveDelete(keepMods.find(m => m.module === EVENTS)), true);

    // (b) Allow edits on added (revisionAccess: 'allow-added'):
    // Existing bindings keep exact per-operation permissions (ACCOUNTS read-only, HOLDINGS write-only WITHOUT delete,
    // EVENTS delete-only WITHOUT write), while newly added PLACES is eligible for write & delete!
    const addedJob = permWorkspace.submit(
      env.owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        revisionAccess: 'allow-added',
        request: 'Add a places tab.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-allow-added-only',
    );
    await until(env.ledger, env.owner, addedJob.id, 'succeeded');
    const addedMods = observedPermPayloads[1].modules as PlanMod[];
    assert.equal(
      addedMods.find(m => m.module === ACCOUNTS)?.mayRequestWrite,
      false,
      'Allow edits on added must keep existing read-only parent read-only',
    );
    assert.equal(effectiveDelete(addedMods.find(m => m.module === ACCOUNTS)), false);
    assert.equal(
      addedMods.find(m => m.module === HOLDINGS)?.mayRequestWrite,
      true,
      'Allow edits on added preserves existing write permission',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === HOLDINGS)),
      false,
      'Allow edits on added must NOT expand existing read/write binding to delete',
    );
    assert.equal(
      addedMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'),
      false,
      'Allow edits on added must NOT expose delete on existing read/write paths',
    );
    assert.equal(
      addedMods.find(m => m.module === EVENTS)?.mayRequestWrite,
      false,
      'Allow edits on added must keep existing delete-only collection non-writable',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === EVENTS)),
      true,
      'Allow edits on added must preserve existing delete-only capability',
    );
    assert.equal(
      addedMods.find(m => m.module === PLACES)?.mayRequestWrite,
      true,
      'Newly added collection becomes writable',
    );
    assert.equal(
      effectiveDelete(addedMods.find(m => m.module === PLACES)),
      true,
      'Newly added collection becomes deletable',
    );

    // (c) Direct/legacy API caller omitting revisionAccess and passing writeModules: [HOLDINGS, PLACES]
    // also preserves HOLDINGS as write-only WITHOUT expanding delete!
    await permWorkspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-legacy',
    );
    const legacyAddedJob = permWorkspace.submit(
      env.owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        writeModules: [HOLDINGS, PLACES],
        request: 'Add places via writeModules.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-legacy-write-modules-added',
    );
    await until(env.ledger, env.owner, legacyAddedJob.id, 'succeeded');
    const legacyMods = observedPermPayloads[2].modules as PlanMod[];
    assert.equal(legacyMods.find(m => m.module === HOLDINGS)?.mayRequestWrite, true);
    assert.equal(
      effectiveDelete(legacyMods.find(m => m.module === HOLDINGS)),
      false,
      'Explicit writeModules on revision must NOT expand existing read/write binding to delete',
    );
    assert.equal(legacyMods.find(m => m.module === HOLDINGS)?.paths[0].operations.includes('delete'), false);
    assert.equal(legacyMods.find(m => m.module === PLACES)?.mayRequestWrite, true);
    assert.equal(effectiveDelete(legacyMods.find(m => m.module === PLACES)), true);

    // (d) Choose based on app features (revisionAccess: 'automatic'): reconsiders write & delete on ALL collections!
    await permWorkspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'app',
      seededAppId,
      seededApp as unknown as Record<string, unknown>,
      'reseed-perm-app-auto',
    );
    const autoJob = permWorkspace.submit(
      env.owner,
      'apps.build',
      {
        appId: seededAppId,
        modules: [ACCOUNTS, HOLDINGS, EVENTS, PLACES],
        revisionAccess: 'automatic',
        request: 'Let me manage all four collections freely.',
        interactive: 'auto',
        publish: false,
      },
      'pr23-auto-reconsider',
    );
    await until(env.ledger, env.owner, autoJob.id, 'succeeded');
    const autoMods = observedPermPayloads[3].modules as PlanMod[];
    for (const uri of [ACCOUNTS, HOLDINGS, EVENTS, PLACES]) {
      assert.equal(
        autoMods.find(m => m.module === uri)?.mayRequestWrite,
        true,
        `automatic revision reconsiders write for ${uri}`,
      );
      assert.equal(
        effectiveDelete(autoMods.find(m => m.module === uri)),
        true,
        `automatic revision reconsiders delete for ${uri}`,
      );
      assert.equal(autoMods.find(m => m.module === uri)?.paths[0].operations.includes('delete'), true);
    }
  } finally {
    await env.cleanup();
  }
});

test('applyPostVerifySteerings passes steering diagnostics to rebuild without dropping them or leaking stale prior build errors', async () => {
  const EVENTS = findModule('events')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'steering-diag',
    approveModules: ['events'],
    capturePreviews: false,
    secret: 'steering-diag-regression-secret-32-bytes!',
  });

  const observedRepairDiagnostics: Array<string | undefined> = [];
  let genAttempt = 0;
  let queuedSteering = false;
  let activeJobId = '';

  const inference: InferenceProvider = {
    model: 'test-steering-diag',
    models: testInferenceModels(),
    run: async () =>
      reply(
        JSON.stringify({
          name: 'Event Radar',
          description: 'Track upcoming events.',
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
      genAttempt += 1;
      const parsedPrompt = JSON.parse(input.prompt) as { repairDiagnostics?: string };
      observedRepairDiagnostics.push(parsedPrompt.repairDiagnostics);
      if (genAttempt === 1) {
        // Attempt 1 intentionally fails build check so stale compile errors populate `errors` / `repairDiagnostics`.
        return reply(
          JSON.stringify({
            tsx: `import React from 'react'; export default function App() { return <main>{nonExistentSymbol}</main>; }`,
            css: 'main{padding:12px}',
          }),
        );
      }
      if (genAttempt === 2) {
        // Attempt 2 fixes the compile error. Enqueue a live user steering note BEFORE verification finishes so
        // `applyPostVerifySteerings` picks it up right after `buildAndVerifyArtifact` passes.
        if (!queuedSteering && activeJobId) {
          queuedSteering = true;
          env.ledger.addSteering(env.owner, activeJobId, 'Add a high-contrast summary banner at the top.');
        }
        return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Clean Build V1' })));
      }
      // Attempt 3: steered rebuild
      return reply(JSON.stringify(minimalAppSource(EVENTS, 'event', { heading: 'Steered High-Contrast Banner' })));
    },
  };

  const workspace = env.createWorkspace({ inference });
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

    assert.equal(genAttempt, 3, 'Expected initial failing build + repaired build + steered rebuild');
    assert.equal(observedRepairDiagnostics[0], undefined, 'Initial attempt has no repair diagnostics');
    assert.match(
      observedRepairDiagnostics[1] ?? '',
      /nonExistentSymbol/,
      'Second attempt receives compile error from attempt 1',
    );
    assert.match(
      observedRepairDiagnostics[2] ?? '',
      /Apply these live user steering instructions[\s\S]*Add a high-contrast summary banner at the top\./,
      'Steered rebuild MUST receive steering instructions in repairDiagnostics',
    );
    assert.doesNotMatch(
      observedRepairDiagnostics[2] ?? '',
      /nonExistentSymbol/,
      'Steered rebuild MUST NOT receive stale prior compile errors',
    );
  } finally {
    await env.cleanup();
  }
});

test('MicroAppService reads authoritative DWN app record (not 5-min listed cache) for publish expectedPublishedVersion CAS and revision builds', async () => {
  const STOCKS = findModule('stock-watchlists')!.bundle.definition.module;
  const env = await createMicroAppTestEnv({
    prefix: 'auth-app-cas',
    capturePreviews: false,
    secret: 'auth-app-cas-regression-secret-32-bytes!',
  });

  let r2PutCalls = 0;
  const mockR2 = createMockR2Publisher({
    path: join(env.f.dir, 'auth-app-cas-r2.sqlite'),
    ownershipSecret: 'auth-app-cas-r2-secret-min-32-bytes!',
    onBeforePut: async () => {
      r2PutCalls += 1;
    },
  });

  let buildNum = 0;
  let observedRevisionPrevDescription: string | undefined;
  const inference: InferenceProvider = {
    model: 'test-auth-cas',
    models: testInferenceModels(),
    run: async input => {
      buildNum += 1;
      const payload = parsePlanningPayload(input.messages);
      if (payload.previousApp) {
        observedRevisionPrevDescription = payload.previousApp.description;
      }
      return reply(
        JSON.stringify({
          name: `Auth CAS App V${buildNum}`,
          description: `Description V${buildNum}`,
          dataSources: [],
          workflow: {
            outcome: 'View watchlist.',
            interactions: [
              { description: 'List watchlist.', uses: [{ module: STOCKS, path: 'watchlist', operation: 'read' }] },
            ],
          },
        }),
      );
    },
    generate: async () => reply(JSON.stringify(minimalAppSource(STOCKS, 'watchlist', { heading: `CAS V${buildNum}` }))),
  };

  const workspace = env.createWorkspace({ inference, publisher: mockR2.publisher });
  try {
    workspace.start();

    // 1. Build & publish v1 cleanly.
    const b1 = workspace.submit(
      env.owner,
      'apps.build',
      { modules: [STOCKS], writeModules: [], publish: false },
      'cas-b1',
    );
    await until(env.ledger, env.owner, b1.id, 'succeeded');
    const appId = (env.ledger.get(env.owner, b1.id).result as any).app.appId as string;
    const v1Id = (env.ledger.get(env.owner, b1.id).result as any).versionId as string;

    const p1 = workspace.submit(env.owner, 'apps.publish', { appId, versionId: v1Id }, 'cas-p1');
    await until(env.ledger, env.owner, p1.id, 'succeeded');
    assert.equal(r2PutCalls, 1);

    // 2. Warm the 5-min in-memory listing cache so workspace.apps(owner) caches publishedVersion === v1Id.
    const cachedBefore = (await workspace.apps(env.owner)).apps.find(a => a.appId === appId);
    assert.equal(cachedBefore?.publishedVersion, v1Id);

    // 3. Simulate an out-of-band DWN update (e.g. another device/instance) that changes publishedVersion & description
    //    directly in DWN WITHOUT updating CaptureService's in-memory listing cache!
    const existingRows = await workspace.capture.records(env.owner, APPS_PROTOCOL_URI, 'app');
    const liveRow = existingRows.find(r => r.data?.appId === appId)!;
    assert.ok(liveRow);
    const outOfBandUpdated = {
      ...liveRow.data,
      publishedVersion: 'v-external-device-v2',
      description: 'Authoritative Out-Of-Band Description',
      updatedAt: new Date(Date.now() + 10_000).toISOString(),
    };
    const commitRes = await workspace.data(env.owner, {
      operation: 'commit',
      module: APPS_PROTOCOL_URI,
      path: 'app',
      operationId: 'out-of-band-dwn-update',
      recordId: liveRow.id,
      expectedDataCid: liveRow.dataCid,
      data: outOfBandUpdated,
      tags: { key: createHash('sha256').update(appId).digest('hex') },
    });
    assert.ok(commitRes && 'recordId' in commitRes && commitRes.recordId);

    // Confirm the 5-min cache is STILL stale (still reports v1Id and old description)!
    const staleCached = (await workspace.apps(env.owner)).apps.find(a => a.appId === appId);
    assert.equal(staleCached?.publishedVersion, v1Id, 'In-memory listed cache must still be stale for this test');

    // 4. Publishing with expectedPublishedVersion: v1Id (matching stale cache, NOT authoritative DWN)
    //    MUST fail with STALE_PUBLISHED_VERSION BEFORE any R2 upload occurs!
    const stalePublishJob = workspace.submit(
      env.owner,
      'apps.publish',
      { appId, versionId: v1Id, expectedPublishedVersion: v1Id },
      'cas-stale-publish',
    );
    await until(env.ledger, env.owner, stalePublishJob.id, 'failed');
    const failedJob = env.ledger.get(env.owner, stalePublishJob.id);
    assert.equal(failedJob.error?.code, 'STALE_PUBLISHED_VERSION');
    assert.equal(r2PutCalls, 1, 'Stale CAS MUST reject before any R2 upload occurs');

    // 5. Revising the app MUST also load the authoritative DWN app record (seeing out-of-band description, not stale cache)!
    const revJob = workspace.submit(
      env.owner,
      'apps.build',
      { appId, modules: [STOCKS], writeModules: [], publish: false, request: 'Polish colors.' },
      'cas-revise-authoritative',
    );
    await until(env.ledger, env.owner, revJob.id, 'succeeded');
    assert.equal(
      observedRevisionPrevDescription,
      'Authoritative Out-Of-Band Description',
      'Revision build must read authoritative DWN app record rather than stale listed cache',
    );
  } finally {
    mockR2.close();
    await env.cleanup();
  }
});

test('resolveBuildAccess drops delete when explicit writeModules removes a prior read/write/delete module while keeping delete-only modules', () => {
  const ACCOUNTS = findModule('financial-accounts')!;
  const HOLDINGS = findModule('stock-watchlists')!;
  const EVENTS = findModule('events')!;
  const PLACES = findModule('places')!;
  const selectedBundles = [ACCOUNTS.bundle, HOLDINGS.bundle, EVENTS.bundle, PLACES.bundle];
  const previous: PersonalApp = {
    schemaVersion: 1,
    appId: 'app-perm-rev-drop-delete',
    name: 'Perm Drop Delete',
    description: 'Test dropping write+delete via explicit writeModules.',
    status: 'preview',
    manifest: {
      schemaVersion: 1,
      appId: 'app-perm-rev-drop-delete',
      name: 'Perm Drop Delete',
      description: 'Test',
      runtimeVersion: 1,
      bindings: [
        {
          module: ACCOUNTS.bundle.definition.module,
          fingerprint: 'fp1',
          paths: ['account'],
          permissions: ['read', 'write', 'delete'],
        },
        {
          module: HOLDINGS.bundle.definition.module,
          fingerprint: 'fp2',
          paths: ['watchlist'],
          permissions: ['read', 'write'],
        },
        {
          module: EVENTS.bundle.definition.module,
          fingerprint: 'fp3',
          paths: ['event'],
          permissions: ['read', 'delete'],
        },
      ],
      dataSources: [],
    },
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };

  // Explicit writeModules keeps HOLDINGS (was read+write) and adds PLACES, while removing ACCOUNTS (was read+write+delete).
  const { allowedWrites, allowedDeletes } = resolveBuildAccess(
    {
      appId: previous.appId,
      modules: selectedBundles.map(b => b.definition.module),
      writeModules: [HOLDINGS.bundle.definition.module, PLACES.bundle.definition.module],
    },
    previous,
    selectedBundles,
  );
  assert.equal(allowedWrites.has(ACCOUNTS.bundle.definition.module), false);
  assert.equal(
    allowedDeletes.has(ACCOUNTS.bundle.definition.module),
    false,
    'Removing a prior read/write/delete module from explicit writeModules must also drop delete',
  );
  assert.equal(allowedWrites.has(HOLDINGS.bundle.definition.module), true);
  assert.equal(
    allowedDeletes.has(HOLDINGS.bundle.definition.module),
    false,
    'Existing read/write module still must not expand to delete',
  );
  assert.equal(allowedWrites.has(EVENTS.bundle.definition.module), false);
  assert.equal(
    allowedDeletes.has(EVENTS.bundle.definition.module),
    true,
    'Genuinely delete-only module must retain delete',
  );
  assert.equal(allowedWrites.has(PLACES.bundle.definition.module), true);
  assert.equal(allowedDeletes.has(PLACES.bundle.definition.module), true);
});

test('exportAppSourceZip pre-indexes schemaSnapshot so child bindings preceding parent dependencies still use pinned parent snapshot', async () => {
  const env = await createMicroAppTestEnv({
    prefix: 'zip-snapshot-order',
    approveModules: ['tasks'],
    secret: 'zip-snapshot-order-secret-min-32-bytes!',
  });
  const workspace = env.createWorkspace({});
  try {
    const parentUri = 'https://example.org/modules/parent-dep/v1';
    const childUri = 'https://example.org/modules/child-dep/v1';
    const parentSchemaUri = `${parentUri}/schemas/root`;
    const childSchemaUri = `${childUri}/schemas/entry`;
    const pinnedMarker = 'PINNED_PARENT_SNAPSHOT_MARKER_V1';

    const appId = 'app-zip-parent-snap';
    const versionId = `v-${'a'.repeat(40)}`;
    const versionRecord = {
      schemaVersion: 1,
      appId,
      versionId,
      artifactDigest: 'd'.repeat(64),
      createdAt: '2026-01-01T00:00:00Z',
      source: { tsx: 'export default function App() { return null; }', css: '' },
      manifest: {
        schemaVersion: 1,
        appId,
        name: 'Snapshot Order App',
        description: 'Verify parent snapshot order.',
        runtimeVersion: 1,
        // Child listed BEFORE parent dependency!
        bindings: [
          {
            module: childUri,
            fingerprint: 'fp-child',
            paths: ['entry'],
            permissions: ['read'],
            schemaSnapshot: {
              definition: {
                module: childUri,
                published: true,
                uses: { parent: parentUri },
                types: { entry: { schema: childSchemaUri, dataFormats: ['application/json'] } },
                structure: { entry: {} },
              },
              schemas: {
                [childSchemaUri]: { type: 'object', properties: { note: { type: 'string' } } },
              },
            },
          },
          {
            module: parentUri,
            fingerprint: 'fp-parent',
            paths: ['root'],
            permissions: ['read'],
            schemaSnapshot: {
              definition: {
                module: parentUri,
                published: true,
                types: { root: { schema: parentSchemaUri, dataFormats: ['application/json'] } },
                structure: { root: {} },
              },
              schemas: {
                [parentSchemaUri]: {
                  type: 'object',
                  description: pinnedMarker,
                  properties: { title: { type: 'string' } },
                },
              },
            },
          },
        ],
        dataSources: [],
      },
    };
    await workspace.capture.upsertModule(
      env.owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appId}:${versionId}`,
      versionRecord,
      'seed-zip-snap-version',
    );
    const exported = await workspace.microapps.exportAppSourceZip(env.owner, appId, versionId);
    assert.ok(exported);
    assert.ok(
      exported.zip.toString('utf8').includes(pinnedMarker),
      'exportAppSourceZip must include parent pinned schemaSnapshot even when child binding appears first',
    );
  } finally {
    await env.cleanup();
  }
});
