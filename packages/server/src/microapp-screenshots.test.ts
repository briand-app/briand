import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { findModule } from '@briand/shared/module-directory';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { closeDistServer, launchHeadlessChromium, startDistServer } from './microapps/screenshots/browser.js';
import { extractFixtureDisplayTokens } from './microapps/screenshots/capture.js';
import {
  captureAppPreviewsWithReport,
  closeWithTimeout,
  DESKTOP_VIEWPORT,
  formatRuntimeIssuesForRepair,
  MOBILE_VIEWPORT,
} from './microapps/screenshots/index.js';
import { makeBuildPackage, withTempDir, writeArtifactFiles } from './test-support/microapp-test-harness.js';

const TASKS_URI = findModule('tasks')!.bundle.definition.module;
const EVENTS_BUNDLE = findModule('events')!.bundle;
const EVENTS_URI = EVENTS_BUNDLE.definition.module;

const MAP_CANVAS_TSX = `function MapCanvas() {
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    L.circleMarker([25.7743, -80.1918], { radius: 8 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  return <div ref={mapEl} className="map-canvas" />;
}`;

const MAP_TABS_CSS = `
:root { --bg: #fbf8f2; --ink: #17182b; --card: #ffffff; }
:root[data-theme="dark"] { --bg: #12151f; --ink: #f3f0e8; --card: #1d2230; }
.app-shell { font-family: system-ui, sans-serif; padding: 20px; background: var(--bg); color: var(--ink); min-height: 100dvh; }
.splash-screen { font-family: system-ui, sans-serif; min-height: 100dvh; display: grid; place-content: center; gap: 12px; background: #14242b; color: #f7efe2; text-align: center; padding: 24px; }
header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; gap: 12px; flex-wrap: wrap; }
nav { display: flex; gap: 8px; }
li { background: var(--card); padding: 10px 12px; border-radius: 8px; margin-bottom: 8px; }
.map-canvas { width: 100%; height: 520px; border-radius: 12px; border: 1px solid #d5cebe; }
@media (max-width: 768px) { .app-shell { padding: 14px; } .map-canvas { height: 360px; } }
`;

function createMapTabsBuildPackage(
  options: {
    appId?: string;
    permissions?: Array<'read' | 'write' | 'delete'>;
    dataSources?: AppBuildPackage['manifest']['dataSources'];
    requireWalletUi?: boolean;
    tsx?: string;
    css?: string;
  } = {},
): AppBuildPackage {
  const bundle = findModule('tasks')!.bundle;
  const uri = bundle.definition.module;
  const defaultTsx = `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore, appMeta } from './runtime';
${MAP_CANVAS_TSX}
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection('${uri}', 'task'));
  const [tab, setTab] = useState<'list' | 'map'>('list');
  if (!conn.isConnected) {
    return (
      <main className="splash-screen">
        <h1>{appMeta.name}</h1><p>{appMeta.description}</p>
        <button type="button" onClick={() => void conn.connect()}>Connect wallet</button>
      </main>
    );
  }
  return (
    <main className="app-shell">
      <header>
        <h1>{appMeta.name}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
      </header>
      {tab === 'list' ? (
        <section><h2>Overview Stops ({records.length})</h2><ul>{records.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)}</li>)}</ul></section>
      ) : (
        <section><MapCanvas /></section>
      )}
    </main>
  );
}`;
  return makeBuildPackage({
    appId: options.appId ?? 'app-preview-shot-test',
    name: 'Trip Map Planner',
    description: 'Plan stops on a map and switch views.',
    modules: [{ bundle, paths: ['task'], permissions: options.permissions ?? ['read'] }],
    dataSources: options.dataSources ?? [
      {
        id: 'tiles',
        label: 'Esri ArcGIS World Topo Tiles',
        purpose: 'display interactive map tiles',
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
        format: 'text',
      },
    ],
    ...(options.requireWalletUi !== undefined ? { requireWalletUi: options.requireWalletUi } : {}),
    tsx: options.tsx ?? defaultTsx,
    css: options.css ?? MAP_TABS_CSS,
  });
}

test('MicroAppArtifactStore runs desktop, mobile, interactive view, and connect-screen headless verification without changing artifact digest', async () => {
  await withTempDir('briand-shots-', async baseDir => {
    const plainStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'plain'),
      capturePreviews: false,
    });
    const verifiedStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'verified'),
      capturePreviews: true,
    });
    const pkg = createMapTabsBuildPackage({ requireWalletUi: true });
    const [plain, verified] = [await plainStore.build(pkg), await verifiedStore.build(pkg)];

    assert.equal(plain.verification?.status, 'skipped');
    assert.equal(verified.digest, plain.digest);
    assert.equal(verified.versionId, plain.versionId);
    assert.equal('previews' in verified, false);
    assert.equal(verified.verification?.status, 'verified');
    assert.equal(verified.verification?.structuralPassed, true);
    assert.deepEqual(verified.verification?.requiredViews, [
      { id: 'desktop-overview', completed: true },
      { id: 'mobile-overview', completed: true },
      { id: 'connect-screen', completed: true },
    ]);

    const persisted = await verifiedStore.read(verified.appId, verified.versionId);
    assert.equal(persisted.digest, plain.digest);
    assert.deepEqual(persisted.verification, verified.verification);
  });
});

