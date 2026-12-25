import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { closeDistServer, launchHeadlessChromium, startDistServer } from './microapps/screenshots/browser.js';
import { createScreenshotCollector, extractFixtureDisplayTokens } from './microapps/screenshots/capture.js';
import {
  captureAppPreviewsWithReport,
  closeWithTimeout,
  DESKTOP_VIEWPORT,
  formatRuntimeIssuesForRepair,
  MOBILE_VIEWPORT,
  sanitizePreviewScreenshots,
} from './microapps/screenshots/index.js';
import {
  createMapTabsBuildPackage,
  makeBuildPackage,
  MAP_CANVAS_TSX,
  withTempDir,
  writeArtifactFiles,
} from './test-support/microapp-test-harness.js';

const TASKS_URI = findModule('tasks')!.bundle.definition.module;
const EVENTS_BUNDLE = findModule('events')!.bundle;
const EVENTS_URI = EVENTS_BUNDLE.definition.module;

test('sanitizePreviewScreenshots drops invalid entries, preserves viewport metadata, and keeps valid JPEGs within limits', () => {
  const jpegData = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  const cleaned = sanitizePreviewScreenshots([
    null,
    { id: '../bad', caption: 'Bad', width: 100, height: 100, mimeType: 'image/jpeg', data: jpegData },
    {
      id: 'desktop-overview',
      caption: 'Desktop · Overview (sample data)',
      width: 1280,
      height: 800,
      viewport: 'desktop',
      mimeType: 'image/jpeg',
      data: jpegData,
    },
    {
      id: 'mobile-overview',
      caption: 'Mobile · Overview (sample data)',
      width: 390,
      height: 844,
      viewport: 'mobile',
      mimeType: 'image/jpeg',
      data: jpegData,
    },
    {
      id: 'unknown-vp',
      caption: 'Legacy shot',
      width: 1280,
      height: 800,
      viewport: 'tablet',
      mimeType: 'image/jpeg',
      data: jpegData,
    },
    {
      id: 'too-big',
      caption: 'Too Big',
      width: 1280,
      height: 800,
      mimeType: 'image/jpeg',
      data: Buffer.alloc(410_000, 1).toString('base64'),
    },
  ]);
  assert.equal(cleaned.length, 3);
  assert.deepEqual(
    cleaned.map(s => [s.id, s.viewport]),
    [
      ['desktop-overview', 'desktop'],
      ['mobile-overview', 'mobile'],
      ['unknown-vp', undefined],
    ],
  );
});

test('MicroAppArtifactStore captures desktop, mobile, interactive view, dark mode, and connect-screen demo screenshots without changing artifact digest', async () => {
  await withTempDir('briand-shots-', async baseDir => {
    const plainStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'plain'),
      useBwrap: false,
      capturePreviews: false,
    });
    const shotStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'shots'),
      useBwrap: false,
      capturePreviews: true,
    });
    const pkg = createMapTabsBuildPackage();
    const [plain, withShots] = [await plainStore.build(pkg), await shotStore.build(pkg)];

    assert.equal(plain.previews, undefined);
    assert.equal(withShots.digest, plain.digest);
    assert.equal(withShots.versionId, plain.versionId);
    assert.ok(
      (withShots.previews?.length ?? 0) >= 4,
      `Expected >= 4 preview screenshots, got ${withShots.previews?.length ?? 0}`,
    );

    for (const shot of withShots.previews!) {
      assert.equal(shot.mimeType, 'image/jpeg');
      assert.ok(shot.viewport === 'desktop' || shot.viewport === 'mobile');
      const expectedDims = shot.viewport === 'mobile' ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT;
      assert.equal(shot.width, expectedDims.width);
      assert.equal(shot.height, expectedDims.height);
      const bytes = Buffer.from(shot.data, 'base64');
      assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8]);
    }

    assert.ok(withShots.previews!.some(shot => shot.id === 'desktop-overview' && shot.viewport === 'desktop'));
    assert.ok(withShots.previews!.some(shot => shot.id === 'mobile-overview' && shot.viewport === 'mobile'));
    assert.ok(withShots.previews!.some(shot => /map/i.test(shot.caption) && shot.viewport === 'desktop'));
    assert.ok(withShots.previews!.some(shot => shot.id === 'desktop-dark'));
    assert.ok(withShots.previews!.some(shot => shot.id === 'connect-screen'));

    const persisted = await shotStore.read(withShots.appId, withShots.versionId);
    assert.equal(persisted.previews?.length, withShots.previews!.length);
    assert.equal(persisted.digest, plain.digest);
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
      useBwrap: false,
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

test('MicroAppArtifactStore captures interactive map/tab previews and rejects empty maps or missing demo data', async () => {
  await withTempDir('briand-structural-checks-', async baseDir => {
    const store = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'shots'),
      useBwrap: false,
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
    assert.ok((built.previews?.length ?? 0) >= 4);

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
        useBwrap: false,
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
        useBwrap: false,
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
      useBwrap: false,
      capturePreviews: false,
    });
    const verifyingStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'verifying'),
      useBwrap: false,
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

test('createScreenshotCollector steps down JPEG quality (78 -> 60 -> 40) and Dock Refresh + useDataSource handle crashes/races', async () => {
  const [qs, shots]: [number[], any[]] = [[], []];
  const shot = async ({ quality: q }: any) => (qs.push(q), Buffer.alloc(q > 40 ? 450_000 : 180_000));
  const take = createScreenshotCollector({ shots, maxScreenshots: 4, isTimedOut: () => false });
  assert.equal(await take({ screenshot: shot } as any, 'desktop-overview', 'D', 'desktop', DESKTOP_VIEWPORT), true);
  assert.deepEqual([qs, shots.length], [[78, 60, 40], 1]);

  await withTempDir('briand-dock-', async dir => {
    const store = new MicroAppArtifactStore({ rootDir: join(dir, 'a'), useBwrap: false, capturePreviews: false });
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
      useBwrap: false,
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
