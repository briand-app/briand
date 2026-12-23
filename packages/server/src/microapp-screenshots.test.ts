import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeAppVerificationChecks, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { extractFixtureDisplayTokens } from './microapps/intent-checks/index.js';
import {
  captureAppPreviewsWithReport,
  closeWithTimeout,
  DESKTOP_VIEWPORT,
  formatRuntimeIssuesForRepair,
  MOBILE_VIEWPORT,
  sanitizePreviewScreenshots,
} from './microapps/screenshots/index.js';
import { createScreenshotCollector } from './microapps/screenshots/views.js';
import { WorkerSandboxManager } from './worker-sandbox.js';

const TASKS_BUNDLE = findModule('tasks')!.bundle;
const TASKS_PROTOCOL_URI = TASKS_BUNDLE.definition.module;

function createMapTabsBuildPackage(): AppBuildPackage {
  const bundle = TASKS_BUNDLE;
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
          module: TASKS_PROTOCOL_URI,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['task'],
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
  const { records } = useStore(app.collection('${TASKS_PROTOCOL_URI}', 'task'));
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
          <ul>{records.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)}</li>)}</ul>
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
          description: 'Filter tasks by title dentist 2',
          steps: [{ action: 'fill', target: 'Search tasks', value: 'dentist 2' }],
          expect: [
            { kind: 'text_visible', text: 'Call the dentist 2' },
            { kind: 'text_absent', text: 'Call the dentist 3' },
            { kind: 'dom_changed' },
            { kind: 'no_alert_error' },
          ],
        },
        {
          id: 'add-task',
          description: 'Open Add Task form, create Book flights, and verify it renders without schema errors',
          steps: [
            { action: 'click', target: 'Add Task', role: 'button' },
            { action: 'fill', target: 'Title', value: 'Book flights' },
            { action: 'select', target: 'State', value: 'todo' },
            { action: 'fill', target: 'Notes', value: 'Morning departure' },
            { action: 'click', target: 'Save Task', role: 'button' },
          ],
          expect: [{ kind: 'text_visible', text: 'Book flights' }, { kind: 'no_alert_error' }],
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
  const col = app.collection('${TASKS_PROTOCOL_URI}', 'task');
  const { records } = useStore(col);
  const [tab, setTab] = useState<'list' | 'map'>('list');
  const [query, setQuery] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [title, setTitle] = useState('');
  const [state, setState] = useState('todo');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState('');

  if (!conn.isConnected) {
    return <main className="splash-screen"><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }

  const filtered = records.filter(r => !query.trim() || String(r.value.title ?? '').toLowerCase().includes(query.trim().toLowerCase()));

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    try {
      await col.create.run({
        title: title.trim(),
        state,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      });
      setTitle('');
      setNotes('');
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
        <button type="button" onClick={() => setShowForm(v => !v)}>Add Task</button>
      </header>
      {showForm && (
        <form onSubmit={onSave}>
          <label>Title <input value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label>State
            <select value={state} onChange={e => setState(e.target.value)}>
              <option value="todo">todo</option>
              <option value="in-progress">in-progress</option>
              <option value="done">done</option>
            </select>
          </label>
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
      assert.match(err.message, /useStore\(app\.collection/);
      assert.doesNotMatch(err.message, /useRecords|useChildRecords|wallet\.demo/);
      return true;
    });

    // 3. Broken write form violating Ajv JSON schema fails its intent check with exact alert diagnostics.
    const brokenFormPkg: AppBuildPackage = {
      ...interactivePkg,
      manifest: { ...interactivePkg.manifest, appId: 'app-intent-broken-form' },
      verificationChecks: [interactivePkg.verificationChecks![2]!],
      source: {
        tsx: interactivePkg.source.tsx.replace('\n        state,', "\n        state: 'invalid-enum-state',"),
        css: base.source.css,
      },
    };

    await assert.rejects(store.build(brokenFormPkg), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_RUNTIME_INVALID');
      assert.equal(err.status, 422);
      assert.match(err.message, /\[INTENT_CHECK_FAILED\]/);
      assert.match(err.message, /add-task/);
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
            { action: 'click', target: 'Add task', role: 'button' },
            { action: 'fill', target: 'Title', value: 'SEVN' },
            { action: 'fill', target: 'Category', value: 'Seven Corp' },
            { action: 'fill', target: 'Area', value: 'Cloud' },
            { action: 'fill', target: 'Notes', value: 'Verified seven-step flow' },
            { action: 'select', target: 'State', value: 'todo' },
            { action: 'click', target: 'Save task', role: 'button' },
          ],
          expect: [{ kind: 'text_visible', text: 'SEVN' }, { kind: 'no_alert_error' }],
        },
      ],
      source: {
        tsx: `import React, { useState } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
const M = '${TASKS_PROTOCOL_URI}';
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const col = app.collection(M, 'task');
  const { records } = useStore(col);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('');
  const [area, setArea] = useState('');
  const [notes, setNotes] = useState('');
  const [state, setState] = useState('todo');
  const [err, setErr] = useState('');
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  }
  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      await col.create.run({ title, state, notes: [category, area, notes].filter(Boolean).join(' · ') });
      setOpen(false);
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Save failed');
    }
  };
  return (
    <main className="app-shell">
      <header><h1>Tasks</h1><button type="button" onClick={() => setOpen(true)}>Add task</button></header>
      {open && (
        <form onSubmit={onSubmit}>
          <label>Title<input value={title} onChange={e => setTitle(e.target.value)} /></label>
          <label>Category<input value={category} onChange={e => setCategory(e.target.value)} /></label>
          <label>Area<input value={area} onChange={e => setArea(e.target.value)} /></label>
          <label>Notes<input value={notes} onChange={e => setNotes(e.target.value)} /></label>
          <label>State<select value={state} onChange={e => setState(e.target.value)}><option value="todo">todo</option><option value="done">done</option></select></label>
          {err && <p role="alert">{err}</p>}
          <button type="submit">Save task</button>
        </form>
      )}
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || '')}</li>)}</ul>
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
  const { records } = useStore(app.collection(MOD, 'task'));
  if (!conn.isConnected) {
    return <main><button type="button" onClick={() => void conn.connect()}>Connect wallet</button></main>;
  }
  const stall = () => { const end = Date.now() + 2600; while (Date.now() < end) {} };
  return (
    <main style={{ padding: 24 }}>
      <h1>Mixed Timeout App</h1>
      <button type="button" onClick={stall}>Slow action</button>
      <ul>{records.map(r => <li key={r.record.id}>{String((r.value as any).title || 'Task')}</li>)}</ul>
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

test('published microapp CSP forbids blob: workers and startDistServer enforces dist/_headers during Playwright verification', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-csp-verify-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'lots'), useBwrap: false });
    const buildOnlyStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'build-only'),
      sandbox,
      capturePreviews: false,
    });
    const verifyingStore = new MicroAppArtifactStore({
      rootDir: join(baseDir, 'verifying'),
      sandbox,
      capturePreviews: true,
    });

    // 1. Verify built _headers tightens worker-src strictly to 'self' (no blob:).
    const cleanPkg = createMapTabsBuildPackage();
    const built = await buildOnlyStore.build(cleanPkg);
    const headersFile = built.files.find(f => f.path === '_headers');
    assert.ok(headersFile, 'built artifact must include _headers');
    const headersText = Buffer.from(headersFile.data, 'base64').toString('utf8');
    assert.match(headersText, /worker-src 'self';/);
    assert.doesNotMatch(headersText, /worker-src[^;]*blob:/);

    // 2. Verify startDistServer applies Content-Security-Policy from dist/_headers and hides /_headers itself,
    //    and works gracefully when dist/_headers is absent.
    const { startDistServer, closeDistServer } = await import('./microapps/screenshots/browser.js');
    const distWithHeaders = join(baseDir, 'dist-with-headers');
    await mkdir(distWithHeaders, { recursive: true });
    for (const file of built.files) {
      const target = join(distWithHeaders, file.path);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, Buffer.from(file.data, 'base64'));
    }
    const srv1 = await startDistServer(distWithHeaders);
    try {
      const res = await fetch(`${srv1.baseUrl}/`);
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /worker-src 'self';/);
      assert.doesNotMatch(csp, /worker-src[^;]*blob:/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const rawHeadersRes = await fetch(`${srv1.baseUrl}/_headers`);
      assert.equal(rawHeadersRes.status, 404, '/_headers itself must not be served as a static asset');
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

    // 3. Verify Playwright catches a blob: Worker CSP bypass attempt at verification time.
    const blobWorkerPkg: AppBuildPackage = {
      ...cleanPkg,
      manifest: { ...cleanPkg.manifest, appId: 'app-csp-blob-worker-test', dataSources: [] },
      source: {
        tsx: `import React, { useEffect } from 'react';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore } from './runtime';
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection('${TASKS_PROTOCOL_URI}', 'task'));
  useEffect(() => {
    if (!conn.isConnected) return;
    const blob = new Blob(['self.postMessage("pwned")'], { type: 'application/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    return () => w.terminate();
  }, [conn.isConnected]);
  if (!conn.isConnected) return <main><button type="button" onClick={() => void conn.connect()}>Connect</button></main>;
  return <main><h1>Blob Worker Test</h1><ul>{records.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)}</li>)}</ul></main>;
}`,
        css: 'main { padding: 16px; }',
      },
    };
    await assert.rejects(
      () => verifyingStore.build(blobWorkerPkg),
      (err: unknown) => {
        assert.ok(err instanceof MicroAppBuildError);
        assert.equal(err.code, 'APP_RUNTIME_INVALID');
        assert.match(err.message, /Content Security Policy|worker-src|SecurityError/i);
        return true;
      },
    );
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('createScreenshotCollector steps down JPEG quality (78 -> 60 -> 40) when initial shots exceed 400 KiB', async () => {
  const qualitiesTried: number[] = [];
  const fakePage = {
    screenshot: async ({ quality }: { type: 'jpeg'; quality: number }) => {
      qualitiesTried.push(quality);
      // Oversized at 78 and 60, fits under 400 KiB at 40.
      return Buffer.alloc(quality > 40 ? 450_000 : 180_000, 0xaa);
    },
  } as any;
  const shots: any[] = [];
  const takeShot = createScreenshotCollector({ shots, maxScreenshots: 4, isTimedOut: () => false });
  const ok = await takeShot(fakePage, 'desktop-overview', 'Desktop overview', 'desktop', DESKTOP_VIEWPORT);
  assert.equal(ok, true, 'must succeed after stepping down JPEG quality to 40');
  assert.deepEqual(qualitiesTried, [78, 60, 40]);
  assert.equal(shots.length, 1);
});

test('Dock Refresh resets renderError and useDataSource ignores stale responses across rapid switches and disconnect', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-dock-refresh-'));
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(baseDir, 'sandbox'), useBwrap: false });
  const store = new MicroAppArtifactStore({ rootDir: join(baseDir, 'artifacts'), sandbox, capturePreviews: false });
  const { startDistServer, closeDistServer, launchHeadlessChromium } = await import(
    './microapps/screenshots/browser.js'
  );
  let browser: Awaited<ReturnType<typeof launchHeadlessChromium>> | undefined;
  let server: Awaited<ReturnType<typeof startDistServer>>['server'] | undefined;
  let server2: Awaited<ReturnType<typeof startDistServer>>['server'] | undefined;
  try {
    // 1. Dock Refresh clears renderError after AppErrorBoundary catches a crash.
    const pkg = createMapTabsBuildPackage();
    pkg.manifest.appId = 'app-dock-refresh-err';
    pkg.source.tsx = `import React from 'react';