test('formatRuntimeIssuesForRepair highlights blocking runtime diagnostics cleanly', () => {
  const formatted = formatRuntimeIssuesForRepair([
    { severity: 'error', code: 'PAGE_ERROR', message: 'Uncaught TypeError: Cannot read properties of undefined' },
    {
      severity: 'error',
      code: 'RUNAWAY_FETCH_LOOP',
      message: 'Runaway network loop detected: https://photon.komoot.io/api/?q=Miami was requested 9 times',
    },
  ]);
  assert.match(formatted, /failed headless runtime verification/i);
  assert.match(formatted, /1\. \[PAGE_ERROR\]/);
  assert.match(formatted, /2\. \[RUNAWAY_FETCH_LOOP\]/);
});

test('MicroAppArtifactStore rejects apps with runaway fetch loops, collapsed Leaflet maps, or severe mobile overflow during headless verification', async () => {
  await withTempDir('briand-runtime-checks-', async baseDir => {
    const store = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'shots'),
      capturePreviews: true,
    });

    // 1. Runaway fetch loop + collapsed 0px Leaflet map + severe mobile horizontal overflow.
    const buggyLayoutAndLoop = createMapTabsBuildPackage({
      appId: 'app-runtime-defect-loop',
      tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet'; import 'leaflet/dist/leaflet.css';
import { useEnboxConnection } from '@enbox/react'; import { appMeta } from './runtime';
export default function App() {
  const conn = useEnboxConnection();
  const [busy, setBusy] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!appMeta.demo || !conn.isConnected || busy) return;
    setBusy(true);
    fetch('https://photon.komoot.io/api/?q=Looping+Venue+Miami&limit=1').catch(() => {}).finally(() => { setTimeout(() => setBusy(false), 30); });
  }, [conn.isConnected, busy]);
  useEffect(() => {
    if (!mapRef.current) return;
    const map = L.map(mapRef.current).setView([25.7743, -80.1918], 12);
    return () => { map.remove(); };
  }, []);
  if (!conn.isConnected) return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  return <main className="wide-shell"><h1>Broken Map & Loop</h1><div ref={mapRef} className="collapsed-map" /><div className="too-wide">Wide overflowing content</div></main>;
}`,
      css: '.wide-shell{font-family:system-ui,sans-serif;padding:16px}.collapsed-map{width:100%;height:0px}.too-wide{width:920px}',
    });

    await assert.rejects(store.build(buggyLayoutAndLoop), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError, `Expected MicroAppBuildError, got ${String(err)}`);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[RUNAWAY_FETCH_LOOP\]/);
      assert.match(err.message, /\[COLLAPSED_MAP\]/);
      assert.match(err.message, /\[MOBILE_OVERFLOW\]/);
      return true;
    });

    // 2. Uncaught runtime crash + blank render.
    const crashingApp = createMapTabsBuildPackage({
      appId: 'app-runtime-defect-crash',
      tsx: `import { useEnboxConnection } from '@enbox/react';
