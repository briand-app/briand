import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeAppVerificationChecks, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { extractFixtureDisplayTokens } from './microapp-intent-checks.js';
import { closeWithTimeout, DESKTOP_VIEWPORT, formatRuntimeIssuesForRepair, MOBILE_VIEWPORT, sanitizePreviewScreenshots } from './microapp-screenshots.js';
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
      bindings: [{
        module: STOCKS_PROTOCOL_URI,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
        paths: ['holding'],
        permissions: ['read'],
      }],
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
import { useRecords, useWallet } from './bridge';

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
  const wallet = useWallet();
  const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
  const [tab, setTab] = useState<'list' | 'map'>('list');

  if (!wallet.connected && !wallet.demo) {
    return (
      <main className="splash-screen">
        <h1>{wallet.appName}</h1>
        <p>{wallet.appDescription}</p>
        <button type="button" onClick={() => wallet.connect()}>Connect wallet</button>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header>
        <h1>{wallet.appName}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
      </header>
      {tab === 'list' ? (
        <section>
          <h2>Overview Stops ({records.length})</h2>
          <ul>{records.map(r => <li key={r.id}>{String(r.data.symbol ?? r.id)}</li>)}</ul>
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
    { id: 'desktop-overview', caption: 'Desktop · Overview (sample data)', width: 1280, height: 800, viewport: 'desktop', mimeType: 'image/jpeg', data: jpegData },
    { id: 'mobile-overview', caption: 'Mobile · Overview (sample data)', width: 390, height: 844, viewport: 'mobile', mimeType: 'image/jpeg', data: jpegData },
    { id: 'unknown-vp', caption: 'Legacy shot', width: 1280, height: 800, viewport: 'tablet', mimeType: 'image/jpeg', data: jpegData },
    { id: 'too-big', caption: 'Too Big', width: 1280, height: 800, mimeType: 'image/jpeg', data: Buffer.alloc(410_000, 1).toString('base64') },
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
    assert.ok((withShots.previews?.length ?? 0) >= 4, `Expected >= 4 preview screenshots, got ${withShots.previews?.length ?? 0}`);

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

    assert.ok(withShots.previews!.some(shot => shot.id === 'desktop-overview' && shot.viewport === 'desktop'), 'Expected desktop overview screenshot');
    assert.ok(withShots.previews!.some(shot => shot.id === 'mobile-overview' && shot.viewport === 'mobile'), 'Expected mobile overview screenshot');
    assert.ok(withShots.previews!.some(shot => /map/i.test(shot.caption) && shot.viewport === 'desktop'), 'Expected interactive Map View screenshot');
    assert.ok(withShots.previews!.some(shot => shot.id === 'desktop-dark'), 'Expected dark mode screenshot');
    assert.ok(withShots.previews!.some(shot => shot.id === 'connect-screen'), 'Expected connect/splash screen screenshot');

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
    { severity: 'error', code: 'RUNAWAY_FETCH_LOOP', message: 'Runaway network loop detected: https://photon.komoot.io/api/?q=Miami was requested 9 times' },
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
import { useWallet } from './bridge';

export default function App() {
  const wallet = useWallet();
  const [busy, setBusy] = useState(false);
  const mapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!wallet.demo) return;
    if (busy) return;
    setBusy(true);
    fetch('https://photon.komoot.io/api/?q=Looping+Venue+Miami&limit=1')
      .catch(() => {})
      .finally(() => { setTimeout(() => setBusy(false), 30); });
  }, [wallet.demo, busy]);

  useEffect(() => {
    if (!mapRef.current) return;
    const map = L.map(mapRef.current).setView([25.7743, -80.1918], 12);
    return () => { map.remove(); };
  }, []);

  if (!wallet.connected && !wallet.demo) {
    return <main><button type="button" onClick={() => wallet.connect()}>Connect</button></main>;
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

    await assert.rejects(
      store.build(buggyLayoutAndLoop),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError, `Expected MicroAppBuildError, got ${String(err)}`);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.equal(err.status, 422);
        assert.match(err.message, /\[RUNAWAY_FETCH_LOOP\]/);
        assert.match(err.message, /\[COLLAPSED_MAP\]/);
        assert.match(err.message, /\[MOBILE_OVERFLOW\]/);
        return true;
      },
    );

    // 2. Uncaught runtime crash + blank render.
    const crashingApp: AppBuildPackage = {
      ...base,
      manifest: { ...base.manifest, appId: 'app-runtime-defect-crash' },
      source: {
        tsx: `import { useWallet } from './bridge';
export default function App() {
  const wallet = useWallet();
  if (!wallet.connected && !wallet.demo) {
    return <main><button type="button" onClick={() => wallet.connect()}>Connect</button></main>;
  }
  const missing: { nested?: { title: string } } = {};
  return <main>{missing.nested!.title}</main>;
}
`,
        css: 'main { padding: 16px; }',
      },
    };

    await assert.rejects(
      store.build(crashingApp),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError, `Expected MicroAppBuildError, got ${String(err)}`);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.equal(err.status, 422);
        assert.match(err.message, /\[PAGE_ERROR\]/);
        return true;
      },
    );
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
  assert.deepEqual(isolatedChecks.map(c => c.id), ['create_task', 'self_contained_create_and_open']);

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
    const writableBindings = base.manifest.bindings.map(binding => ({ ...binding, permissions: ['read', 'write'] as Array<'read' | 'write'> }));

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
          expect: [
            { kind: 'text_visible', text: 'NVDA' },
            { kind: 'no_alert_error' },
          ],
        },
      ],
      source: {
        tsx: `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { createRecord, useRecords, useWallet } from './bridge';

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
  const wallet = useWallet();
  const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
  const [tab, setTab] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [symbol, setSymbol] = useState('');
  const [status, setStatus] = useState('holding');
  const [shares, setShares] = useState('');
  const [formError, setFormError] = useState('');

  if (!wallet.connected && !wallet.demo) {
    return <main className="splash-screen"><button type="button" onClick={() => wallet.connect()}>Connect wallet</button></main>;
  }

  const filtered = records.filter(r => !query.trim() || String(r.data.symbol ?? '').toLowerCase().includes(query.trim().toLowerCase()));

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    try {
      await createRecord('${STOCKS_PROTOCOL_URI}', 'holding', {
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
        <h1>{wallet.appName}</h1>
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
          <ul>{filtered.map(r => <li key={r.id}>{String(r.data.symbol ?? r.id)} · {String(r.data.status ?? '')}</li>)}</ul>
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
import { useWallet } from './bridge';

export default function App() {
  const wallet = useWallet();
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  if (!wallet.connected && !wallet.demo) {
    return <main><button type="button" onClick={() => wallet.connect()}>Connect</button></main>;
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

    await assert.rejects(
      store.build(emptyMapAndDataPkg),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.equal(err.status, 422);
        assert.match(err.message, /\[EMPTY_MAP\]/);
        assert.match(err.message, /\[MISSING_DEMO_DATA\]/);
        return true;
      },
    );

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

    await assert.rejects(
      store.build(brokenFormPkg),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.equal(err.status, 422);
        assert.match(err.message, /\[INTENT_CHECK_FAILED\]/);
        assert.match(err.message, /add-holding/);
        assert.match(err.message, /alert|allowed values/i);
        return true;
      },
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('closeWithTimeout bounds hung teardown promises and swallows sync and async cleanup errors without hanging', async () => {
  assert.equal(await closeWithTimeout(async () => {}, 100), true);
  assert.equal(await closeWithTimeout(async () => { throw new Error('already closed'); }, 100), true);
  assert.equal(await closeWithTimeout(() => { throw new Error('sync throw'); }, 100), true);
  const started = Date.now();
  const settled = await closeWithTimeout(() => new Promise(() => {}), 30);
  const elapsed = Date.now() - started;
  assert.equal(settled, false);
  assert.ok(elapsed < 500, `Expected bounded teardown timeout, got ${elapsed}ms`);
});
