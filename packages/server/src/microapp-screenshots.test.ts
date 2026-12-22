import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeAppVerificationChecks, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { extractFixtureDisplayTokens, runAppIntentChecks } from './microapp-intent-checks.js';
import {
  captureAppPreviewsWithReport,
  closeWithTimeout,
  DESKTOP_VIEWPORT,
  formatRuntimeIssuesForRepair,
  MOBILE_VIEWPORT,
  sanitizePreviewScreenshots,
} from './microapp-screenshots.js';
import { WorkerSandboxManager } from './worker-sandbox.js';

function createMapTabsBuildPackage(): AppBuildPackage {
  const bundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  const paths = protocolPaths(bundle);
  return {
    manifest: {
      schemaVersion: 1,
      appId: 'app-preview-shot-test',
      name: 'Trip Map Planner',
      description: 'Plan stops on a map and switch views.',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_PROTOCOL_URI,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['holding'],
          permissions: ['read'],
        },
      ],
      dataSources: [
        {
          id: 'tiles',
          label: 'Esri ArcGIS World Topo Tiles',
          purpose: 'display interactive map tiles',
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
          format: 'text',
        },
      ],
    },
    modules: [{ ...bundle, paths }],
    source: {
      tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore, appMeta } from './runtime';

function MapCanvas() {
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    L.circleMarker([25.7743, -80.1918], { radius: 8 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  return <div ref={mapEl} className="map-canvas" />;
}

export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection('${STOCKS_PROTOCOL_URI}', 'holding'));
  const [tab, setTab] = useState<'list' | 'map'>('list');

  if (!conn.isConnected) {
    return (
      <main className="splash-screen">
        <h1>{appMeta.name}</h1>
        <p>{appMeta.description}</p>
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
        <section>
          <h2>Overview Stops ({records.length})</h2>
          <ul>{records.map(r => <li key={r.record.id}>{String(r.value.symbol ?? r.record.id)}</li>)}</ul>
        </section>
      ) : (
        <section>
          <MapCanvas />
        </section>
      )}
    </main>
  );
}
`,
      css: `