export default function App() {
  const conn = useEnboxConnection();
  if (!conn.isConnected) return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  const missing: { nested?: { title: string } } = {};
  return <main>{missing.nested!.title}</main>;
}`,
      css: 'main{padding:16px}',
    });

    await assert.rejects(store.build(crashingApp), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError, `Expected MicroAppBuildError, got ${String(err)}`);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[PAGE_ERROR\]/);
      return true;
    });
  });
});

test('extractFixtureDisplayTokens filters non-display fields', () => {
  const extracted = extractFixtureDisplayTokens({
    'https://enbox.id/modules/events/v1#event': [
      {
        id: 'demo-1',
        data: {
          title: 'Design Review',
          startsAt: '2026-06-10T10:00:00Z',
          location: 'Downtown Arts District, 200 E Flagler St, Miami, FL',
          url: 'https://example.com/item-1',
          count: 42,
        },
      },
    ],
  });
  assert.equal(extracted.recordCount, 1);
  assert.ok(extracted.tokens.includes('Design Review'));
  assert.ok(extracted.tokens.includes('Downtown Arts District'));
  assert.ok(!extracted.tokens.some(token => token.includes('2026-06-10') || token.includes('https://')));
});

test('MicroAppArtifactStore verifies interactive map/tab views and rejects empty maps or missing demo data', async () => {
  await withTempDir('briand-structural-checks-', async baseDir => {
    const store = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'shots'),
      capturePreviews: true,
    });

    const interactivePkg = createMapTabsBuildPackage({
      appId: 'app-structural-passing',
      permissions: ['read', 'write'],
      tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet'; import 'leaflet/dist/leaflet.css';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore, appMeta } from './runtime';
${MAP_CANVAS_TSX}
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection('${TASKS_URI}', 'task');
  const { records } = useStore(col);
  const [tab, setTab] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState('');
  const [state, setState] = useState('todo');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState('');
  if (!conn.isConnected) return <main className="splash-screen"><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  const filtered = records.filter(r => !query.trim() || String(r.value.title ?? '').toLowerCase().includes(query.trim().toLowerCase()));
  const onSave = async (e: React.FormEvent) => {
    e.preventDefault(); setFormError('');
    try {
      await col.create.run({ title: title.trim(), state, ...(notes.trim() ? { notes: notes.trim() } : {}) });
      setTitle(''); setNotes(''); setShowForm(false);
    } catch (err) { setFormError(err instanceof Error ? err.message : 'Save failed'); }
  };
  return (
    <main className="app-shell">
      <header>
        <h1>{appMeta.name}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
        <button type="button" onClick={() => setShowForm(v => !v)}>Add Task</button>
      </header>
      {showForm && (
        <form onSubmit={onSave}>
          <label>Title <input value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label>State <select value={state} onChange={e => setState(e.target.value)}><option value="todo">todo</option><option value="in-progress">in-progress</option><option value="done">done</option></select></label>
          <label>Notes <input value={notes} onChange={e => setNotes(e.target.value)} /></label>
          {formError && <div role="alert">{formError}</div>}
          <button type="submit">Save Task</button>
        </form>
      )}
      {tab === 'list' ? (
        <section>
          <input aria-label="Search tasks" placeholder="Search tasks" value={query} onChange={e => setQuery(e.target.value)} />
          <ul>{filtered.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)} · {String(r.value.state ?? '')}</li>)}</ul>
        </section>
      ) : (
        <section><MapCanvas /></section>
      )}
    </main>
  );
}`,
    });

    const built = await store.build(interactivePkg);
    assert.equal(built.verification?.status, 'verified');
    assert.equal(built.verification?.structuralPassed, true);
    assert.deepEqual(built.verification?.requiredViews, [
      { id: 'desktop-overview', completed: true },
      { id: 'mobile-overview', completed: true },
    ]);

    // 2. Empty non-collapsed map + missing demo data grounding (hardcoded UI ignoring useStore).
    const emptyMapAndDataPkg = createMapTabsBuildPackage({
      appId: 'app-intent-empty-map',
      tsx: `import { useEffect, useRef } from 'react';
import L from 'leaflet'; import 'leaflet/dist/leaflet.css';
import { useEnboxConnection } from '@enbox/react';
export default function App() {
  const conn = useEnboxConnection();
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  if (!conn.isConnected) return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  return <main className="app-shell"><h1>Hardcoded Empty Map</h1><p>No records rendered here.</p><div ref={mapEl} className="map-canvas" /></main>;
}`,
    });

    await assert.rejects(store.build(emptyMapAndDataPkg), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[EMPTY_MAP\]/);
      assert.match(err.message, /\[MISSING_DEMO_DATA\]/);
      assert.match(err.message, /useStore\(app\.collection/);
      assert.doesNotMatch(err.message, /useRecords|useChildRecords|wallet\.demo/);
      return true;
    });
  });
});

test('closeWithTimeout bounds hung teardown promises and swallows sync and async cleanup errors without hanging', async () => {
  assert.equal(await closeWithTimeout(async () => {}, 100), true);
  assert.equal(
    await closeWithTimeout(async () => {
      throw new Error('already closed');
    }, 100),
    true,
  );
  assert.equal(
    await closeWithTimeout(() => {
      throw new Error('sync throw');
    }, 100),
    true,
  );
  const started = performance.now();
  assert.equal(await closeWithTimeout(() => new Promise(() => {}), 30), false);
  assert.ok(performance.now() - started < 1_500);
});

