import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { AppBuildPackage, AppRuntimeCheck } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import { appPathCapabilities, appPlanningMessages } from './microapp-planning.js';
import { validateVerificationCheckDates } from './microapp-service.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

const EVENTS_BUNDLE = findModule('events')!.bundle;
const PLACES_BUNDLE = findModule('places')!.bundle;
const EVENTS_URI = EVENTS_BUNDLE.definition.module;
const PLACES_URI = PLACES_BUNDLE.definition.module;
const fp = (bundle: typeof EVENTS_BUNDLE) => createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex');

async function until(
  ledger: BackgroundJobLedger,
  owner: string,
  jobId: string,
  targetStatus: string,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = ledger.get(owner, jobId);
    if (job.status === targetStatus) return job;
    if (['failed', 'succeeded', 'cancelled'].includes(job.status) && job.status !== targetStatus) {
      assert.fail(`Expected job ${jobId} to reach ${targetStatus}, got ${JSON.stringify(job)}`);
    }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail(`Timed out waiting for ${jobId} -> ${targetStatus}: ${JSON.stringify(ledger.get(owner, jobId))}`);
}

test('Finding 1: floating Sample data preview dock never blocks bottom-right Save buttons, and real app overlays report pointer interception diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-harden-f1-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
      capturePreviews: true,
    });
    const futureDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const check: AppRuntimeCheck = {
      id: 'save-bottom-right',
      description: 'Open drawer and click bottom-right Save event button.',
      expectedOperation: 'create',
      expectedModule: EVENTS_URI,
      expectedPath: 'event',
      steps: [
        { action: 'click', target: 'Add event', role: 'button' },
        { action: 'fill', target: 'Title', value: 'Roofline Summit' },
        { action: 'fill', target: 'Date', value: futureDate },
        { action: 'click', target: 'Save event', role: 'button' },
      ],
      expect: [
        { kind: 'text_visible', text: 'Roofline Summit' },
        { kind: 'no_alert_error' },
      ],
    };

    const basePkg = (extraOverlayJsx: string): AppBuildPackage => ({
      manifest: {
        schemaVersion: 1,
        appId: 'app-harden-dock-test',
        name: 'Dock Test Agenda',
        description: 'Tests bottom-right drawer button clearance.',
        runtimeVersion: 1,
        bindings: [{ module: EVENTS_URI, fingerprint: fp(EVENTS_BUNDLE), paths: ['event'], permissions: ['read', 'write'] }],
        dataSources: [],
      },
      modules: [{ ...EVENTS_BUNDLE, paths: protocolPaths(EVENTS_BUNDLE) }],
      requireWalletUi: true,
      requiredWrites: [{ module: EVENTS_URI, path: 'event', operation: 'create' }],
      verificationChecks: [check],
      source: {
        tsx: `
          import React, { useState } from 'react';
          import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
          import { AppStore } from './runtime';
          export default function App() {
            const conn = useEnboxConnection();
            const app = useFeature(AppStore);
            const eventsCol = app.collection('${EVENTS_URI}', 'event');
            const { records } = useStore(eventsCol);
            const [open, setOpen] = useState(false);
            const [title, setTitle] = useState('');
            const [date, setDate] = useState('');
            if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
            const submit = async (e: React.FormEvent) => {
              e.preventDefault();
              await eventsCol.create.run({ title, startsOn: date, state: 'confirmed' });
              setOpen(false);
            };
            return (
              <main>
                <h1>Dock Test Agenda</h1>
                <button type="button" onClick={() => setOpen(true)}>Add event</button>
                <ul>{records.map(r => <li key={r.record.id}>{String(r.value.title)}</li>)}</ul>
                {open ? (
                  <div role="dialog" className="drawer">
                    <form onSubmit={submit}>
                      <label>Title<input value={title} onChange={e => setTitle(e.target.value)} required /></label>
                      <label>Date<input type="date" value={date} onChange={e => setDate(e.target.value)} required /></label>
                      <button type="submit" className="bottom-right-save">Save event</button>
                    </form>
                    ${extraOverlayJsx}
                  </div>
                ) : null}
              </main>
            );
          }
        `,
        css: `
          main { padding: 20px; font-family: system-ui; }
          .drawer { position: fixed; inset: 0; background: #fff; z-index: 20; padding: 20px; }
          .bottom-right-save { position: fixed; right: 14px; bottom: 14px; padding: 10px 16px; }
          .broken-overlay { position: fixed; inset: 0; z-index: 99; background: rgba(0,0,0,0.05); }
        `,
      },
    });

    // 1a. Button placed directly at right:14px; bottom:14px passes cleanly because #runtime-dock dodges & stays clear.
    const okArtifact = await store.build(basePkg(''));
    assert.equal(okArtifact.verification?.status, 'verified');
    assert.deepEqual(okArtifact.verification?.passedCheckIds, ['save-bottom-right']);

    // 1b. When the app's OWN broken overlay intercepts clicks, diagnostics report the real obscuring element (not just generic Timeout).
    await assert.rejects(
      () => store.build(basePkg('<div className="broken-overlay" aria-hidden="true">Overlay</div>')),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.match(err.message, /intercepts pointer events|broken-overlay/i);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Finding 2: sample event fixtures are strictly upcoming and stale past dates in planner verificationChecks are rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-harden-f2-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
      capturePreviews: false,
    });
    const artifact = await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-harden-dates',
        name: 'Upcoming Events',
        description: 'Sample fixture date verification.',
        runtimeVersion: 1,
        bindings: [{ module: EVENTS_URI, fingerprint: fp(EVENTS_BUNDLE), paths: ['event'], permissions: ['read'] }],
        dataSources: [],
      },
      modules: [{ ...EVENTS_BUNDLE, paths: protocolPaths(EVENTS_BUNDLE) }],
      source: { tsx: `import React from 'react'; export default function App() { return <main>Events</main>; }`, css: '' },
    });
    const fixturesFile = artifact.files.find(f => f.path === 'fixtures.json');
    assert.ok(fixturesFile);
    const fixtureData = JSON.parse(Buffer.from(fixturesFile.data, 'base64').toString('utf8')) as Record<string, Array<{ data: Record<string, unknown> }>>;
    const eventRows = fixtureData[`${EVENTS_URI}#event`] ?? [];
    assert.equal(eventRows.length, 3);
    const todayIso = new Date().toISOString().slice(0, 10);
    for (const row of eventRows) {
      const start = String(row.data.startsAt ?? row.data.startsOn ?? '');
      assert.ok(start.length >= 10, `sample event has start date: ${JSON.stringify(row.data)}`);
      assert.ok(start.slice(0, 10) > todayIso, `sample event start ${start} must be strictly after today (${todayIso})`);
    }

    // Planner messages include currentDate and demoDateWindow
    const messages = appPlanningMessages({
      request: 'Show my upcoming events',
      clarifications: [],
      modules: [],
      currentDate: '2026-12-18',
    });
    const lastPayload = JSON.parse(messages.at(-1)!.content) as { currentDate?: string; demoDateWindow?: { start: string; end: string } };
    assert.equal(lastPayload.currentDate, '2026-12-18');
    assert.deepEqual(lastPayload.demoDateWindow, { start: '2026-12-20', end: '2027-01-01' });

    // Stale date guard rejects 2025-06-18 in an upcoming agenda check
    const staleIssues = validateVerificationCheckDates(
      [{
        id: 'create-event',
        description: 'Add a new event from the agenda',
        expectedOperation: 'create',
        expectedModule: EVENTS_URI,
        expectedPath: 'event',
        steps: [
          { action: 'fill', target: 'Date', value: '2025-06-18' },
        ],
        expect: [{ kind: 'no_alert_error' }],
      }],
      {
        todayIso: '2026-12-18',
        userText: 'Build an upcoming event agenda',
        workflowText: 'Upcoming agenda showing future events',
        modules: [EVENTS_URI],
      },
    );
    assert.equal(staleIssues.length, 1);
    assert.match(staleIssues[0]!, /2025-06-18.*2026-12-18/);

    // Future date passes cleanly
    const futureIssues = validateVerificationCheckDates(
      [{
        id: 'create-event',
        description: 'Add a new event from the agenda',
        expectedOperation: 'create',
        expectedModule: EVENTS_URI,
        expectedPath: 'event',
        steps: [{ action: 'fill', target: 'Date', value: '2026-12-23' }],
        expect: [{ kind: 'no_alert_error' }],
      }],
      {
        todayIso: '2026-12-18',
        userText: 'Build an upcoming event agenda',
        workflowText: 'Upcoming agenda showing future events',
        modules: [EVENTS_URI],
      },
    );
    assert.deepEqual(futureIssues, []);

    // Explicit historical user request for 2025 is NOT falsely rejected
    const explicitPastIssues = validateVerificationCheckDates(
      [{
        id: 'log-2025',
        description: 'Add a 2025 archive entry',
        steps: [{ action: 'fill', target: 'Date', value: '2025-06-18' }],
        expect: [{ kind: 'no_alert_error' }],
      }],
      {
        todayIso: '2026-12-18',
        userText: 'Import and review my 2025 travel log',
        workflowText: 'Historical archive',
        modules: [PLACES_URI],
      },
    );
    assert.deepEqual(explicitPastIssues, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Finding 3: React static validator tracks collections passed through component props, memo, spread props, and hooks while enforcing read-only/delete guards', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-harden-f3-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
      capturePreviews: false,
    });

    const makePkg = (tsx: string, permissions: { events: Array<'read' | 'write' | 'delete'>; places: Array<'read' | 'write' | 'delete'> }, requiredWrites: AppBuildPackage['requiredWrites']): AppBuildPackage => ({
      manifest: {
        schemaVersion: 1,
        appId: 'app-harden-props',
        name: 'Venue Props App',
        description: 'Tests prop-based collection validation.',
        runtimeVersion: 1,
        bindings: [
          { module: EVENTS_URI, fingerprint: fp(EVENTS_BUNDLE), paths: ['event'], permissions: permissions.events },
          { module: PLACES_URI, fingerprint: fp(PLACES_BUNDLE), paths: ['place'], permissions: permissions.places },
        ],
        dataSources: [],
      },
      modules: [
        { ...EVENTS_BUNDLE, paths: protocolPaths(EVENTS_BUNDLE) },
        { ...PLACES_BUNDLE, paths: protocolPaths(PLACES_BUNDLE) },
      ],
      requiredWrites,
      source: { tsx, css: 'main { padding: 16px; }' },
    });

    // 3a. Destructured props + React.memo + multi-hop props object + custom hook return ALL satisfy requiredWrites
    const goodTsx = `
      import React, { memo } from 'react';
      import { useFeature, useStore } from '@enbox/react';
      import { AppStore } from './runtime';

      function useVenueCols() {
        const app = useFeature(AppStore);
        return {
          eventsCol: app.collection('${EVENTS_URI}', 'event'),
          placesCol: app.collection('${PLACES_URI}', 'place'),
        };
      }

      const EventModal = memo(({ eventsCol }: { eventsCol: any }) => (
        <button type="button" onClick={() => void eventsCol.create.run({ title: 'Summit', startsOn: '2026-12-25', state: 'confirmed' })}>
          Create Event
        </button>
      ));

      function PlaceDrawer(props: { placesCol: any }) {
        return <PlaceForm {...props} />;
      }

      function PlaceForm(props: { placesCol: any }) {
        return (
          <button type="button" onClick={() => void props.placesCol.create.run({ name: 'Hall A' })}>
            Create Place
          </button>
        );
      }

      export default function App() {
        const { eventsCol, placesCol } = useVenueCols();
        const ev = useStore(eventsCol);
        return (
          <main>
            <span>{ev.records.length}</span>
            <EventModal eventsCol={eventsCol} />
            <PlaceDrawer placesCol={placesCol} />
          </main>
        );
      }
    `;
    const built = await store.build(
      makePkg(
        goodTsx,
        { events: ['read', 'write'], places: ['read', 'write'] },
        [
          { module: EVENTS_URI, path: 'event', operation: 'create' },
          { module: PLACES_URI, path: 'place', operation: 'create' },
        ],
      ),
    );
    assert.ok(built.versionId.startsWith('v-'));

    // 3b. Unauthorized delete through a child component prop MUST STILL be rejected!
    const badDeleteTsx = `
      import React from 'react';
      import { useFeature, useStore } from '@enbox/react';
      import { AppStore } from './runtime';
      function DeleteBtn({ col }: { col: any }) {
        return <button type="button" onClick={() => void col.delete.run('id-1')}>Delete</button>;
      }
      export default function App() {
        const app = useFeature(AppStore);
        const eventsCol = app.collection('${EVENTS_URI}', 'event');
        useStore(eventsCol);
        return <main><DeleteBtn col={eventsCol} /></main>;
      }
    `;
    await assert.rejects(
      () => store.build(makePkg(badDeleteTsx, { events: ['read', 'write'], places: ['read'] }, [])),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.match(err.message, /does not grant delete permission/i);
        return true;
      },
    );

    // 3c. Write through a read-only prop MUST STILL be rejected!
    const badWriteTsx = `
      import React from 'react';
      import { useFeature, useStore } from '@enbox/react';
      import { AppStore } from './runtime';
      function AddBtn({ col }: { col: any }) {
        return <button type="button" onClick={() => void col.create.run({ name: 'Hall' })}>Add</button>;
      }
      export default function App() {
        const app = useFeature(AppStore);
        const placesCol = app.collection('${PLACES_URI}', 'place');
        useStore(placesCol);
        return <main><AddBtn col={placesCol} /></main>;
      }
    `;
    await assert.rejects(
      () => store.build(makePkg(badWriteTsx, { events: ['read'], places: ['read'] }, [])),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.match(err.message, /is read-only/i);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Finding 4 & 5: generator omits delete when ungranted, failed build marks persisted app failed (not building), and retry replans cleanly', async () => {
  // 4a. Direct capability check
  const eventPath = protocolPaths(EVENTS_BUNDLE).find(p => p.path === 'event')!;
  assert.deepEqual(appPathCapabilities(EVENTS_BUNDLE, eventPath, true, false).operations, ['read', 'create', 'update']);
  assert.deepEqual(appPathCapabilities(EVENTS_BUNDLE, eventPath, true, true).operations, ['read', 'create', 'update', 'delete']);

  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  await f.approveModule(EVENTS_BUNDLE);
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'apps-dwn.sqlite'),
    acquire: f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledger = new BackgroundJobLedger({ path: join(f.dir, 'jobs.sqlite'), secret: 'harden-f45-secret-min-32-bytes!!' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const artifacts = new MicroAppArtifactStore({
    rootDir: join(f.dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    capturePreviews: false,
  });

  let planCalls = 0;
  let sawPriorFailureOnReplan = false;
  let codePrompts: Array<Record<string, unknown>> = [];
  let failCode = true;

  const inference: any = {
    models: { appPlanning: 'p', appCode: 'c' },
    run: async (input: { messages: Array<{ content: string }> }) => {
      planCalls += 1;
      const joined = input.messages.map(m => m.content).join('\n');
      if (planCalls >= 2 && /previous build attempt exhausted repairs/i.test(joined)) {
        sawPriorFailureOnReplan = true;
      }
      return {
        content: JSON.stringify({
          name: planCalls === 1 ? 'Broken Plan App' : 'Fresh Plan App',
          description: 'Tracks upcoming events.',
          workflow: {
            outcome: 'View and add events',
            interactions: [{
              description: 'Add a new event',
              uses: [
                { module: EVENTS_URI, path: 'event', operation: 'read' },
                { module: EVENTS_URI, path: 'event', operation: 'create' },
                { module: EVENTS_URI, path: 'event', operation: 'update' },
              ],
            }],
          },
          dataSources: [],
        }),
        model: 'p',
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      };
    },
    generate: async (input: { prompt: string }) => {
      const payload = JSON.parse(input.prompt) as Record<string, unknown>;
      codePrompts.push(payload);
      if (failCode) {
        // Return broken TypeScript so source repairs exhaust on attempt 1
        return {
          content: JSON.stringify({ tsx: 'export default function App() { return <main>{nonExistentSymbol}</main>; }', css: '' }),
          model: 'c',
          finishReason: 'stop',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        };
      }
      return {
        content: JSON.stringify({
          tsx: `
            import React from 'react';
            import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
            import { AppStore } from './runtime';
            export default function App() {
              const conn = useEnboxConnection();
              const app = useFeature(AppStore);
              const col = app.collection('${EVENTS_URI}', 'event');
              const { records } = useStore(col);
              if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
              return <main><h1>Fresh Plan App</h1><button onClick={() => void col.create.run({ title: 'Demo', startsOn: '2026-12-28', state: 'confirmed' })}>Add</button><button onClick={() => records[0] && void col.patch.run({ id: records[0].record.id, patch: { state: 'cancelled' } })}>Cancel</button></main>;
            }
          `,
          css: 'main { padding: 16px; }',
        }),
        model: 'c',
        finishReason: 'stop',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      };
    },
  };

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, op: BackgroundDataOperation, options?: { assertActive?: () => void }) => dwn.execute(op, options?.assertActive),
    appArtifact: async (_owner: string, req: any) => req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId, req.versionId),
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, { inference });
  try {
    workspace.start();
    const job = workspace.submit(owner, 'apps.build', { modules: [EVENTS_URI] }, 'harden-retry-1');
    await until(ledger, owner, job.id, 'failed');

    // Finding 4: generator prompt NEVER advertised 'delete' when manifest only granted ['read', 'write']
    assert.ok(codePrompts.length >= 1);
    const firstModules = codePrompts[0]!.modules as Array<{ paths: Array<{ path: string; operations: string[] }> }>;
    const eventPromptPath = firstModules[0]!.paths.find(p => p.path === 'event')!;
    assert.deepEqual(eventPromptPath.operations, ['read', 'create', 'update']);
    assert.equal(eventPromptPath.operations.includes('delete'), false);

    // Finding 5a: failed new build MUST NOT leave persisted app stuck at status === 'building'
    const appsAfterFail = (await workspace.apps(owner)).apps;
    assert.equal(appsAfterFail.length, 1);
    assert.equal(appsAfterFail[0]!.status, 'failed');
    const appId = appsAfterFail[0]!.appId;

    // Finding 5b: retrying exhausted build replans cleanly from scratch with failure context and succeeds!
    failCode = false;
    ledger.resume(owner, job.id);
    runner.tick();
    await until(ledger, owner, job.id, 'succeeded');

    assert.equal(planCalls, 2, 'retry after exhausted repairs must replan instead of reusing the flawed plan');
    assert.equal(sawPriorFailureOnReplan, true, 'fresh planner receives prior exhaustion diagnostics');
    const appsAfterRetry = (await workspace.apps(owner)).apps;
    const retriedApp = appsAfterRetry.find(a => a.appId === appId)!;
    assert.equal(retriedApp.status, 'preview');
    assert.equal(retriedApp.name, 'Fresh Plan App');
    assert.ok(retriedApp.currentVersion);

    // Finding 5c: a failed revision of an existing 'preview' app NEVER clobbers status back to 'building'!
    failCode = true;
    const revJob = workspace.submit(owner, 'apps.build', { appId, modules: [EVENTS_URI], request: 'Add a broken revision' }, 'harden-rev-fail');
    await until(ledger, owner, revJob.id, 'failed');
    const appAfterFailedRev = (await workspace.apps(owner)).apps.find(a => a.appId === appId)!;
    assert.equal(appAfterFailedRev.status, 'preview', 'failed revision preserves working preview status');
    assert.equal(appAfterFailedRev.currentVersion, retriedApp.currentVersion);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});