:root { --bg: #fbf8f2; --ink: #17182b; --card: #ffffff; }
:root[data-theme="dark"] { --bg: #12151f; --ink: #f3f0e8; --card: #1d2230; }
.app-shell { font-family: system-ui, sans-serif; padding: 20px; background: var(--bg); color: var(--ink); min-height: 100dvh; }
.splash-screen { font-family: system-ui, sans-serif; min-height: 100dvh; display: grid; place-content: center; gap: 12px; background: #14242b; color: #f7efe2; text-align: center; padding: 24px; }
header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; gap: 12px; flex-wrap: wrap; }
nav { display: flex; gap: 8px; }
li { background: var(--card); padding: 10px 12px; border-radius: 8px; margin-bottom: 8px; }
.map-canvas { width: 100%; height: 520px; border-radius: 12px; border: 1px solid #d5cebe; }
@media (max-width: 768px) { .app-shell { padding: 14px; } .map-canvas { height: 360px; } }
`,
    },
  };
}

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
  assert.equal(cleaned[0]?.id, 'desktop-overview');
  assert.equal(cleaned[0]?.viewport, 'desktop');
  assert.equal(cleaned[1]?.id, 'mobile-overview');
  assert.equal(cleaned[1]?.viewport, 'mobile');
  assert.equal(cleaned[2]?.id, 'unknown-vp');
  assert.equal(cleaned[2]?.viewport, undefined);
});

test('MicroAppArtifactStore captures desktop, mobile, interactive view, dark mode, and connect-screen demo screenshots without changing artifact digest', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-shots-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'lots'), useBwrap: false });
    const plainStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'plain'), sandbox, capturePreviews: false });
    const shotStore = new MicroAppArtifactStore({ rootDir: join(baseDir, 'shots'), sandbox, capturePreviews: true });
    const pkg = createMapTabsBuildPackage();

    const plain = await plainStore.build(pkg);
    const withShots = await shotStore.build(pkg);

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
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
    }

    assert.ok(
      withShots.previews!.some(shot => shot.id === 'desktop-overview' && shot.viewport === 'desktop'),
      'Expected desktop overview screenshot',
    );
    assert.ok(
      withShots.previews!.some(shot => shot.id === 'mobile-overview' && shot.viewport === 'mobile'),
      'Expected mobile overview screenshot',
    );
    assert.ok(
      withShots.previews!.some(shot => /map/i.test(shot.caption) && shot.viewport === 'desktop'),
      'Expected interactive Map View screenshot',
    );
    assert.ok(
      withShots.previews!.some(shot => shot.id === 'desktop-dark'),
      'Expected dark mode screenshot',
    );
    assert.ok(
      withShots.previews!.some(shot => shot.id === 'connect-screen'),
      'Expected connect/splash screen screenshot',
    );

    const persisted = await shotStore.read(withShots.appId, withShots.versionId);
    assert.equal(persisted.previews?.length, withShots.previews!.length);
    assert.equal(persisted.digest, plain.digest);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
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
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-runtime-checks-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'lots'), useBwrap: false });
    const store = new MicroAppArtifactStore({ rootDir: join(baseDir, 'shots'), sandbox, capturePreviews: true });
    const base = createMapTabsBuildPackage();

    // 1. Runaway fetch loop + collapsed 0px Leaflet map + severe mobile horizontal overflow.
    const buggyLayoutAndLoop: AppBuildPackage = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-runtime-defect-loop' },
      source: {
        tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEnboxConnection } from '@enbox/react';
import { appMeta } from './runtime';

export default function App() {
  const conn = useEnboxConnection();
  const [busy, setBusy] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!appMeta.demo || !conn.isConnected) return;
    if (busy) return;
    setBusy(true);
    fetch('https://photon.komoot.io/api/?q=Looping+Venue+Miami&limit=1')
      .catch(() => {})
      .finally(() => { setTimeout(() => setBusy(false), 30); });
  }, [conn.isConnected, busy]);

  useEffect(() => {
    if (!mapRef.current) return;
    const map = L.map(mapRef.current).setView([25.7743, -80.1918], 12);
    return () => { map.remove(); };
  }, []);

  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  }
  return (
    <main className="wide-shell">
      <h1>Broken Map & Loop</h1>
      <div ref={mapRef} className="collapsed-map" />
      <div className="too-wide">Wide overflowing content</div>
    </main>
  );
}
`,
        css: `
.wide-shell { font-family: system-ui, sans-serif; padding: 16px; }
.collapsed-map { width: 100%; height: 0px; }
.too-wide { width: 920px; }
`,
      },
    };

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
    const crashingApp: AppBuildPackage = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-runtime-defect-crash' },
      source: {
        tsx: `import { useEnboxConnection } from '@enbox/react';
export default function App() {
  const conn = useEnboxConnection();
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  }
  const missing: { nested?: { title: string } } = {};
  return <main>{missing.nested!.title}</main>;
}
`,
        css: 'main { padding: 16px; }',
      },
    };

    await assert.rejects(store.build(crashingApp), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError, `Expected MicroAppBuildError, got ${String(err)}`);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[PAGE_ERROR\]/);
      return true;
    });
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('sanitizeAppVerificationChecks clamps limits, deduplicates IDs, and extractFixtureDisplayTokens filters non-display fields', () => {
  const checks = sanitizeAppVerificationChecks([
    {
      id: 'Add Item!!',
      description: 'Create a new holding',
      steps: [
        { action: 'click', target: 'Add Holding', role: 'button' },
        { action: 'fill', target: 'Shares', value: 12.5 },
        { action: 'invalid', target: 'Ignored' },
        { action: 'select', target: 'Status', value: 'watching' },
        { action: 'toggle', target: 'Active' },
      ],
      expect: [
        { kind: 'text_visible', text: 'NVDA' },
        { kind: 'map_markers', minCount: 99 },
        { kind: 'no_alert_error' },
      ],
    },
    {
      id: 'add-item',
      description: 'Duplicate id gets deduplicated',
      steps: [],
      expect: [{ kind: 'dom_changed' }],
    },
    {
      id: 'missing-expect',
      description: 'Dropped when no valid expectations exist',
      steps: [{ action: 'click', target: 'Anything' }],
      expect: [{ kind: 'unknown' }],
    },
    { id: 'c3', description: 'Check 3', steps: [], expect: [{ kind: 'no_alert_error' }] },
    { id: 'c4', description: 'Check 4', steps: [], expect: [{ kind: 'no_alert_error' }] },
    { id: 'c5-dropped', description: 'Check 5 exceeds cap', steps: [], expect: [{ kind: 'no_alert_error' }] },
  ]);

  assert.equal(checks.length, 4);
  assert.equal(checks[0]?.id, 'add-item');
  assert.equal(checks[0]?.steps.length, 4);
  assert.deepEqual(checks[0]?.steps[1], { action: 'fill', target: 'Shares', value: '12.5' });
  assert.deepEqual(checks[0]?.expect[1], { kind: 'map_markers', minCount: 20 });
  assert.equal(checks[1]?.id, 'add-item-2');

  const isolatedChecks = sanitizeAppVerificationChecks([
    {
      id: 'create_task',
      description: 'Create a task',
      steps: [
        { action: 'click', target: 'Add task', role: 'button' },
        { action: 'fill', target: 'Title', value: 'Confirm venue setup' },
        { action: 'click', target: 'Save task', role: 'button' },
      ],
      expect: [{ kind: 'text_visible', text: 'Confirm venue setup' }],
    },
    {
      id: 'depends_on_create_task',
      description: 'Impossible check targeting record created in earlier check',
      steps: [
        { action: 'click', target: 'Confirm venue setup', role: 'link' },
        { action: 'fill', target: 'Checklist item', value: 'Collect badges' },
      ],
      expect: [{ kind: 'text_visible', text: 'Collect badges' }],
    },
    {
      id: 'self_contained_create_and_open',
      description: 'Valid check clicking a title created in the SAME check',
      steps: [
        { action: 'fill', target: 'Title', value: 'Confirm venue setup' },
        { action: 'click', target: 'Save task', role: 'button' },
        { action: 'click', target: 'Confirm venue setup', role: 'link' },
      ],
      expect: [{ kind: 'no_alert_error' }],
    },
  ]);
  assert.deepEqual(
    isolatedChecks.map(c => c.id),
    ['create_task', 'self_contained_create_and_open'],
  );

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

test('MicroAppArtifactStore executes app-specific intent checks (map pins, filter, demo write + Ajv validation) and rejects empty maps, missing demo data, or broken forms', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-intent-checks-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'lots'), useBwrap: false });
    const store = new MicroAppArtifactStore({ rootDir: join(baseDir, 'shots'), sandbox, capturePreviews: true });
    const base = createMapTabsBuildPackage();
    const writableBindings = base.manifest.bindings.map(binding => ({
      ...binding,
      permissions: ['read', 'write'] as Array<'read' | 'write'>,
    }));

    const interactivePkg: AppBuildPackage = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-intent-passing', bindings: writableBindings },
      verificationChecks: [
        {
          id: 'map-view-pins',
          description: 'Switch to Map View and verify stop markers render',
          steps: [{ action: 'click', target: 'Map View', role: 'tab' }],
          expect: [{ kind: 'map_markers', minCount: 1 }, { kind: 'no_alert_error' }],
        },
        {
          id: 'search-filter',
          description: 'Filter holdings by symbol DEMO1',
          steps: [{ action: 'fill', target: 'Search holdings', value: 'DEMO1' }],
          expect: [
            { kind: 'text_visible', text: 'DEMO1' },
            { kind: 'text_absent', text: 'DEMO2' },
            { kind: 'dom_changed' },
            { kind: 'no_alert_error' },
          ],
        },
        {
          id: 'add-holding',
          description: 'Open Add Holding form, create NVDA, and verify it renders without schema errors',
          steps: [
            { action: 'click', target: 'Add Holding', role: 'button' },
            { action: 'fill', target: 'Symbol', value: 'NVDA' },
            { action: 'select', target: 'Status', value: 'watching' },
            { action: 'fill', target: 'Shares', value: '15' },
            { action: 'click', target: 'Save Holding', role: 'button' },
          ],
          expect: [{ kind: 'text_visible', text: 'NVDA' }, { kind: 'no_alert_error' }],
        },
      ],
      source: {
        tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore, appMeta } from './runtime';