test('captureAppPreviewsWithReport never passes on Chromium launch failure or partial timeout', async () => {
  await withTempDir('briand-verifier-truth-', async baseDir => {
    const prevExec = process.env.ENBOX_SCREENSHOT_CHROMIUM;
    try {
      const store = new MicroAppArtifactStore({
        rootDir: join(baseDir, 'artifacts'),
        capturePreviews: true,
      });

      // 1. Missing / failing Chromium executable rejects with APP_VERIFIER_UNAVAILABLE (503), never a clean pass.
      process.env.ENBOX_SCREENSHOT_CHROMIUM = '/bin/false';
      await assert.rejects(store.build(createMapTabsBuildPackage({ appId: 'app-verifier-missing-chrome' })), err => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_VERIFIER_UNAVAILABLE');
        assert.equal(err.status, 503);
        assert.equal(err.verification?.status, 'unavailable');
        return true;
      });
      if (prevExec === undefined) delete process.env.ENBOX_SCREENSHOT_CHROMIUM;
      else process.env.ENBOX_SCREENSHOT_CHROMIUM = prevExec;

      // 2. Partial timeout MUST classify as unavailable / timedOut (never misclassified as a pure source defect).
      const noPreviewStore = new MicroAppArtifactStore({
        rootDir: join(baseDir, 'no-preview'),
        capturePreviews: false,
      });
      const builtBase = await noPreviewStore.build(createMapTabsBuildPackage());
      const partialDistDir = join(baseDir, 'partial-timeout-dist');
      await writeArtifactFiles(partialDistDir, builtBase.files);
      const report = await captureAppPreviewsWithReport(partialDistDir, { timeoutMs: 300 });
      assert.equal(report.verification.status, 'unavailable', 'Timeout must always classify as unavailable');
      assert.equal(report.verification.timedOut, true);
      assert.equal(report.verification.infrastructureError?.code, 'APP_VERIFICATION_TIMEOUT');
    } finally {
      if (prevExec === undefined) delete process.env.ENBOX_SCREENSHOT_CHROMIUM;
      else process.env.ENBOX_SCREENSHOT_CHROMIUM = prevExec;
    }
  });
});

test('published microapp CSP forbids blob: workers and startDistServer enforces dist/_headers during Playwright verification', async () => {
  await withTempDir('briand-csp-verify-', async baseDir => {
    const buildOnlyStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'build-only'),
      capturePreviews: false,
    });
    const verifyingStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'verifying'),
      capturePreviews: true,
    });

    // 1. Built _headers tightens worker-src strictly to 'self' (no blob:).
    const built = await buildOnlyStore.build(createMapTabsBuildPackage());
    const headersFile = built.files.find(f => f.path === '_headers');
    assert.ok(headersFile, 'built artifact must include _headers');
    const headersText = Buffer.from(headersFile.data, 'base64').toString('utf8');
    assert.match(headersText, /worker-src 'self';/);
    assert.doesNotMatch(headersText, /worker-src[^;]*blob:/);

    // 2. startDistServer applies CSP from dist/_headers, hides /_headers itself, and works when dist/_headers is absent.
    const distWithHeaders = join(baseDir, 'dist-with-headers');
    await writeArtifactFiles(distWithHeaders, built.files);
    const srv1 = await startDistServer(distWithHeaders);
    try {
      const res = await fetch(`${srv1.baseUrl}/`);
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /worker-src 'self';/);
      assert.doesNotMatch(csp, /worker-src[^;]*blob:/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await fetch(`${srv1.baseUrl}/_headers`)).status, 404, '/_headers must not be served');
    } finally {
      await closeDistServer(srv1.server);
    }

    const distWithoutHeaders = join(baseDir, 'dist-no-headers');
    await mkdir(distWithoutHeaders, { recursive: true });
    await writeFile(join(distWithoutHeaders, 'index.html'), '<!doctype html><main>ok</main>', 'utf8');
    const srv2 = await startDistServer(distWithoutHeaders);
    try {
      const res = await fetch(`${srv2.baseUrl}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-security-policy'), null);
    } finally {
      await closeDistServer(srv2.server);
    }

    // 3. Playwright catches a blob: Worker CSP bypass attempt at verification time.
    const blobWorkerPkg = createMapTabsBuildPackage({
      appId: 'app-csp-blob-worker-test',
      dataSources: [],
      tsx: `import React, { useEffect } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection('${TASKS_URI}', 'task'));
  useEffect(() => {
    if (!conn.isConnected) return;
    const blob = new Blob(['self.postMessage("pwned")'], { type: 'application/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    return () => w.terminate();
  }, [conn.isConnected]);
  if (!conn.isConnected) return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  return <main><h1>Blob Worker Test</h1><ul>{records.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)}</li>)}</ul></main>;
}`,
      css: 'main{padding:16px}',
    });
    await assert.rejects(
      () => verifyingStore.build(blobWorkerPkg),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.match(err.message, /Content Security Policy|worker-src|SecurityError/i);
        return true;
      },
    );
  });
});

test('Dock Refresh recovers transient render crashes and useDataSource ignores stale/disconnected responses', async () => {
  await withTempDir('briand-dock-', async dir => {
    const store = new MicroAppArtifactStore({ rootDir: join(dir, 'a'), capturePreviews: false });
    let browser: Awaited<ReturnType<typeof launchHeadlessChromium>> | undefined;
    let server: Awaited<ReturnType<typeof startDistServer>>['server'] | undefined;
    try {
      const pkg = createMapTabsBuildPackage({
        appId: 'app-dock-ds-check',
        dataSources: [
          {
            id: 'slow',
            label: 'S',
            url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot',
            format: 'json',
            corsDirect: true,
          },
          {
            id: 'fast',
            label: 'F',
            url: 'https://api.coinbase.com/v2/prices/ETH-USD/spot',
            format: 'json',
            corsDirect: true,
          },
        ],
        tsx: `import React, { useState } from 'react'; import { useDataSource } from './runtime';
