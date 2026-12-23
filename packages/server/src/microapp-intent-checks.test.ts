import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { evaluateExpectation } from './microapps/intent-checks/expectations.js';
import { runAppIntentChecks } from './microapps/intent-checks/index.js';
import { captureAppPreviewsWithReport, closeWithTimeout } from './microapps/screenshots/index.js';
import { WorkerSandboxManager } from './worker-sandbox.js';

function createBaseTasksBuildPackage(): AppBuildPackage {
  const bundle = findModule('tasks')!.bundle;
  const paths = protocolPaths(bundle);
  return {
    manifest: {
      schemaVersion: 1,
      appId: 'app-intent-base',
      name: 'Tasks Intent Test',
      description: 'Test write verification and intent checks.',
      runtimeVersion: 1,
      bindings: [
        {
          module: bundle.definition.module,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['task'],
          permissions: ['read', 'write'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...bundle, paths }],
    source: {
      tsx: '',
      css: `
:root { --bg: #fbf8f2; --ink: #17182b; --card: #ffffff; }
.app-shell { font-family: system-ui, sans-serif; padding: 20px; background: var(--bg); color: var(--ink); min-height: 100dvh; }
`,
    },
  };
}

function resolveTestChromiumExecutable(): string | undefined {
  for (const candidate of [
    process.env.ENBOX_SCREENSHOT_CHROMIUM?.trim(),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

test('intent checks verify demo-store writes independently of dom_changed and distinguish form reset from validation failures', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-write-verify-'));
  const executablePath = resolveTestChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--no-first-run',
      '--mute-audio',
    ],
  });
  try {
    // Compile each unique source/binding pair once (capturePreviews: false) and run intent checks
    // against one shared Chromium instance with skipScreenshots: true.
    const buildStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'sandbox'), useBwrap: false }),
      capturePreviews: false,
    });
    const distCache = new Map<string, string>();
    let distCounter = 0;

    const verifyIntent = async (pkg: AppBuildPackage) => {
      const cacheKey = createHash('sha256')
        .update(
          JSON.stringify({
            bindings: pkg.manifest.bindings,
            modules: pkg.modules.map(m => m.definition.module),
            source: pkg.source,
          }),
        )
        .digest('hex');
      let distDir = distCache.get(cacheKey);
      if (!distDir) {
        const artifact = await buildStore.build({ ...pkg, verificationChecks: undefined });
        distDir = join(baseDir, `dist-${++distCounter}`);
        await mkdir(distDir, { recursive: true });
        for (const file of artifact.files) {
          const target = join(distDir, file.path);
          await mkdir(join(target, '..'), { recursive: true });
          await writeFile(target, Buffer.from(file.data, 'base64'));
        }
        distCache.set(cacheKey, distDir);
      }
      return captureAppPreviewsWithReport(distDir, {
        requireWalletUi: pkg.requireWalletUi,
        verificationChecks: pkg.verificationChecks,
        skipScreenshots: true,
        browser,
      });
    };

    const writableBase = createBaseTasksBuildPackage();
    const MOD = writableBase.manifest.bindings[0]!.module;
    const plannerExpect = (text: string) => [
      { kind: 'text_visible' as const, text },
      { kind: 'no_alert_error' as const },
    ];

    // 1. Valid CREATE with inline form that resets a visible <input required> back to '' after saving -> MUST PASS!
    const inlineResetPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-inline-reset' },
      verificationChecks: [
        {
          id: 'create-inline-reset',
          description: 'Create task in inline form and reset required field',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'fill', target: 'Title', value: 'ACME' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('ACME'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  const [err, setErr] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await col.create.run({ title: title.trim().toUpperCase(), state: 'todo' });
      setTitle('');
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed');
    }
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Inline Reset Tasks</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        {err && <p role="alert">{err}</p>}
        <button type="submit">Save task</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}</ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const inlineResetReport = await verifyIntent(inlineResetPkg);
    assert.equal(inlineResetReport.verification.status, 'verified', 'Valid create with reset required input must pass');
    assert.deepEqual(inlineResetReport.verification.passedCheckIds, ['create-inline-reset']);
    assert.equal(inlineResetReport.issues.filter(i => i.severity === 'error').length, 0);

    // 2. Valid UPDATE check (`expectedOperation: 'update'`) -> MUST PASS!
    const validUpdatePkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-valid-update' },
      verificationChecks: [
        {
          id: 'update-task',
          description: 'Update an existing task title',
          expectedOperation: 'update',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'click', target: 'Edit first', role: 'button' },
            { action: 'fill', target: 'Title', value: 'UPD1' },
            { action: 'click', target: 'Save changes', role: 'button' },
          ],
          expect: plannerExpect('UPD1'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const first = records[0];
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!first) return;
    await col.patch.run({ id: first.record.id, patch: { title: title.trim().toUpperCase() } });
    setEditing(false);
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Update Tasks</h1>
      <button type="button" onClick={() => { setTitle(String((first?.value as any)?.title || '')); setEditing(true); }}>Edit first</button>
      {editing && (
        <form onSubmit={onSubmit}>
          <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
          <button type="submit">Save changes</button>
        </form>
      )}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}</ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const updateReport = await verifyIntent(validUpdatePkg);
    assert.equal(updateReport.verification.status, 'verified', 'Valid update check must pass');

    // 3. Optimistic UI that renders the text WITHOUT calling createRecord -> MUST FAIL even with text_visible + no_alert_error!
    const optimisticPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-optimistic-fake' },
      verificationChecks: [
        {
          id: 'create-optimistic',
          description: 'Submit create form that must actually persist',
          expectedOperation: 'create',
          steps: [
            { action: 'fill', target: 'Title', value: 'FAKE' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('FAKE'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection(MOD, 'task'));
  const [title, setTitle] = useState('');
  const [fakeItems, setFakeItems] = useState<string[]>([]);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFakeItems(prev => [...prev, title.trim().toUpperCase()]);
    setTitle('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Optimistic Fake App</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <button type="submit">Save task</button>
      </form>
      <ul>
        {records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}
        {fakeItems.map((s, i) => <li key={i}>{s}</li>)}
      </ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const optimisticReport = await verifyIntent(optimisticPkg);
    assert.equal(optimisticReport.verification.status, 'failed');
    assert.equal(optimisticReport.verification.failedChecks[0]?.kind, 'assertion_failed');
    assert.match(
      optimisticReport.verification.failedChecks[0]?.summary ?? '',
      /ModuleStore.*no demo record was written/i,
    );
    assert.doesNotMatch(optimisticReport.verification.failedChecks[0]?.summary ?? '', /createRecord|updateRecord/);
    assert.ok(optimisticReport.issues.some(i => i.code === 'INTENT_CHECK_FAILED'));

    // 4. Unrelated write (renders 'REAL1' optimistically while persisting an unrelated record 'NOISE') -> MUST FAIL!
    const unrelatedWritePkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-unrelated-payload' },
      verificationChecks: [
        {
          id: 'create-unrelated',
          description: 'Submit create form with specific title',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'fill', target: 'Title', value: 'REAL1' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('REAL1'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  const [localOnly, setLocalOnly] = useState<string[]>([]);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalOnly(prev => [...prev, title]);
    await col.create.run({ title: 'NOISE', state: 'todo' });
    setTitle('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Unrelated Write App</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <button type="submit">Save task</button>
      </form>
      <ul>
        {records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}
        {localOnly.map((s, i) => <li key={i}>{s}</li>)}
      </ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const unrelatedReport = await verifyIntent(unrelatedWritePkg);
    assert.equal(unrelatedReport.verification.status, 'failed');
    assert.equal(unrelatedReport.verification.failedChecks[0]?.kind, 'assertion_failed');
    assert.match(unrelatedReport.verification.failedChecks[0]?.summary ?? '', /unrelated write/i);

    // 5. Blocked HTML5 validation on submit (reuses cached inlineResetPkg distDir!) -> MUST FAIL as validation_error!
    const blockedValidationPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-blocked-validation' },
      verificationChecks: [
        {
          id: 'create-blocked-validation',
          description: 'Submit form without required title',
          expectedOperation: 'create',
          steps: [{ action: 'click', target: 'Save task', role: 'button' }],
          expect: plannerExpect('ANY'),
        },
      ],
      source: inlineResetPkg.source,
    };
    const blockedReport = await verifyIntent(blockedValidationPkg);
    assert.equal(blockedReport.verification.status, 'failed');
    assert.equal(blockedReport.verification.failedChecks[0]?.kind, 'validation_error');

    // 6. Finding F: Prefix collision (fills SEVN, app persists & renders SEVNX) MUST FAIL!
    const prefixCollisionPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-prefix-collision' },
      verificationChecks: [
        {
          id: 'create-prefix-collision',
          description: 'Save title SEVN without accepting SEVNX',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'fill', target: 'Title', value: 'SEVN' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('SEVN'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await col.create.run({ title: title.trim().toUpperCase() + 'X', state: 'todo' });
    setTitle('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Prefix Bug App</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <button type="submit">Save task</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}</ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const prefixReport = await verifyIntent(prefixCollisionPkg);
    assert.equal(
      prefixReport.verification.status,
      'failed',
      'Form persisting SEVNX when SEVN was entered must be rejected',
    );
    assert.equal(prefixReport.verification.failedChecks[0]?.kind, 'assertion_failed');

    // 7. Finding F: Expected string written into an unrelated field (notes: SEVN while title: WRONG) MUST FAIL!
    const wrongFieldPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-wrong-field' },
      verificationChecks: [
        {
          id: 'create-wrong-field',
          description: 'Save title SEVN in title field, not unrelated notes',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'fill', target: 'Title', value: 'SEVN' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('SEVN'),
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await col.create.run({ title: 'WRONG', notes: title.trim().toUpperCase(), state: 'todo' });
    setTitle('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Wrong Field App</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <button type="submit">Save task</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).notes || '')}</li>)}</ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const wrongFieldReport = await verifyIntent(wrongFieldPkg);
    assert.equal(
      wrongFieldReport.verification.status,
      'failed',
      'Form persisting SEVN in notes while title is WRONG must be rejected',
    );

    // 8. Finding F: Legitimate normalized input (reuses cached inlineResetPkg distDir!) MUST PASS!
    const normalizedPkg: AppBuildPackage = {
      ...inlineResetPkg,
      manifest: { ...writableBase.manifest, appId: 'app-write-normalized-ok' },
      verificationChecks: [
        {
          id: 'create-normalized-ok',
          description: 'Save normalized title',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [
            { action: 'fill', target: 'Title', value: '  sevn  ' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: plannerExpect('SEVN'),
        },
      ],
    };
    const normalizedReport = await verifyIntent(normalizedPkg);
    assert.equal(
      normalizedReport.verification.status,
      'verified',
      'Legitimate case/whitespace normalization must pass',
    );

    // 9. Finding #5: Events Starts at timestamp verification — reject same-day wrong time & wrong day,
    //    accept exact UTC instant AND equivalent instant in another offset!
    const eventsBundle = findModule('events')!.bundle;
    const EVENTS_MOD = eventsBundle.definition.module;
    const eventsModules = [{ ...eventsBundle, paths: protocolPaths(eventsBundle) }];
    const eventsBindings = [
      {
        module: EVENTS_MOD,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(eventsBundle)).digest('hex'),
        paths: ['event'],
        permissions: ['read', 'write'] as Array<'read' | 'write'>,
      },
    ];
    const makeTimestampPkg = (appId: string, persistedStartsAt: string): AppBuildPackage => ({
      ...writableBase,
      modules: eventsModules,
      manifest: { ...writableBase.manifest, appId, bindings: eventsBindings },
      verificationChecks: [
        {
          id: 'create-event-time',
          description: 'Save event at 09:00 UTC without accepting wrong same-day time',
          expectedOperation: 'create',
          expectedModule: EVENTS_MOD,
          expectedPath: 'event',
          steps: [
            { action: 'fill', target: 'Title', value: 'Morning Keynote' },
            { action: 'fill', target: 'Starts at', value: '2026-12-20T09:00:00Z' },
            { action: 'click', target: 'Save event', role: 'button' },
          ],
          expect: [
            { kind: 'text_visible', text: 'Morning Keynote' },
            { kind: 'text_visible', text: '2026-12-20T09:00:00Z' },
            { kind: 'no_alert_error' },
          ],
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(EVENTS_MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'event');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [optimistic, setOptimistic] = useState<Array<{ title: string; displayTime: string }>>([]);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setOptimistic(prev => [...prev, { title, displayTime: startsAt }]);
    await col.create.run({ title, startsAt: ${JSON.stringify(persistedStartsAt)} });
    setTitle('');
    setStartsAt('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Event Time App</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label>Starts at<input required value={startsAt} onChange={e => setStartsAt(e.target.value)} /></label>
        <button type="submit">Save event</button>
      </form>
      <ul>
        {records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}
        {optimistic.map((o, i) => <li key={i}>{o.title} · {o.displayTime}</li>)}
      </ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    });

    const wrongHourReport = await verifyIntent(makeTimestampPkg('app-time-wrong-hour', '2026-12-20T12:00:00Z'));
    assert.equal(
      wrongHourReport.verification.status,
      'failed',
      'Same-day wrong clock time (12:00Z vs 09:00Z) must fail verification',
    );
    const wrongDayReport = await verifyIntent(makeTimestampPkg('app-time-wrong-day', '2026-12-21T09:00:00Z'));
    assert.equal(wrongDayReport.verification.status, 'failed', 'Next-day timestamp must fail verification');
    const exactUtcReport = await verifyIntent(makeTimestampPkg('app-time-exact-utc', '2026-12-20T09:00:00Z'));
    assert.equal(exactUtcReport.verification.status, 'verified', 'Exact UTC instant must pass');
    const equivOffsetReport = await verifyIntent(
      makeTimestampPkg('app-time-equiv-offset', '2026-12-20T04:00:00-05:00'),
    );
    assert.equal(equivOffsetReport.verification.status, 'verified', 'Equivalent instant in -05:00 offset must pass');

    // 10. <input type="datetime-local"> strips offsets from planner value (e.g. -05:00 -> 09:00 local)
    //     and formats rendered dates for humans ("Dec 20, 2026") — MUST PASS while still catching wrong times!
    const datetimeLocalPkg: AppBuildPackage = {
      ...writableBase,
      modules: eventsModules,
      manifest: { ...writableBase.manifest, appId: 'app-datetime-local-ok', bindings: eventsBindings },
      verificationChecks: [
        {
          id: 'create-datetime-local-event',
          description: 'Save event via datetime-local input with human-formatted UI date',
          expectedOperation: 'create',
          expectedModule: EVENTS_MOD,
          expectedPath: 'event',
          steps: [
            { action: 'fill', target: 'Title', value: 'Launch Party' },
            { action: 'fill', target: 'Starts at', value: '2026-12-20T09:00:00-05:00' },
            { action: 'click', target: 'Save event', role: 'button' },
          ],
          expect: [
            { kind: 'text_visible', text: 'Launch Party' },
            { kind: 'text_visible', text: '2026-12-20T09:00:00-05:00' },
            { kind: 'no_alert_error' },
          ],
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(EVENTS_MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'event');
  const { records } = useStore(col);
  const [title, setTitle] = useState('');
  const [startsAt, setStartsAt] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await col.create.run({ title, startsAt });
    setTitle('');
    setStartsAt('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Schedule</h1>
      <form onSubmit={onSubmit}>
        <label>Title<input required value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label>Starts at<input type="datetime-local" required value={startsAt} onChange={e => setStartsAt(e.target.value)} /></label>
        <button type="submit">Save event</button>
      </form>
      <ul>
        {records.map(r => (
          <li key={r.record.id}>
            {String((r.value as any).title || '')} · Dec 20, 2026
          </li>
        ))}
      </ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const dtLocalReport = await verifyIntent(datetimeLocalPkg);
    assert.equal(
      dtLocalReport.verification.status,
      'verified',
      'datetime-local with offset planner value and human-formatted date must pass',
    );

    // 11. Legitimate upsert (updateRecord on pre-seeded demo fixture) satisfies expectedOperation:"create"
    //     on the exact expected module + path (e.g. Events RSVP update on event/response)!
    const upsertCheckPkg: AppBuildPackage = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-upsert-create-ok' },
      verificationChecks: [
        {
          id: 'upsert-task',
          description: 'Upsert task record when demo fixture already exists',
          expectedOperation: 'create',
          expectedModule: MOD,
          expectedPath: 'task',
          steps: [{ action: 'click', target: 'Mark done', role: 'button' }],
          expect: [{ kind: 'text_visible', text: 'Saved state' }, { kind: 'no_alert_error' }],
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(MOD)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(MOD, 'task');
  const { records } = useStore(col);
  const [saved, setSaved] = useState(false);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onClick = async () => {
    const first = records[0];
    if (!first) return;
    await col.patch.run({ id: first.record.id, patch: { state: 'done' } });
    setSaved(true);
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Upsert Task</h1>
      <button type="button" onClick={onClick}>Mark done</button>
      {saved && <p>Saved state</p>}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}</ul>
    </main>
  );
}`,
        css: writableBase.source.css,
      },
    };
    const upsertReport = await verifyIntent(upsertCheckPkg);
    assert.equal(
      upsertReport.verification.status,
      'verified',
      'Upsert updateRecord on exact expected module/path must satisfy create check',
    );
    // Confirm identical source builds were actually reused (14 cases -> 12 distinct builds, inlineResetPkg reused 3x).
    assert.equal(distCache.size, 12);
  } finally {
    await closeWithTimeout(() => browser.close(), 5_000);
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('Finding K: inner Playwright navigation TimeoutError in runAppIntentChecks propagates instead of becoming navigation_error', async () => {
  const timeoutErr = Object.assign(new Error('page.goto: Timeout 10000ms exceeded.'), { name: 'TimeoutError' });
  const fakePage = {
    goto: async () => {
      throw timeoutErr;
    },
  } as any;

  await assert.rejects(
    () =>
      runAppIntentChecks(
        fakePage,
        'http://127.0.0.1:4321',
        [
          {
            id: 'inner-timeout-check',
            description: 'Should propagate TimeoutError',
            steps: [{ action: 'click', target: 'Add', role: 'button' }],
            expect: [{ kind: 'no_alert_error' }],
          },
        ],
        {
          isTimedOut: () => false,
          waitForSettled: async () => {},
          getUncaughtErrorCount: () => 0,
          getLatestUncaughtError: () => undefined,
        },
      ),
    (err: unknown) => err === timeoutErr,
    'Inner navigation TimeoutError must propagate so outer verifier marks APP_VERIFICATION_TIMEOUT (0 source repairs)',
  );
});

test('evaluateExpectation text_absent retries briefly for async DOM removal before failing', async () => {
  let checks = 0;
  const fakePage = {
    evaluate: async () => {
      checks += 1;
      const text = checks < 3 ? 'Old Item Still Removing' : 'Empty list';
      return {
        text,
        fingerprint: text,
        visibleAlerts: [],
        capturedInvalidEvents: [],
        runtimeError: undefined,
        visibleMaps: 0,
        nonCollapsedMaps: 0,
        markerCount: 0,
        demoWrites: 0,
        demoWriteLog: [],
      };
    },
    waitForTimeout: async () => {},
  } as any;

  const failure = await evaluateExpectation(
    fakePage,
    { kind: 'text_absent', text: 'Old Item Still Removing' },
    { beforeFingerprint: 'before', writeLike: true, writeConfirmed: true, sawIntermediateDomChange: true },
  );
  assert.equal(failure, undefined, 'text_absent must succeed once text disappears within retry window');
  assert.equal(checks, 3);
});