export default function App() {
  if (sessionStorage.getItem('briand-allow-recover') !== '1') {
    throw new Error('Transient render boom');
  }
  return <main><h1>Recovered cleanly</h1></main>;
}`;
    const artifact = await store.build(pkg);
    const distDir = join(baseDir, 'dist');
    await mkdir(distDir, { recursive: true });
    for (const file of artifact.files) {
      await writeFile(join(distDir, file.path), Buffer.from(file.data, 'base64'));
    }
    const srv = await startDistServer(distDir);
    server = srv.server;
    browser = await launchHeadlessChromium(15_000, () => false);
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    const page = await context.newPage();
    await page.goto(`${srv.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[role="alert"]', { timeout: 10_000 });
    assert.match((await page.textContent('#runtime-status')) ?? '', /Transient render boom/);

    // Allow recovery on next mount, then click Dock toggle + Refresh -> error boundary remounts AND renderError clears!
    await page.evaluate(() => sessionStorage.setItem('briand-allow-recover', '1'));
    await page.click('#runtime-dock-toggle');
    await page.click('#runtime-refresh');
    await page.waitForSelector('#app h1', { timeout: 10_000 });
    assert.equal(await page.textContent('#app h1'), 'Recovered cleanly');
    assert.equal(await page.textContent('#runtime-status'), 'Sample data preview');

    // 2. useDataSource ignores stale out-of-order responses on rapid switch and disconnect.
    const dsPkg = createMapTabsBuildPackage();
    dsPkg.manifest.appId = 'app-datasource-race';
    dsPkg.manifest.dataSources = [
      {
        id: 'slow',
        label: 'Slow Source',
        url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot',
        format: 'json',
        corsDirect: true,
      },
      {
        id: 'fast',
        label: 'Fast Source',
        url: 'https://api.coinbase.com/v2/prices/ETH-USD/spot',
        format: 'json',
        corsDirect: true,
      },
    ];
    dsPkg.source.tsx = `import React, { useState } from 'react';
import { useDataSource } from './runtime';
export default function App() {
  const [src, setSrc] = useState<'slow' | 'fast'>('slow');
  const { data, loading } = useDataSource<{ value: string }>(src);
  return (
    <main>
      <button type="button" id="switch-fast" onClick={() => setSrc('fast')}>Fast</button>
      <button type="button" id="switch-slow" onClick={() => setSrc('slow')}>Slow</button>
      <div id="ds-state">{loading ? 'loading' : 'idle'}:{data?.value ?? 'none'}</div>
    </main>
  );
}`;
    const dsArtifact = await store.build(dsPkg);
    const distDir2 = join(baseDir, 'dist-ds');
    await mkdir(distDir2, { recursive: true });
    for (const file of dsArtifact.files) {
      await writeFile(join(distDir2, file.path), Buffer.from(file.data, 'base64'));
    }
    const srv2 = await startDistServer(distDir2);
    server2 = srv2.server;

    const dsPage = await context.newPage();
    const dsErrors: string[] = [];
    dsPage.on('pageerror', (err: Error) => dsErrors.push(err.message));
    let releaseSlow!: () => void;
    let slowCount = 0;
    await dsPage.route('https://api.coinbase.com/**', async route => {
      const url = route.request().url();
      if (url.includes('BTC-USD')) {
        slowCount += 1;
        await new Promise<void>(resolve => {
          releaseSlow = resolve;
        });
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ value: `stale-btc-${slowCount}` }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ value: 'fresh-eth' }),
      });
    });

    // Prevent host.js auto-bootstrap so we can mount app.js cleanly with a controllable ApplicationRuntime stub.
    await dsPage.route('**/host.js', route =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }),
    );
    await dsPage.goto(`${srv2.baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await dsPage.evaluate(`(async () => {
      const [manifest, modules] = await Promise.all([
        fetch('./manifest.json').then(r => r.json()),
        fetch('./modules.json').then(r => r.json()),
      ]);
      const boot = { manifest, modules, fixtures: {}, demo: false, demoSplash: false };
      globalThis.__BRIAND_APP_BOOT__ = boot;
      const appMod = await import(new URL('./app.js', location.href).href);
      const listeners = new Set();
      const ac = new AbortController();
      let snap = Object.freeze({
        phase: 'connected',
        enbox: { connectedDid: 'did:jwk:test' },
        session: { did: 'did:jwk:test', identity: { name: 'Test' }, signal: ac.signal },
        sync: { state: 'idle', connectivity: 'online' },
      });
      const conn = {
        getSnapshot() { return snap; },
        subscribe(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async initialize() { return snap; },
        async connect() { return snap; },
        async connectVault() { return snap; },
        async refresh() { return snap; },
        async refreshDwnEndpoints() { return snap; },
        async retryRemote() { return snap; },
        async dispose() { ac.abort(); },
        async disconnect() {
          snap = Object.freeze({ phase: 'disconnected' });
          for (const fn of [...listeners]) fn(snap);
          return snap;
        },
      };
      globalThis.__disconnectTestApp = () => conn.disconnect();
      const fakeApp = {
        manifest: { modules: [] },
        connection: conn,
        subscribe() { return () => {}; },
        store() { return {}; },
        async initialize() { return snap; },
        async dispose() { await conn.dispose(); },
      };
      appMod.mountEnboxApp(document.getElementById('app'), boot, fakeApp);
    })()`);

    // Request 1 (slow) is in flight -> switch rapidly to fast -> fast resolves immediately.
    await dsPage.waitForSelector('#ds-state', { timeout: 10_000 }).catch((err: unknown) => {
      throw new Error(`${err instanceof Error ? err.message : String(err)} | pageerrors=${JSON.stringify(dsErrors)}`);
    });
    await dsPage.waitForFunction(() => document.getElementById('ds-state')?.textContent === 'loading:none');
    await dsPage.click('#switch-fast');
    await dsPage.waitForFunction(() => document.getElementById('ds-state')?.textContent === 'idle:fresh-eth');

    // Now resolve the stale slow request -> MUST NOT overwrite fresh-eth!
    releaseSlow();
    await dsPage.waitForTimeout(100);
    assert.equal(await dsPage.textContent('#ds-state'), 'idle:fresh-eth');

    // Switch back to slow (in-flight), then disconnect before it resolves -> late response must stay ignored!
    await dsPage.click('#switch-slow');
    await dsPage.waitForFunction(() => document.getElementById('ds-state')?.textContent?.startsWith('loading:'));
    await dsPage.evaluate(() => (globalThis as any).__disconnectTestApp());
    releaseSlow();
    await dsPage.waitForTimeout(100);
    assert.equal(await dsPage.locator('#ds-state').count(), 0, 'disconnected app stays unmounted');
  } finally {
    if (browser) {
      const toClose = browser;
      await closeWithTimeout(() => toClose.close(), 5_000);
    }
    if (server) await closeDistServer(server);
    if (server2) await closeDistServer(server2);
    await rm(baseDir, { recursive: true, force: true });
  }
});