function Crash() { if (sessionStorage.getItem('ok') !== '1') throw new Error('Transient render boom'); return <main><h1>Recovered cleanly</h1></main>; }
function Ds() { const [s, setS] = useState<'slow' | 'fast'>('slow'); const { data, loading } = useDataSource<{ value: string }>(s); return <main><button id="fast" onClick={() => setS('fast')}>F</button><button id="slow" onClick={() => setS('slow')}>S</button><div id="ds">{loading ? 'loading' : 'idle'}:{data?.value ?? 'none'}</div></main>; }
export default function App() { return location.search.includes('demo=1') ? <Crash /> : <Ds />; }`,
      });
      const dist = join(dir, 'dist');
      await writeArtifactFiles(dist, (await store.build(pkg)).files);
      const srv = await startDistServer(dist);
      server = srv.server;
      browser = await launchHeadlessChromium(15_000, () => false);
      const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });

      const page = await ctx.newPage();
      await page.goto(`${srv.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[role="alert"]', { timeout: 10_000 });
      assert.match((await page.textContent('#runtime-status')) ?? '', /Transient render boom/);
      await page.evaluate(() => sessionStorage.setItem('ok', '1'));
      for (const sel of ['#runtime-dock-toggle', '#runtime-refresh']) await page.click(sel);
      await page.waitForSelector('#app h1', { timeout: 10_000 });
      assert.equal(await page.textContent('#app h1'), 'Recovered cleanly');
      assert.equal(await page.textContent('#runtime-status'), 'Sample data preview');

      const dsCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT, serviceWorkers: 'block' });
      const dsPage = await dsCtx.newPage();
      let [releaseSlow, slowCount]: [() => void, number] = [() => {}, 0];
      const cors = { 'Access-Control-Allow-Origin': '*' };
      await dsPage.route('https://api.coinbase.com/**', async route => {
        const slow = route.request().url().includes('BTC-USD');
        if (slow) await new Promise<void>(r => ((slowCount += 1), (releaseSlow = r)));
        const body = JSON.stringify({ value: slow ? `stale-btc-${slowCount}` : 'fresh-eth' });
        await route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body });
      });
      await dsPage.route('**/host.js', r =>
        r.fulfill({ status: 200, contentType: 'application/javascript', body: '' }),
      );
      await dsPage.goto(`${srv.baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await dsPage.evaluate(
        `(async()=>{const[manifest,modules]=await Promise.all(['./manifest.json','./modules.json'].map(u=>fetch(u).then(r=>r.json())));const boot=(globalThis.__BRIAND_APP_BOOT__={manifest,modules,fixtures:{},demo:false,demoSplash:false});const{mountEnboxApp}=await import(new URL('./app.js',location.href).href);const ls=new Set(),ac=new AbortController();let snap=Object.freeze({phase:'connected',enbox:{connectedDid:'did:jwk:test'},session:{did:'did:jwk:test',identity:{name:'T'},signal:ac.signal},sync:{state:'idle',connectivity:'online'}});const conn={getSnapshot:()=>snap,subscribe:fn=>(ls.add(fn),()=>ls.delete(fn)),initialize:async()=>snap,connect:async()=>snap,connectVault:async()=>snap,refresh:async()=>snap,refreshDwnEndpoints:async()=>snap,retryRemote:async()=>snap,dispose:async()=>ac.abort(),disconnect:async()=>{snap=Object.freeze({phase:'disconnected'});ls.forEach(fn=>fn(snap));return snap;}};globalThis.__disconnect=()=>conn.disconnect();mountEnboxApp(document.getElementById('app'),boot,{manifest:{modules:[]},connection:conn,subscribe:()=>()=>{},store:()=>({}),initialize:async()=>snap,dispose:()=>conn.dispose()});})()`,
      );
      const w = (v: string) =>
        dsPage.waitForFunction(x => document.getElementById('ds')?.textContent?.startsWith(x), v);
      const flush = () => (releaseSlow(), dsPage.waitForTimeout(100));
      await w('loading:none');
      await dsPage.click('#fast');
      await w('idle:fresh-eth');
      await flush();
      assert.equal(await dsPage.textContent('#ds'), 'idle:fresh-eth');
      await dsPage.click('#slow');
      await w('loading:');
      await dsPage.evaluate(() => (globalThis as any).__disconnect());
      await flush();
      assert.equal(await dsPage.locator('#ds').count(), 0);
    } finally {
      if (browser) await closeWithTimeout(() => browser!.close(), 5_000);
      if (server) await closeDistServer(server);
    }
  });
});

test('#runtime-dock renders a collapsible corner status pill on desktop and mobile while layered drawers submit cleanly', async () => {
  await withTempDir('briand-dock-pill-', async dir => {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      capturePreviews: true,
    });
    const futureDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const pkg = makeBuildPackage({
      appId: 'app-harden-dock-pill',
      name: 'Crowded Drawer App',
      description: 'Tests collapsible corner dock pill on desktop and mobile.',
      modules: [{ bundle: EVENTS_BUNDLE, paths: ['event'], permissions: ['read', 'write'] }],
      requireWalletUi: true,
      requiredWrites: [{ module: EVENTS_URI, path: 'event', operation: 'create' }],
      tsx: `import React, { useState } from 'react';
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
      <h1>Crowded Drawer App</h1>
      <button type="button" onClick={() => setOpen(true)}>Add event</button>
      <ul>{records.map(r => <li key={r.record.id}>{String(r.value.title)}</li>)}</ul>
      {open ? (
        <div role="dialog" className="crowded-drawer">
          <form onSubmit={submit} className="drawer-form">
            <label>Title<input value={title} onChange={e => setTitle(e.target.value)} required /></label>
            <label>Date<input type="date" value={date} onChange={e => setDate(e.target.value)} required /></label>
            <div className="bar bottom-bar"><button type="button" onClick={() => setOpen(false)}>Cancel</button><button type="submit">Save event</button></div>
          </form>
        </div>
      ) : null}
    </main>
  );
}`,
      css: `main{padding:20px 20px 72px;font-family:system-ui}.crowded-drawer{position:fixed;inset:0;z-index:20;background:#fff;display:flex;flex-direction:column;justify-content:space-between}.bar{display:flex;justify-content:space-between;gap:8px;padding:12px}.bar button{flex:1;padding:12px 8px}.drawer-form{flex:1;display:flex;flex-direction:column;justify-content:space-between;padding:16px}`,
    });

    const built = await store.build(pkg);
    assert.equal(built.verification?.status, 'verified');

    const dist = join(dir, 'dist');
    await writeArtifactFiles(dist, built.files);
    const srv = await startDistServer(dist);
    const browser = await launchHeadlessChromium(15_000, () => false);
    try {
      for (const viewport of [DESKTOP_VIEWPORT, MOBILE_VIEWPORT]) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        await page.goto(`${srv.baseUrl}/?demo=1`, { waitUntil: 'networkidle' });
        const toggle = page.locator('#runtime-dock-toggle');
        const menu = page.locator('#runtime-dock-menu');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        assert.equal(await menu.isHidden(), true);
        await toggle.click();
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await menu.isVisible(), true);
        await page.keyboard.press('Escape');
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
        assert.equal(await menu.isHidden(), true);

        await page.getByRole('button', { name: 'Add event' }).click();
        await page.getByLabel('Title').fill(`Real Click ${viewport.width}`);
        await page.getByLabel('Date').fill(futureDate);
        await page.getByRole('button', { name: 'Save event' }).click({ timeout: 3000 });
        await page.getByText(`Real Click ${viewport.width}`).waitFor({ timeout: 3000 });
        await context.close();
      }
    } finally {
      await closeWithTimeout(() => browser.close(), 5_000);
      await closeDistServer(srv.server);
    }
  });
});