function MapCanvas() {
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    L.circleMarker([25.7743, -80.1918], { radius: 8 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  return <div ref={mapEl} className="map-canvas" />;
}

export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection('${STOCKS_PROTOCOL_URI}', 'holding');
  const { records } = useStore(col);
  const [tab, setTab] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [symbol, setSymbol] = useState('');
  const [status, setStatus] = useState('holding');
  const [shares, setShares] = useState('');
  const [formError, setFormError] = useState('');

  if (!conn.isConnected) {
    return <main className="splash-screen"><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }

  const filtered = records.filter(r => !query.trim() || String(r.value.symbol ?? '').toLowerCase().includes(query.trim().toLowerCase()));

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    try {
      await col.create.run({
        symbol: symbol.trim().toUpperCase(),
        status,
        ...(shares.trim() ? { shares: Number(shares) } : {}),
      });
      setSymbol('');
      setShares('');
      setShowForm(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Save failed');
    }
  };

  return (
    <main className="app-shell">
      <header>
        <h1>{appMeta.name}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
        <button type="button" onClick={() => setShowForm(v => !v)}>Add Holding</button>
      </header>
      {showForm && (
        <form onSubmit={onSave}>
          <label>Symbol <input value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
          <label>Status
            <select value={status} onChange={e => setStatus(e.target.value)}>
              <option value="holding">holding</option>
              <option value="watching">watching</option>
              <option value="sold">sold</option>
            </select>
          </label>
          <label>Shares <input type="number" value={shares} onChange={e => setShares(e.target.value)} /></label>
          {formError && <div role="alert">{formError}</div>}
          <button type="submit">Save Holding</button>
        </form>
      )}
      {tab === 'list' ? (
        <section>
          <input aria-label="Search holdings" placeholder="Search holdings" value={query} onChange={e => setQuery(e.target.value)} />
          <ul>{filtered.map(r => <li key={r.record.id}>{String(r.value.symbol ?? r.record.id)} · {String(r.value.status ?? '')}</li>)}</ul>
        </section>
      ) : (
        <section><MapCanvas /></section>
      )}
    </main>
  );
}
`,
        css: base.source.css,
      },
    };

    const built = await store.build(interactivePkg);
    assert.ok((built.previews?.length ?? 0) >= 4);

    // 2. Empty non-collapsed map + missing demo data grounding (hardcoded UI ignoring useRecords).
    const emptyMapAndDataPkg: AppBuildPackage = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-intent-empty-map' },
      source: {
        tsx: `import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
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
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  }
  return (
    <main className="app-shell">
      <h1>Hardcoded Empty Map</h1>
      <p>No records rendered here.</p>
      <div ref={mapEl} className="map-canvas" />
    </main>
  );
}
`,
        css: base.source.css,
      },
    };

    await assert.rejects(store.build(emptyMapAndDataPkg), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[EMPTY_MAP\]/);
      assert.match(err.message, /\[MISSING_DEMO_DATA\]/);
      return true;
    });

    // 3. Broken write form violating Ajv JSON schema fails its intent check with exact alert diagnostics.
    const brokenFormPkg: AppBuildPackage = {
      ...interactivePkg,
      manifest: { ...interactivePkg.manifest, appId: 'app-intent-broken-form' },
      verificationChecks: [interactivePkg.verificationChecks![2]!],
      source: {
        tsx: interactivePkg.source.tsx.replace('\n        status,', "\n        status: 'invalid-enum-status',"),
        css: base.source.css,
      },
    };

    await assert.rejects(store.build(brokenFormPkg), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[INTENT_CHECK_FAILED\]/);
      assert.match(err.message, /add-holding/);
      assert.match(err.message, /alert|allowed values/i);
      return true;
    });
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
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
  const settled = await closeWithTimeout(() => new Promise(() => {}), 30);
  const elapsed = performance.now() - started;
  assert.equal(settled, false);
  assert.ok(elapsed < 1_500, `Expected bounded teardown timeout, got ${Math.round(elapsed)}ms`);
});

test('captureAppPreviewsWithReport never passes on Chromium launch failure or partial timeout, and classifies target_not_found vs validation_error cleanly', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-verifier-truth-'));
  const prevExec = process.env.ENBOX_SCREENSHOT_CHROMIUM;
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'sandbox'), useBwrap: false }),
      capturePreviews: true,
    });
    const base = createMapTabsBuildPackage();

    // 1. Missing / failing Chromium executable rejects with APP_VERIFIER_UNAVAILABLE (503), never a clean pass.
    process.env.ENBOX_SCREENSHOT_CHROMIUM = '/bin/false';
    await assert.rejects(
      store.build({ ...base, manifest: { ...base.manifest, appId: 'app-verifier-missing-chrome' } }),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_VERIFIER_UNAVAILABLE');
        assert.equal(err.status, 503);
        assert.equal(err.verification?.status, 'unavailable');
        return true;
      },
    );
    if (prevExec === undefined) delete process.env.ENBOX_SCREENSHOT_CHROMIUM;
    else process.env.ENBOX_SCREENSHOT_CHROMIUM = prevExec;

    // 2. Unresolved target produces verification.status === 'workflow_unverified' with kind 'target_not_found'.
    await assert.rejects(
      store.build({
        ...base,
        manifest: { ...base.manifest, appId: 'app-verifier-target-miss' },
        verificationChecks: [
          {
            id: 'missing-btn',
            description: 'Click nonexistent button',
            steps: [{ action: 'click', target: 'Completely Nonexistent Action', role: 'button' }],
            expect: [{ kind: 'dom_changed' }],
          },
        ],
      }),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.equal(err.verification?.status, 'workflow_unverified');
        assert.equal(err.verification?.structuralPassed, true);
        assert.equal(err.verification?.failedChecks[0]?.kind, 'target_not_found');
        return true;
      },
    );

    // 3. 7-step form create runs completely without truncating Save and records a real demo write!
    const sevenStepPkg: AppBuildPackage = {
      ...base,
      manifest: {
        ...base.manifest,
        appId: 'app-verifier-7step-create',
        bindings: base.manifest.bindings.map(b => ({
          ...b,
          permissions: ['read', 'write'] as Array<'read' | 'write'>,
        })),
      },
      verificationChecks: [
        {
          id: 'seven-step-create',
          description: 'Open form, fill 5 fields, and save',
          steps: [
            { action: 'click', target: 'Add holding', role: 'button' },
            { action: 'fill', target: 'Symbol', value: 'SEVN' },
            { action: 'fill', target: 'Company', value: 'Seven Corp' },
            { action: 'fill', target: 'Sector', value: 'Cloud' },
            { action: 'fill', target: 'Notes', value: 'Verified seven-step flow' },
            { action: 'select', target: 'Status', value: 'watching' },
            { action: 'click', target: 'Save holding', role: 'button' },
          ],
          expect: [{ kind: 'text_visible', text: 'SEVN' }, { kind: 'no_alert_error' }],
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const M = '${STOCKS_PROTOCOL_URI}';
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(M, 'holding');
  const { records } = useStore(col);
  const [open, setOpen] = useState(false);
  const [symbol, setSymbol] = useState('');
  const [company, setCompany] = useState('');
  const [sector, setSector] = useState('');
  const [notes, setNotes] = useState('');
  const [status, setStatus] = useState('watching');
  const [err, setErr] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await col.create.run({ symbol, status, notes: [company, sector, notes].filter(Boolean).join(' · ') });
      setOpen(false);
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Save failed');
    }
  };
  return (
    <main className="app-shell">
      <header><h1>Portfolio</h1><button type="button" onClick={() => setOpen(true)}>Add holding</button></header>
      {open && (
        <form onSubmit={onSubmit}>
          <label>Symbol<input value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
          <label>Company<input value={company} onChange={e => setCompany(e.target.value)} /></label>
          <label>Sector<input value={sector} onChange={e => setSector(e.target.value)} /></label>
          <label>Notes<input value={notes} onChange={e => setNotes(e.target.value)} /></label>
          <label>Status<select value={status} onChange={e => setStatus(e.target.value)}><option value="watching">watching</option><option value="owned">owned</option></select></label>
          {err && <p role="alert">{err}</p>}
          <button type="submit">Save holding</button>
        </form>
      )}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    const verifiedSeven = await store.build(sevenStepPkg);
    assert.equal(verifiedSeven.verification?.status, 'verified');
    assert.deepEqual(verifiedSeven.verification?.passedCheckIds, ['seven-step-create']);

    // Partial timeout MUST classify as unavailable / timedOut (never misclassified as a pure source defect).
    // Also verify the mixed case: an earlier check fails (`target_not_found`) and a subsequent check
    // triggers deadline exhaustion -> report MUST still classify as `unavailable` / `timedOut: true`.
    const partialDistDir = join(baseDir, 'partial-timeout-dist');
    await mkdir(partialDistDir, { recursive: true });
    for (const file of verifiedSeven.files) {
      const target = join(partialDistDir, file.path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, Buffer.from(file.data, 'base64'));
    }
    const partialTimeoutReport = await captureAppPreviewsWithReport(partialDistDir, {
      manifest: base.manifest,
      timeoutMs: 300,
      verificationChecks: [
        {
          id: 'missing-first',
          description: 'Fails first before timeout',
          steps: [{ action: 'click', target: 'Nonexistent Trigger', role: 'button' }],
          expect: [{ kind: 'text_visible', text: 'Never' }],
        },
        {
          id: 'never-reached-second',
          description: 'Interrupted by timeout',
          steps: [{ action: 'click', target: 'Another Trigger', role: 'button' }],
          expect: [{ kind: 'text_visible', text: 'Never' }],
        },
      ],
    });
    assert.equal(
      partialTimeoutReport.verification.status,
      'unavailable',
      'Timeout must always classify as unavailable',
    );
    assert.equal(partialTimeoutReport.verification.timedOut, true);
    assert.equal(partialTimeoutReport.verification.infrastructureError?.code, 'APP_VERIFICATION_TIMEOUT');

    // Mixed failure + timeout: build an app with a slow button that pushes check #2 past timeoutMs
    // AFTER check #1 already recorded a blocking validation_error/target_not_found failure.
    const slowPkg = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-mixed-fail-timeout' },
      source: {
        tsx: `import React from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const MOD = ${JSON.stringify(base.manifest.bindings[0]!.module)};
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection(MOD, 'holding'));
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const stall = () => { const end = Date.now() + 2600; while (Date.now() < end) {} };
  return (
    <main style={{ padding: 24 }}>
      <h1>Mixed Timeout App</h1>
      <button type="button" onClick={stall}>Slow action</button>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || 'Holding')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    const noPreviewStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'slow-store'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'slow-sandbox'), useBwrap: false }),
      capturePreviews: false,
    });
    const builtSlow = await noPreviewStore.build(slowPkg);
    const slowDistDir = join(baseDir, 'slow-dist');
    await mkdir(slowDistDir, { recursive: true });
    for (const file of builtSlow.files) {
      const target = join(slowDistDir, file.path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, Buffer.from(file.data, 'base64'));
    }
    // Baseline structural capture time varies across machines (~2-5s), so use a generous window
    // and enough slow clicks in check #2 (6 * 2.6s = 15.6s) to guarantee check #1 fails first and
    // check #2 expires timeoutMs.
    const mixedReport = await captureAppPreviewsWithReport(slowDistDir, {
      manifest: slowPkg.manifest,
      timeoutMs: 11_000,
      verificationChecks: [
        {
          id: 'fails-first',
          description: 'Fails with target_not_found before timeout',
          steps: [{ action: 'click', target: 'Nonexistent Control', role: 'button' }],
          expect: [{ kind: 'text_visible', text: 'Never' }],
        },
        {
          id: 'times-out-second',
          description: 'Stalls past verifier deadline',
          steps: [
            { action: 'click', target: 'Slow action', role: 'button' },
            { action: 'click', target: 'Slow action', role: 'button' },
            { action: 'click', target: 'Slow action', role: 'button' },
            { action: 'click', target: 'Slow action', role: 'button' },
            { action: 'click', target: 'Slow action', role: 'button' },
            { action: 'click', target: 'Slow action', role: 'button' },
          ],
          expect: [{ kind: 'no_alert_error' }],
        },
      ],
    });
    assert.equal(mixedReport.verification.timedOut, true, 'Second check must hit verifier deadline');
    assert.equal(
      mixedReport.verification.status,
      'unavailable',
      'Mixed earlier failure + later timeout must classify as unavailable, never failed/workflow_unverified',
    );
    assert.equal(mixedReport.verification.infrastructureError?.code, 'APP_VERIFICATION_TIMEOUT');
    assert.ok(
      mixedReport.verification.failedChecks.some(c => c.id === 'fails-first'),
      'Earlier failed check diagnostic is preserved alongside unavailable status',
    );
  } finally {
    if (prevExec === undefined) delete process.env.ENBOX_SCREENSHOT_CHROMIUM;
    else process.env.ENBOX_SCREENSHOT_CHROMIUM = prevExec;
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('intent checks verify demo-store writes independently of dom_changed and distinguish form reset from validation failures', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-write-verify-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'sandbox'), useBwrap: false }),
      capturePreviews: true,
    });
    const base = createMapTabsBuildPackage();
    const MOD = base.manifest.bindings[0]!.module;
    const writableBase = {
      ...base,
      manifest: {
        ...base.manifest,
        bindings: [{ ...base.manifest.bindings[0]!, permissions: ['read', 'write'] as Array<'read' | 'write'> }],
      },
    };
    const plannerExpect = (text: string) => [
      { kind: 'text_visible' as const, text },
      { kind: 'no_alert_error' as const },
    ];

    // 1. Valid CREATE with inline form that resets a visible <input required> back to '' after saving -> MUST PASS!
    const inlineResetPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-inline-reset' },
      verificationChecks: [
        {
          id: 'create-inline-reset',
          description: 'Create holding in inline form and reset required field',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: 'ACME' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [symbol, setSymbol] = useState('');
  const [err, setErr] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await col.create.run({ symbol: symbol.trim().toUpperCase(), status: 'watching' });
      setSymbol('');
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : 'Save failed');
    }
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Inline Reset Watchlist</h1>
      <form onSubmit={onSubmit}>
        <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
        {err && <p role="alert">{err}</p>}
        <button type="submit">Save holding</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    const inlineResetBuilt = await store.build(inlineResetPkg);
    assert.equal(inlineResetBuilt.verification?.status, 'verified', 'Valid create with reset required input must pass');
    assert.deepEqual(inlineResetBuilt.verification?.passedCheckIds, ['create-inline-reset']);

    // 2. Valid UPDATE check (`expectedOperation: 'update'`) -> MUST PASS!
    const validUpdatePkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-valid-update' },
      verificationChecks: [
        {
          id: 'update-holding',
          description: 'Update an existing holding symbol',
          expectedOperation: 'update' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'click' as const, target: 'Edit first', role: 'button' as const },
            { action: 'fill' as const, target: 'Symbol', value: 'UPD1' },
            { action: 'click' as const, target: 'Save changes', role: 'button' as const },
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [editing, setEditing] = useState(false);
  const [symbol, setSymbol] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const first = records[0];
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!first) return;
    await col.patch.run({ id: first.record.id, patch: { symbol: symbol.trim().toUpperCase() } });
    setEditing(false);
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Update Watchlist</h1>
      <button type="button" onClick={() => { setSymbol(String((first?.value as any)?.symbol || '')); setEditing(true); }}>Edit first</button>
      {editing && (
        <form onSubmit={onSubmit}>
          <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
          <button type="submit">Save changes</button>
        </form>
      )}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    const updateBuilt = await store.build(validUpdatePkg);
    assert.equal(updateBuilt.verification?.status, 'verified', 'Valid update check must pass');

    // 3. Optimistic UI that renders the text WITHOUT calling createRecord -> MUST FAIL even with text_visible + no_alert_error!
    const optimisticPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-optimistic-fake' },
      verificationChecks: [
        {
          id: 'create-optimistic',
          description: 'Submit create form that must actually persist',
          expectedOperation: 'create' as const,
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: 'FAKE' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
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
  const { records } = useStore(app.collection(MOD, 'holding'));
  const [symbol, setSymbol] = useState('');
  const [fakeItems, setFakeItems] = useState<string[]>([]);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFakeItems(prev => [...prev, symbol.trim().toUpperCase()]);
    setSymbol('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Optimistic Fake App</h1>
      <form onSubmit={onSubmit}>
        <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
        <button type="submit">Save holding</button>
      </form>
      <ul>
        {records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}
        {fakeItems.map((s, i) => <li key={i}>{s}</li>)}
      </ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    await assert.rejects(
      () => store.build(optimisticPkg),
      (err: any) => {
        assert.equal(err?.code, 'APP_RUNTIME_INVALID');
        assert.equal(err?.verification?.status, 'failed');
        assert.equal(err?.verification?.failedChecks?.[0]?.kind, 'assertion_failed');
        assert.match(err?.verification?.failedChecks?.[0]?.summary ?? '', /no demo record was written/i);
        return true;
      },
    );

    // 4. Unrelated write (renders 'REAL1' optimistically while persisting an unrelated record 'NOISE') -> MUST FAIL!
    const unrelatedWritePkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-unrelated-payload' },
      verificationChecks: [
        {
          id: 'create-unrelated',
          description: 'Submit create form with specific symbol',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: 'REAL1' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [symbol, setSymbol] = useState('');
  const [localOnly, setLocalOnly] = useState<string[]>([]);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalOnly(prev => [...prev, symbol]);
    await col.create.run({ symbol: 'NOISE', status: 'watching' });
    setSymbol('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Unrelated Write App</h1>
      <form onSubmit={onSubmit}>
        <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
        <button type="submit">Save holding</button>
      </form>
      <ul>
        {records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}
        {localOnly.map((s, i) => <li key={i}>{s}</li>)}
      </ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    await assert.rejects(
      () => store.build(unrelatedWritePkg),
      (err: any) => {
        assert.equal(err?.code, 'APP_RUNTIME_INVALID');
        assert.equal(err?.verification?.status, 'failed');
        assert.equal(err?.verification?.failedChecks?.[0]?.kind, 'assertion_failed');
        assert.match(err?.verification?.failedChecks?.[0]?.summary ?? '', /unrelated write/i);
        return true;
      },
    );

    // 5. Blocked HTML5 validation on submit (missing required field -> never writes) -> MUST FAIL as validation_error!
    const blockedValidationPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-blocked-validation' },
      verificationChecks: [
        {
          id: 'create-blocked-validation',
          description: 'Submit form without required symbol',
          expectedOperation: 'create' as const,
          steps: [{ action: 'click' as const, target: 'Save holding', role: 'button' as const }],
          expect: plannerExpect('ANY'),
        },
      ],
      source: inlineResetPkg.source,
    };
    await assert.rejects(
      () => store.build(blockedValidationPkg),
      (err: any) => {
        assert.equal(err?.code, 'APP_RUNTIME_INVALID');
        assert.equal(err?.verification?.status, 'failed');
        assert.equal(err?.verification?.failedChecks?.[0]?.kind, 'validation_error');
        return true;
      },
    );

    // 6. Finding F: Prefix collision (fills SEVN, app persists & renders SEVNX) MUST FAIL!
    const prefixCollisionPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-prefix-collision' },
      verificationChecks: [
        {
          id: 'create-prefix-collision',
          description: 'Save symbol SEVN without accepting SEVNX',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: 'SEVN' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [symbol, setSymbol] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await col.create.run({ symbol: symbol.trim().toUpperCase() + 'X', status: 'watching' });
    setSymbol('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Prefix Bug App</h1>
      <form onSubmit={onSubmit}>
        <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
        <button type="submit">Save holding</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    await assert.rejects(
      () => store.build(prefixCollisionPkg),
      (err: any) => {
        assert.equal(err?.code, 'APP_RUNTIME_INVALID');
        assert.equal(err?.verification?.status, 'failed');
        assert.equal(err?.verification?.failedChecks?.[0]?.kind, 'assertion_failed');
        return true;
      },
      'Form persisting SEVNX when SEVN was entered must be rejected',
    );

    // 7. Finding F: Expected string written into an unrelated field (notes: SEVN while symbol: WRONG) MUST FAIL!
    const wrongFieldPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-write-wrong-field' },
      verificationChecks: [
        {
          id: 'create-wrong-field',
          description: 'Save symbol SEVN in symbol field, not unrelated notes',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: 'SEVN' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [symbol, setSymbol] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await col.create.run({ symbol: 'WRONG', notes: symbol.trim().toUpperCase(), status: 'watching' });
    setSymbol('');
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Wrong Field App</h1>
      <form onSubmit={onSubmit}>
        <label>Symbol<input required value={symbol} onChange={e => setSymbol(e.target.value)} /></label>
        <button type="submit">Save holding</button>
      </form>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).notes || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    await assert.rejects(
      () => store.build(wrongFieldPkg),
      (err: any) => {
        assert.equal(err?.code, 'APP_RUNTIME_INVALID');
        assert.equal(err?.verification?.status, 'failed');
        return true;
      },
      'Form persisting SEVN in notes while symbol is WRONG must be rejected',
    );

    // 8. Finding F: Legitimate normalized input (lowercase with spaces "  sevn  " normalized to "SEVN") MUST PASS!
    const normalizedPkg = {
      ...inlineResetPkg,
      manifest: { ...writableBase.manifest, appId: 'app-write-normalized-ok' },
      verificationChecks: [
        {
          id: 'create-normalized-ok',
          description: 'Save normalized symbol',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [
            { action: 'fill' as const, target: 'Symbol', value: '  sevn  ' },
            { action: 'click' as const, target: 'Save holding', role: 'button' as const },
          ],
          expect: plannerExpect('SEVN'),
        },
      ],
    };
    const normalizedBuilt = await store.build(normalizedPkg);
    assert.equal(
      normalizedBuilt.verification?.status,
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
    const makeTimestampPkg = (appId: string, persistedStartsAt: string) => ({
      ...writableBase,
      modules: eventsModules,
      manifest: { ...writableBase.manifest, appId, bindings: eventsBindings },
      verificationChecks: [
        {
          id: 'create-event-time',
          description: 'Save event at 09:00 UTC without accepting wrong same-day time',
          expectedOperation: 'create' as const,
          expectedModule: EVENTS_MOD,
          expectedPath: 'event',
          steps: [
            { action: 'fill' as const, target: 'Title', value: 'Morning Keynote' },
            { action: 'fill' as const, target: 'Starts at', value: '2026-12-20T09:00:00Z' },
            { action: 'click' as const, target: 'Save event', role: 'button' as const },
          ],
          expect: [
            { kind: 'text_visible' as const, text: 'Morning Keynote' },
            { kind: 'text_visible' as const, text: '2026-12-20T09:00:00Z' },
            { kind: 'no_alert_error' as const },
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
        css: base.source.css,
      },
    });

    await assert.rejects(
      () => store.build(makeTimestampPkg('app-time-wrong-hour', '2026-12-20T12:00:00Z')),
      (err: any) => err?.code === 'APP_RUNTIME_INVALID' && err?.verification?.status === 'failed',
      'Same-day wrong clock time (12:00Z vs 09:00Z) must fail verification',
    );
    await assert.rejects(
      () => store.build(makeTimestampPkg('app-time-wrong-day', '2026-12-21T09:00:00Z')),
      (err: any) => err?.code === 'APP_RUNTIME_INVALID' && err?.verification?.status === 'failed',
      'Next-day timestamp must fail verification',
    );
    const exactUtcBuilt = await store.build(makeTimestampPkg('app-time-exact-utc', '2026-12-20T09:00:00Z'));
    assert.equal(exactUtcBuilt.verification?.status, 'verified', 'Exact UTC instant must pass');
    const equivOffsetBuilt = await store.build(makeTimestampPkg('app-time-equiv-offset', '2026-12-20T04:00:00-05:00'));
    assert.equal(equivOffsetBuilt.verification?.status, 'verified', 'Equivalent instant in -05:00 offset must pass');

    // 10. <input type="datetime-local"> strips offsets from planner value (e.g. -05:00 -> 09:00 local)
    //     and formats rendered dates for humans ("Dec 20, 2026") — MUST PASS while still catching wrong times!
    const datetimeLocalPkg = {
      ...writableBase,
      modules: eventsModules,
      manifest: { ...writableBase.manifest, appId: 'app-datetime-local-ok', bindings: eventsBindings },
      verificationChecks: [
        {
          id: 'create-datetime-local-event',
          description: 'Save event via datetime-local input with human-formatted UI date',
          expectedOperation: 'create' as const,
          expectedModule: EVENTS_MOD,
          expectedPath: 'event',
          steps: [
            { action: 'fill' as const, target: 'Title', value: 'Launch Party' },
            { action: 'fill' as const, target: 'Starts at', value: '2026-12-20T09:00:00-05:00' },
            { action: 'click' as const, target: 'Save event', role: 'button' as const },
          ],
          expect: [
            { kind: 'text_visible' as const, text: 'Launch Party' },
            { kind: 'text_visible' as const, text: '2026-12-20T09:00:00-05:00' },
            { kind: 'no_alert_error' as const },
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
        css: base.source.css,
      },
    };
    const dtLocalBuilt = await store.build(datetimeLocalPkg);
    assert.equal(
      dtLocalBuilt.verification?.status,
      'verified',
      'datetime-local with offset planner value and human-formatted date must pass',
    );

    // 11. Legitimate upsert (updateRecord on pre-seeded demo fixture) satisfies expectedOperation:"create"
    //     on the exact expected module + path (e.g. Events RSVP update on event/response)!
    const upsertCheckPkg = {
      ...writableBase,
      manifest: { ...writableBase.manifest, appId: 'app-upsert-create-ok' },
      verificationChecks: [
        {
          id: 'upsert-holding',
          description: 'Upsert holding record when demo fixture already exists',
          expectedOperation: 'create' as const,
          expectedModule: MOD,
          expectedPath: 'holding',
          steps: [{ action: 'click' as const, target: 'Mark watching', role: 'button' as const }],
          expect: [{ kind: 'text_visible' as const, text: 'Saved status' }, { kind: 'no_alert_error' as const }],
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
  const col = app.collection(MOD, 'holding');
  const { records } = useStore(col);
  const [saved, setSaved] = useState(false);
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const onClick = async () => {
    const first = records[0];
    if (!first) return;
    await col.patch.run({ id: first.record.id, patch: { status: 'watching' } });
    setSaved(true);
  };
  return (
    <main style={{ padding: 24 }}>
      <h1>Upsert Holding</h1>
      <button type="button" onClick={onClick}>Mark watching</button>
      {saved && <p>Saved status</p>}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).symbol || '')}</li>)}</ul>
    </main>
  );
}`,
        css: base.source.css,
      },
    };
    const upsertBuilt = await store.build(upsertCheckPkg);
    assert.equal(
      upsertBuilt.verification?.status,
      'verified',
      'Upsert updateRecord on exact expected module/path must satisfy create check',
    );
  } finally {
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