test('MicroAppArtifactStore captures thorough desktop and mobile dummy-data JPEG screenshots across all views and preserves digest', async () => {
  await withTempDir('briand-full-shots-', async baseDir => {
    const plainStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'plain'), capturePreviews: false });
    const shotStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'shots'),
      capturePreviews: true,
      capturePreviewImages: true,
    });
    const pkg = {
      ...createMapTabsBuildPackage({ appId: 'app-all-screens-shots', requireWalletUi: true }),
      fixtureDate: '2026-12-29',
    };

    const plain = await plainStore.build(pkg);
    const built = await shotStore.build(pkg);

    assert.equal(built.digest, plain.digest);
    assert.equal(built.verification?.status, 'verified');
    assert.ok(built.previews && built.previews.length >= 6, `expected >=6 previews, got ${built.previews?.length}`);

    const ids = new Set(built.previews.map(p => p.id));
    assert.ok(ids.has('desktop-overview'));
    assert.ok(ids.has('mobile-overview'));
    assert.ok(ids.has('desktop-view-1'));
    assert.ok(ids.has('mobile-view-1'));
    assert.ok(ids.has('desktop-connect'));
    assert.ok(ids.has('mobile-connect'));

    for (const shot of built.previews) {
      assert.equal(shot.mimeType, 'image/jpeg');
      const raw = Buffer.from(shot.dataBase64, 'base64');
      assert.equal(raw[0], 0xff);
      assert.equal(raw[1], 0xd8);
      assert.ok(raw.byteLength > 1000);
    }

    // Persisted artifact round-trips previews cleanly via read().
    const loaded = await shotStore.read(built.appId, built.versionId);
    assert.equal(loaded.previews?.length, built.previews.length);

    // Cold-restart rebuild via cacheVersionId stores under the requested DWN versionId even when
    // input differs (e.g. missing requiredWrites), so the second read hits cache without rebuilding.
    const coldStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'cold'), capturePreviews: false });
    const origVersionId = `v-${'a'.repeat(40)}`;
    let buildCalls = 0;
    const origBuild = coldStore.build.bind(coldStore);
    const { MicroAppService } = await import('./microapps/service.js');
    const coldVersion = {
      schemaVersion: 1 as const,
      appId: pkg.manifest.appId,
      versionId: origVersionId,
      manifest: pkg.manifest,
      createdAt: '2026-12-29T12:00:00.000Z',
      fixtureDate: '2026-12-29',
      artifactDigest: plain.digest,
      source: pkg.source,
    };
    const coldService = new MicroAppService(
      {
        capture: {
          records: async () => [{ data: coldVersion }],
          directory: async () => pkg.modules.map(m => ({ bundle: m })),
        },
        coordinator: {
          appArtifact: async (_owner: string, req: any) => {
            if (req.operation === 'read') return coldStore.read(req.appId, req.versionId);
            buildCalls += 1;
            return origBuild(
              { ...pkg, fixtureDate: req.package.fixtureDate },
              req.versionId || req.expectedDigest
                ? {
                    ...(req.versionId ? { cacheVersionId: req.versionId } : {}),
                    ...(req.expectedDigest ? { expectedDigest: req.expectedDigest } : {}),
                  }
                : undefined,
            );
          },
        },
      } as any,
      {},
    );
    const firstCold = await coldService.artifact('did:dht:owner', pkg.manifest.appId, origVersionId, {
      previewsOnly: true,
    });
    assert.equal(firstCold.versionId, origVersionId);
    assert.deepEqual(
      firstCold.files.map(file => file.path),
      ['manifest.json'],
      'previewsOnly must retain manifest.json so external dataSources remain visible',
    );
    const parsedManifest = JSON.parse(Buffer.from(firstCold.files[0]!.data, 'base64').toString('utf8')) as {
      dataSources?: Array<{ id: string }>;
    };
    assert.equal(parsedManifest.dataSources?.[0]?.id, 'tiles');
    assert.equal(buildCalls, 1);
    const secondCold = await coldService.artifact('did:dht:owner', pkg.manifest.appId, origVersionId, {
      previewsOnly: true,
    });
    assert.equal(secondCold.versionId, origVersionId);
    assert.equal(buildCalls, 1, 'second read after cold-restart rebuild must hit cache under origVersionId');

    // A digest-mismatched rebuild must reject consistently on consecutive previewsOnly calls and NEVER cache under origVersionId.
    const driftVersionId = `v-${'b'.repeat(40)}`;
    const driftVersion = { ...coldVersion, versionId: driftVersionId, artifactDigest: 'sha256:stale-template-digest' };
    const driftService = new MicroAppService(
      {
        capture: {
          records: async () => [{ data: driftVersion }],
          directory: async () => pkg.modules.map(m => ({ bundle: m })),
        },
        coordinator: {
          appArtifact: async (_owner: string, req: any) => {
            if (req.operation === 'read') return coldStore.read(req.appId, req.versionId);
            return origBuild(
              { ...pkg, fixtureDate: req.package.fixtureDate },
              {
                ...(req.versionId ? { cacheVersionId: req.versionId } : {}),
                ...(req.expectedDigest ? { expectedDigest: req.expectedDigest } : {}),
              },
            );
          },
        },
      } as any,
      {},
    );
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await assert.rejects(
        () => driftService.artifact('did:dht:owner', pkg.manifest.appId, driftVersionId, { previewsOnly: true }),
        (err: unknown) => {
          assert.equal((err as { code?: unknown })?.code, 'APP_ARTIFACT_MISMATCH');
          assert.match((err as Error).message, /needs to be rebuilt/i);
          return true;
        },
      );
    }
    await assert.rejects(() => coldStore.read(pkg.manifest.appId, driftVersionId), {
      code: 'APP_ARTIFACT_NOT_FOUND',
    });
  });
});

test('MicroAppService.artifact uses persisted fixtureDate across midnight restarts, preserves manifest.json in previewsOnly, and rejects digest drift consistently', async () => {
  const { MicroAppService } = await import('./microapps/service.js');
  const seenBuildFixtureDates: Array<string | undefined> = [];
  let rebuildDigest = 'sha256:expected-digest';
  const manifestJsonB64 = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      appId: 'app-restart-1',
      name: 'Midnight App',
      description: 'Crosses midnight UTC',
      bindings: [],
      dataSources: [{ id: 'weather', label: 'Weather API', url: 'https://api.weather.gov', format: 'json' }],
    }),
    'utf8',
  ).toString('base64');
  const storedVersion = {
    schemaVersion: 1 as const,
    appId: 'app-restart-1',
    versionId: 'v-midnight-1',
    manifest: {
      schemaVersion: 1 as const,
      appId: 'app-restart-1',
      name: 'Midnight App',
      description: 'Crosses midnight UTC',
      bindings: [],
      dataSources: [{ id: 'weather', label: 'Weather API', url: 'https://api.weather.gov', format: 'json' as const }],
    },
    // Build finished after midnight UTC, while fixtureDate was captured before midnight.
    createdAt: '2026-12-30T00:02:00.000Z',
    fixtureDate: '2026-12-29',
    artifactDigest: 'sha256:expected-digest',
    source: { tsx: 'export default function App() { return null; }', css: '' },
  };
  const fakeWorkspace = {
    capture: {
      records: async () => [{ data: storedVersion }],
      directory: async () => [],
    },
    coordinator: {
      appArtifact: async (_owner: string, req: any) => {
        if (req.operation === 'read') {
          const err = new Error('not found') as Error & { code?: string };
          err.code = 'APP_ARTIFACT_NOT_FOUND';
          throw err;
        }
        seenBuildFixtureDates.push(req.package.fixtureDate);
        return {
          appId: storedVersion.appId,
          versionId: 'v-rebuilt-after-upgrade',
          digest: rebuildDigest,
          createdAt: '2026-12-30T01:00:00.000Z',
          files: [
            { path: 'app.js', mimeType: 'application/javascript', data: 'QUFB' },
            { path: 'manifest.json', mimeType: 'application/json', data: manifestJsonB64 },
          ],
          previews: [
            {
              id: 'desktop-overview',
              label: 'Overview',
              viewport: 'desktop' as const,
              width: 1280,
              height: 800,
              mimeType: 'image/jpeg' as const,
              dataBase64: '/9j/4AAQSkZJRgABAQ==',
            },
          ],
        };
      },
    },
  } as any;

  const service = new MicroAppService(fakeWorkspace, {});

  // 1. Cold-restart rebuild passes stored fixtureDate ('2026-12-29'), NOT createdAt date ('2026-12-30'),
  //    normalizes versionId back to storedVersion.versionId, and keeps manifest.json (while dropping app.js) in previewsOnly.
  const exact = await service.artifact('did:dht:owner', storedVersion.appId, storedVersion.versionId);
  assert.equal(seenBuildFixtureDates[0], '2026-12-29');
  assert.equal(exact.versionId, storedVersion.versionId);
  assert.equal(exact.files.length, 2);

  const previewOk = await service.artifact('did:dht:owner', storedVersion.appId, storedVersion.versionId, {
    previewsOnly: true,
  });
  assert.equal(previewOk.versionId, storedVersion.versionId);
  assert.deepEqual(
    previewOk.files.map(file => file.path),
    ['manifest.json'],
  );
  assert.equal(previewOk.previews?.length, 1);

  // 2. When a worker image upgrade changes the rebuilt digest, BOTH full and consecutive previewsOnly requests reject
  //    with APP_ARTIFACT_MISMATCH so first-load and refresh behave identically.
  rebuildDigest = 'sha256:newer-worker-template-digest';
  await assert.rejects(() => service.artifact('did:dht:owner', storedVersion.appId, storedVersion.versionId), {
    code: 'APP_ARTIFACT_MISMATCH',
  });
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await assert.rejects(
      () => service.artifact('did:dht:owner', storedVersion.appId, storedVersion.versionId, { previewsOnly: true }),
      { code: 'APP_ARTIFACT_MISMATCH' },
    );
  }

  // 3. sanitizeAppPreviewScreenshots rejects non-JPEG headers and oversized dimensions.
  const { sanitizeAppPreviewScreenshots } = await import('@briand/shared/app-artifacts');
  const sanitized = sanitizeAppPreviewScreenshots([
    {
      id: 'bad-header',
      label: 'Bad',
      viewport: 'desktop',
      width: 1280,
      height: 800,
      mimeType: 'image/jpeg',
      dataBase64: 'AAAA',
    },
    {
      id: 'bad-dims',
      label: 'Huge',
      viewport: 'desktop',
      width: 9000,
      height: 800,
      mimeType: 'image/jpeg',
      dataBase64: '/9j/4AAQ',
    },
    {
      id: 'ok-jpeg',
      label: 'Overview',
      viewport: 'desktop',
      width: 1280,
      height: 800,
      mimeType: 'image/jpeg',
      dataBase64: '/9j/4AAQ',
    },
  ]);
  assert.deepEqual(
    sanitized?.map(s => s.id),
    ['ok-jpeg'],
  );
});
