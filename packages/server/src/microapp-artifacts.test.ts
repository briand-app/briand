import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { findModule, moduleDirectory, moduleFingerprintSource } from '@briand/shared/module-directory';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { canonicalJson, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import { validateImportedSchema } from './schema-validation.js';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { WorkerSandboxManager } from './worker-sandbox.js';
import { sourceArchiveZip } from './zip-archive.js';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { releaseDigest, releaseFile, upgradeHostedShell, verifiedPublicRelease } from './published-wallet-origin.js';

export function sampleAppPackage(): AppBuildPackage {
  const bundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  return {
    manifest: { schemaVersion: 1, appId: 'app-watchlist-test', name: 'Watchlist', description: 'A personal watchlist dashboard.', runtimeVersion: 1, bindings: [{ module: STOCKS_PROTOCOL_URI, fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'), paths: ['holding'], permissions: ['read'] }], dataSources: [] },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: {
      tsx: `import React, {useState} from 'react'; import {useRecords} from './bridge';
export default function App(){ const {records,loading,error,refresh}=useRecords('${STOCKS_PROTOCOL_URI}','holding'); const [filter,setFilter]=useState(''); return <main><h1>My watchlist</h1><label>Filter<input aria-label="Filter" value={filter} onChange={e=>setFilter(e.target.value)}/></label><button onClick={()=>void refresh()}>Refresh records</button>{loading?<p>Loading…</p>:null}{error?<p role="alert">{error}</p>:null}<ul>{records.filter(r=>String(r.data.symbol).includes(filter)).map(r=><li key={r.id}>{String(r.data.symbol)}</li>)}</ul></main>}`,
      css: 'body{margin:0;font-family:system-ui;color:#243b2b;background:#f7f8f5}main{max-width:900px;margin:auto;padding:32px}li{padding:12px;background:white;margin:8px 0}input,button{padding:10px;margin:8px}',
    },
  };
}

test('all buildable catalog modules fit a real portable app and its encrypted version record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-whole-directory-'));
  const store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  try {
    const bundles = moduleDirectory().map(item => item.bundle);
    const input = sampleAppPackage();
    input.modules = bundles.map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
    input.manifest.bindings = bundles.flatMap(bundle => {
      const paths = reachableAppPaths(bundle, bundles);
      return paths.length ? [{ module: bundle.definition.module, fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
        paths, permissions: ['read', 'write'] as Array<'read' | 'write'> }] : [];
    });
    assert.ok(input.manifest.bindings.length > 40);
    input.source.tsx = "import React from 'react'; export default function App(){return <main>Workspace</main>;}";
    const artifact = await store.build(input);
    const manifest = JSON.parse(Buffer.from(artifact.files.find(file => file.path === 'manifest.json')!.data, 'base64').toString());
    assert.deepEqual(manifest.bindings, input.manifest.bindings);
    assert.equal(sourceArchiveZip(artifact.sourceArchive).readUInt32LE(0), 0x04034b50);
    assert.ok(Buffer.byteLength(JSON.stringify({ ...input.manifest, sourceArchive: artifact.sourceArchive, source: input.source })) < 430_000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Goals and Bookmarks preview usable authored records with valid combinations and distinct states', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-sample-data-'));
  const store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  const goals = findModule('goals')!.bundle, bookmarks = findModule('bookmarks')!.bundle;
  const privateUri = 'https://private.example/modules/library';
  const privateSchemaUri = privateUri + '/schemas/item';
  const privateBundle: ProtocolBundle = {
    id: 'user-library', label: 'Library', description: '', source: 'imported',
    definition: { module: privateUri, published: false, types: { item: { schema: privateSchemaUri, dataFormats: ['application/json'], encryptionRequired: true } }, structure: { item: {} } },
    schemas: { [privateSchemaUri]: { type: 'object', properties: { title: {type:'string'} }, examples: [{title:'PRIVATE-EXAMPLE-CANARY'}] } },
  };
  try {
    const input = sampleAppPackage();
    const selected = [[goals, 'goal'], [bookmarks, 'bookmark'], [privateBundle, 'item']] as const;
    input.modules = selected.map(([bundle]) => ({ ...bundle, paths: protocolPaths(bundle) }));
    input.manifest.bindings = selected.map(([bundle, path]) => ({
      module: bundle.definition.module,
      fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
      paths: [path],
      permissions: ['read'],
    }));
    input.source.tsx = `import React from 'react';import {useRecords} from './bridge';export default function App(){const goals=useRecords('${goals.definition.module}','goal');const bookmarks=useRecords('${bookmarks.definition.module}','bookmark');return <main>{goals.records.map(r=><p key={r.id}>{r.data.name}</p>)}{bookmarks.records.map(r=><p key={r.id}>{r.data.title}</p>)}</main>}`;
    const artifact = await store.build(input);
    const data = Buffer.from(artifact.files.find(f => f.path === 'fixtures.json')!.data,'base64').toString('utf8');
    assert.ok(!data.includes('PRIVATE-EXAMPLE-CANARY'));
    const fixtures = JSON.parse(data);
    const goalRows = fixtures[goals.definition.module + '#goal'].map((row: any) => row.data);
    const bookmarkRows = fixtures[bookmarks.definition.module + '#bookmark'].map((row: any) => row.data);
    assert.deepEqual(goalRows.map((row:any) => row.state), ['planned', 'active', 'paused']);
    assert.equal(new Set(goalRows.map((row:any) => row.name)).size, 3);
    assert.deepEqual(goalRows[0].target, {value:'10',unit:'km'});
    assert.equal(new Set(bookmarkRows.map((row:any) => row.title)).size, 3);
    assert.ok(bookmarkRows.every((row:any) => new URL(row.url).hostname === 'example.com' && !row.record));
    for (const [bundle, path, rows] of [[goals,'goal',goalRows],[bookmarks,'bookmark',bookmarkRows]] as const) {
      for (const row of rows) assert.equal((await validateImportedSchema(bundle.schemas[bundle.definition.types[path].schema!],bundle.schemas,row)).valid, true);
    }

    // Events fixtures stagger dates and venues across demo records so calendar and map previews show realistic spread.
    const events = findModule('events')!.bundle;
    const eventsInput = sampleAppPackage();
    eventsInput.modules = [{ ...events, paths: protocolPaths(events) }];
    eventsInput.manifest.bindings = [{
      module: events.definition.module,
      fingerprint: createHash('sha256').update(moduleFingerprintSource(events)).digest('hex'),
      paths: ['event'],
      permissions: ['read'],
    }];
    eventsInput.source.tsx = `import React from 'react';import {useRecords} from './bridge';export default function App(){const ev=useRecords('${events.definition.module}','event');return <main>{ev.records.length}</main>}`;
    const eventsArtifact = await store.build(eventsInput);
    const eventsFixtures = JSON.parse(Buffer.from(eventsArtifact.files.find(f => f.path === 'fixtures.json')!.data, 'base64').toString('utf8'));
    const eventRows = eventsFixtures[events.definition.module + '#event'].map((row: any) => row.data);
    assert.equal(eventRows.length, 3);
    assert.equal(new Set(eventRows.map((row: any) => row.startsAt ?? row.startsOn)).size, 3);
    for (const row of eventRows) {
      assert.equal((await validateImportedSchema(events.schemas[events.definition.types.event.schema!], events.schemas, row)).valid, true);
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('micro-app builds are real static bundles with portable source and immutable receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-build-'));
  const store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  try {
    const input = sampleAppPackage();
    const artifact = await store.build(input);
    assert.ok(artifact.files.some(file => file.path === 'host.js' && file.size > 1000));
    assert.ok(artifact.files.some(file => file.path === 'app.js' && file.size > 1000));
    assert.ok(artifact.files.some(file => file.path === 'sw.js' && file.size > 1000));
    assert.equal((await store.build(input)).digest, artifact.digest);
    assert.equal((await store.read(input.manifest.appId, artifact.versionId)).versionId, artifact.versionId);
    const source = JSON.parse(gunzipSync(Buffer.from(artifact.sourceArchive, 'base64')).toString('utf8'));
    assert.equal(source['src/App.tsx'], input.source.tsx);
    assert.ok(source['package-lock.json']);
    for (const path of ['build-host.mjs', 'src/bootstrap.ts', 'src/sw.ts']) assert.ok(source[path], path);
    assert.match(source['README.md'], /prepareBrowser/);
    assert.equal(Object.keys(source).some(path => path.includes('node_modules') || path.includes('.env')), false);
    const manifest = JSON.parse(Buffer.from(artifact.files.find(file => file.path === 'manifest.json')!.data, 'base64').toString('utf8'));
    assert.equal(manifest.ownerDid, undefined);
    // Top-level metadata.agentGuidance is stripped from published modules.json and sourceArchive
    // while keeping title/description, and metadata is removed completely if agentGuidance was its only key.
    const withGuidanceInput = {
      ...input,
      modules: input.modules.map((mod, idx) => ({
        ...mod,
        definition: {
          ...mod.definition,
          metadata: idx === 0
            ? { title: 'Watchlist', description: 'Track holdings.', agentGuidance: 'Internal LLM prompt.' }
            : { agentGuidance: 'Only guidance.' },
        },
      })),
    };
    const guidanceArtifact = await store.build(withGuidanceInput);
    const builtModules = JSON.parse(Buffer.from(guidanceArtifact.files.find(file => file.path === 'modules.json')!.data, 'base64').toString('utf8'));
    assert.deepEqual(builtModules[0].definition.metadata, { title: 'Watchlist', description: 'Track holdings.' });
    if (builtModules[1]) assert.equal(builtModules[1].definition.metadata, undefined);
    const guidanceSource = JSON.parse(gunzipSync(Buffer.from(guidanceArtifact.sourceArchive, 'base64')).toString('utf8'));
    const archivedModules = JSON.parse(guidanceSource['modules.json']);
    assert.deepEqual(archivedModules[0].definition.metadata, { title: 'Watchlist', description: 'Track holdings.' });
    assert.equal('agentGuidance' in (archivedModules[0].definition.metadata ?? {}), false);
    await assert.rejects(store.read('../escape', artifact.versionId), /not found/);
    // Safe HTTPS/data URLs survive cleanly; unsafe CSS execution primitives are rejected.
    const styled = await store.build({ ...input, source: { ...input.source, css: 'html{scroll-behavior:smooth}\n.card{background:#fff url("https://example.com/bg.png") no-repeat}\n.pin{background-image:url("data:image/svg+xml,<svg></svg>")}' } });
    const builtCss = Buffer.from(styled.files.find(file => file.path === 'styles.css')!.data, 'base64').toString('utf8');
    assert.match(builtCss, /scroll-behavior:smooth/);
    assert.match(builtCss, /https:\/\/example\.com\/bg\.png/);
    assert.match(builtCss, /data:image\/svg\+xml/);
    assert.doesNotMatch(builtCss, /\.leaflet-container/);
    await assert.rejects(store.build({ ...input, source: { ...input.source, css: '.a{width:expression(alert(1))}' } }), /cannot use expression\(/);
    await assert.rejects(store.build({ ...input, source: { ...input.source, css: '.a{behavior:url(x.htc)}' } }), /cannot use behavior:/);
    await assert.rejects(store.build({ ...input, source: { ...input.source, css: '.a{background:url("javascript:alert(1)")}' } }), /cannot use url\(/);
    await assert.rejects(store.build({ ...input, source: { ...input.source, tsx: `import {AuthManager} from '@enbox/browser';export default function App(){return null;}` } }), /only import react, \.\/bridge, leaflet, and lucide-react/);

    // The check is for what would stop the app running, and it says where. A hand-narrowed record
    // type that strict typing would reject still builds, because the code is correct when it runs.
    const app = (body: string) => ({
      ...input,
      manifest: { ...input.manifest, bindings: input.manifest.bindings.map(binding => ({ ...binding, permissions: ['read', 'write'] as Array<'read' | 'write'> })) },
      source: { ...input.source, tsx: `import { useState } from 'react';\nimport { useRecords, updateRecord } from './bridge';\n${body}` },
    });
    await store.build(app(`type Row = { id: string; data: { symbol?: string } };
      export default function App(){ const rows = useRecords('${STOCKS_PROTOCOL_URI}', 'holding').records as Row[]; const [busy] = useState<string>(0 as any);
        return <ul>{rows.map(row => <li key={row.id}><button onClick={() => void updateRecord('${STOCKS_PROTOCOL_URI}', 'holding', row, { ...row.data })}>{row.data.symbol}{busy}</button></li>)}</ul>; }`));
    // Standard web APIs (fetch, localStorage, iframe) and Leaflet/lucide-react build cleanly, and
    // importing leaflet auto-bundles sanitized Leaflet CSS into styles.css without relative image URLs.
    const mapArtifact = await store.build({
      ...input,
      source: {
        ...input.source,
        tsx: `import React, { useEffect, useRef } from 'react';
          import L from 'leaflet';
          import 'leaflet/dist/leaflet.css';
          import { MapPin } from 'lucide-react';
          import { useRecords } from './bridge';
          export default function App() {
            const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
            const mapRef = useRef<HTMLDivElement>(null);
            useEffect(() => {
              if (!mapRef.current) return;
              const map = L.map(mapRef.current).setView([28.5, -81.3], 11);
              return () => { map.remove(); };
            }, []);
            const loadCache = () => {
              void fetch('https://photon.komoot.io/api/?q=Orlando');
              return localStorage.getItem('cache');
            };
            return <main><div ref={mapRef} /><MapPin size={16} /><iframe title="embed" src="https://example.com" /><button onClick={loadCache}>{records.length}</button></main>;
          }`,
      },
    });
    const mapCss = Buffer.from(mapArtifact.files.find(file => file.path === 'styles.css')!.data, 'base64').toString('utf8');
    assert.match(mapCss, /\.leaflet-container/);
    assert.doesNotMatch(mapCss, /url\(\s*["']?images\//i);

    await assert.rejects(store.build(app(`export default function App(){ const [n] = useState(0); return <p onClick={() => void eval(missing)}>{n}</p>; }`)), (error: Error) => {
      assert.match(error.message, /App\.tsx line 3: Cannot find name 'missing'/);
      assert.match(error.message, /eval is not allowed in generated app code/);
      assert.match(error.message, /> export default function App/);
      assert.doesNotMatch(error.message, /build\.mjs|at checkTypes|node:internal/);
      return true;
    });
    await assert.rejects(store.build(app(`export default function App(){ return <figure><object data="x" /><div dangerouslySetInnerHTML={{ __html: '' }} /><script>{'alert(1)'}</script></figure>; }`)), (error: Error) => {
      assert.match(error.message, /<object> is not allowed/);
      assert.match(error.message, /dangerouslySetInnerHTML is not (?:allowed|available)/);
      assert.match(error.message, /<script> is not allowed/);
      assert.doesNotMatch(error.message, /<figure> is not available/);
      return true;
    });
    await assert.rejects(store.build(app(`export function App(){ return null; }`)), /App\.tsx must be a module whose default export is the React component/);

    for (const contextArgument of ['', ', missing']) {
      const source = `import {useRecords as rows} from './bridge'; const missing = undefined;
        export default function App(){ const notes=rows('${STOCKS_PROTOCOL_URI}', 'holding/note'${contextArgument});return null; }`;
      await assert.rejects(store.build({ ...input, source: { ...input.source, tsx:source } }), /Nested useRecords needs a parent contextId/);
    }
    await assert.rejects(store.build({ ...input, requireWalletUi: true }), /useWallet\(\)/);
    await assert.rejects(store.build({
      ...input,
      requireWalletUi: true,
      source: {
        ...input.source,
        tsx: input.source.tsx
          .replace("import {useRecords} from './bridge';", "import {useRecords, useWallet} from './bridge';")
          .replace('export default function App(){', 'export default function App(){ const wallet=useWallet(); void wallet;'),
      },
    }), /wallet\.connect\(\)/);
    await store.build({
      ...input,
      requireWalletUi: true,
      source: {
        ...input.source,
        tsx: input.source.tsx
          .replace("import {useRecords} from './bridge';", "import {useRecords, useWallet} from './bridge';")
          .replace('export default function App(){', 'export default function App(){ const wallet=useWallet(); if (!wallet.connected && !wallet.demo) return <button onClick={() => wallet.connect()}>Connect</button>;'),
      },
    });

    // Past versions remain readable for preview, export and rollback. The
    // original ten file paths/digests are retained without adding a fake sw.js.
    const legacyVersion = 'v-' + 'b'.repeat(40);
    const brandingOnly = new Set(['icon.svg', 'icon-192.png']);
    const files = artifact.files.flatMap(file => (file.path === 'sw.js' || brandingOnly.has(file.path)) ? [] : file.path === 'app.js' ? [{ ...file, path: 'frame.js' }, { ...file, path: 'worker.js' }] : [file]);
    const digest = createHash('sha256').update(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size })))).digest('hex');
    const legacyDir = join(dir, 'artifacts', artifact.appId, legacyVersion);
    await mkdir(legacyDir);
    await writeFile(join(legacyDir, 'artifact.json'), JSON.stringify({ ...artifact, files, digest, versionId: legacyVersion }));
    assert.equal((await store.read(artifact.appId, legacyVersion)).digest, digest);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('build.mjs catches invalid bindings, read-only writes, unknown data sources, strict fields, missing wallet.connect, and unsupported DOM event props', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-static-checks-'));
  const store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  try {
    const base = sampleAppPackage();
    const writableBase = {
      ...base,
      manifest: {
        ...base.manifest,
        bindings: base.manifest.bindings.map(binding => ({ ...binding, permissions: ['read', 'write'] as Array<'read' | 'write'> })),
        dataSources: [{ id: 'quotes', label: 'Quotes', url: 'https://quotes.example.com/v1', format: 'json' as const }],
      },
    };

    // Valid usage of currentTarget.value, preventDefault, and declared source passes cleanly.
    await store.build({
      ...writableBase,
      requireWalletUi: true,
      source: {
        ...writableBase.source,
        tsx: `import React, { useState } from 'react';
          import { useWallet, useRecords, createRecord, useDataSource } from './bridge';
          export default function App() {
            const wallet = useWallet();
            const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
            const feed = useDataSource('quotes');
            const [sym, setSym] = useState('');
            if (!wallet.connected && !wallet.demo) return <main><button onClick={() => wallet.connect()}>Connect</button></main>;
            const submit = async (e: React.FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              await createRecord('${STOCKS_PROTOCOL_URI}', 'holding', { symbol: sym, status: 'watching' });
            };
            return <main><form onSubmit={submit}><input value={sym} onChange={e => setSym(e.currentTarget.value)} /><button>Add</button></form>{records.length}{feed.loading ? 'loading' : ''}</main>;
          }`,
      },
    });

    // Rejects unknown binding path & read-only write & unknown sourceId.
    await assert.rejects(store.build({
      ...base,
      source: {
        ...base.source,
        tsx: `import React from 'react';
          import { useRecords, createRecord, useDataSource } from './bridge';
          export default function App() {
            const badRead = useRecords('${STOCKS_PROTOCOL_URI}', 'nonexistent');
            const badFeed = useDataSource('missing-feed');
            const onAdd = () => void createRecord('${STOCKS_PROTOCOL_URI}', 'holding', { symbol: 'AAPL', status: 'watching' });
            return <main><button onClick={onAdd}>{badRead.records.length}{String(badFeed.loading)}</button></main>;
          }`,
      },
    }), (error: Error) => {
      assert.match(error.message, /Unknown collection binding/);
      assert.match(error.message, /is read-only/);
      assert.match(error.message, /Unknown data source 'missing-feed'/);
      return true;
    });

    // Rejects hallucinated literal field name on additionalProperties:false schema.
    await assert.rejects(store.build({
      ...writableBase,
      source: {
        ...writableBase.source,
        tsx: `import React from 'react';
          import { createRecord } from './bridge';
          export default function App() {
            return <button onClick={() => void createRecord('${STOCKS_PROTOCOL_URI}', 'holding', { tickerSymbol: 'AAPL', status: 'watching' })}>Add</button>;
          }`,
      },
    }), /Field 'tickerSymbol' is not declared in the schema/);

    // Allows standard React DOM controls, refs, propagation guards, and full event targets.
    await store.build({
      ...base,
      source: {
        ...base.source,
        tsx: `import React, { useRef } from 'react';
          export default function App() {
            const ref = useRef<HTMLInputElement>(null);
            return <dialog open onClick={e => { if (e.target === e.currentTarget) void window.innerWidth; }}>
              <form onDragStart={() => {}}><input ref={ref} autoFocus onChange={e => { e.stopPropagation(); void e.nativeEvent; void e.target.closest('form'); }} /></form>
            </dialog>;
          }`,
      },
    });
    // Still rejects eval, Function, importScripts, and unapproved packages.
    await assert.rejects(store.build({
      ...base,
      source: {
        ...base.source,
        tsx: `import React from 'react';
          export default function App() {
            return <button onClick={() => { void Function('return 1')(); void importScripts('/'); }}>Go</button>;
          }`,
      },
    }), (error: Error) => {
      assert.match(error.message, /Function is not allowed/);
      assert.match(error.message, /importScripts is not allowed/);
      return true;
    });
    await assert.rejects(store.build({
      ...base,
      source: {
        ...base.source,
        tsx: `import axios from 'axios';
          export default function App() {
            return <button>{String(Boolean(axios))}</button>;
          }`,
      },
    }), (error: Error) => {
      assert.match(error.message, /only import react, \.\/bridge, leaflet, and lucide-react/);
      return true;
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('build.mjs rejects API-key-required or blocked map tile hosts and swapped Esri {z}/{x}/{y} tiles while allowing keyless tiles and Google Maps links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-map-tile-checks-'));
  const store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  try {
    const base = sampleAppPackage();
    const withTile = (tileExpr: string, extraJsx = '') => ({
      ...base,
      source: {
        ...base.source,
        tsx: `import React, { useEffect, useRef } from 'react';
          import L from 'leaflet';
          export default function App() {
            const ref = useRef<HTMLDivElement>(null);
            useEffect(() => {
              if (!ref.current) return;
              const map = L.map(ref.current).setView([25.76, -80.19], 12);
              L.tileLayer(${tileExpr}, { maxZoom: 19 }).addTo(map);
              return () => { map.remove(); };
            }, []);
            return <main><div ref={ref} />${extraJsx}</main>;
          }`,
      },
    });

    // Keyless Esri {z}/{y}/{x}, OSM HOT {z}/{x}/{y}, ArcGIS forStorage=false geocoder, and normal Google Maps external deep links build cleanly.
    await store.build(withTile(
      `'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'`,
      `<a href="https://www.google.com/maps/search/?api=1&query=Miami" data-geo="https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&maxLocations=1&forStorage=false">Open in Maps</a>`,
    ));
    await store.build(withTile(`'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png'`));

    // Rejects CARTO (both string and template literal), Stadia, Mapbox, MapTiler, Thunderforest, Google tile/API hosts, Wikimedia, swapped Esri {z}/{x}/{y}, and ArcGIS forStorage=true.
    const rejectedCases: Array<[string, RegExp]> = [
      [`'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png'`, /CARTO basemap tiles.*require an API key/],
      ['`https://{s}.basemaps.cartocdn.com/${"dark_all"}/{z}/{x}/{y}{r}.png`', /CARTO basemap tiles.*require an API key/],
      [`'https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png'`, /Stadia\/Stamen map tiles/],
      [`'https://api.mapbox.com/styles/v1/mapbox/streets-v12/tiles/{z}/{x}/{y}'`, /Mapbox map tiles/],
      [`'https://api.maptiler.com/maps/streets/{z}/{x}/{y}.png'`, /MapTiler map tiles/],
      [`'https://tile.thunderforest.com/cycle/{z}/{x}/{y}.png'`, /Thunderforest map tiles/],
      [`'https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}'`, /Google Maps API\/tile endpoints/],
      [`'https://maps.googleapis.com/maps/api/staticmap?center=Miami'`, /Google Maps API\/tile endpoints/],
      [`'https://maps.wikimedia.org/osm-intl/{z}/{x}/{y}.png'`, /Wikimedia map tiles/],
      [`'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{x}/{y}'`, /\{z\}\/\{y\}\/\{x\}/],
      [`'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&forStorage=true'`, /forStorage=false/],
    ];
    for (const [expr, expected] of rejectedCases) {
      await assert.rejects(store.build(withTile(expr)), expected, `Expected ${expr} to be rejected`);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('MicroAppArtifactStore remoteBuilderUrl retries once on transient 503 and returns validated artifact', async t => {
  const localDir = await mkdtemp(join(tmpdir(), 'briand-remote-seed-'));
  const remoteCacheDir = await mkdtemp(join(tmpdir(), 'briand-remote-client-'));
  try {
    const pkg = sampleAppPackage();
    const seedStore = new MicroAppArtifactStore({
      rootDir: localDir,
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(localDir, 'sandbox'), useBwrap: false }),
    });
    const built = await seedStore.build(pkg);

    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) =>
      realSetTimeout(cb, ms === 1500 ? 0 : ms, ...args)) as typeof setTimeout);
    let attempts = 0;
    const remoteStore = new MicroAppArtifactStore({
      rootDir: remoteCacheDir,
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(remoteCacheDir, 'sandbox'), useBwrap: false }),
      remoteBuilderUrl: 'http://builder.briand.internal/build',
      remoteBuilderFetch: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return Response.json({ ok: true, artifact: built });
      },
    });
    const artifact = await remoteStore.build(pkg);
    assert.equal(attempts, 2);
    assert.equal(artifact.versionId, built.versionId);
    assert.equal(artifact.digest, built.digest);
  } finally {
    await rm(localDir, { recursive: true, force: true });
    await rm(remoteCacheDir, { recursive: true, force: true });
  }
});

test('microapp builds emit branded title, light/dark theme-color, valid SVG/PNG icons without standalone PWA mode, and stay readable for legacy artifacts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-branded-artifact-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
  });
  try {
    const pkg = sampleAppPackage();
    pkg.manifest = {
      ...pkg.manifest,
      appId: 'app-branded-1234',
      name: `Mom's <Recipes> & "Map"`,
      description: 'Track weekend family recipes & venues.',
    };
    pkg.source = {
      ...pkg.source,
      css: [
        '/* --bg: #000000; --accent: #ff00ff; */',
        '.quote::before { content: "/* keep"; }',
        '.toast { --bg: #dc2626; --accent: #dc2626; }',
        '@media not (prefers-color-scheme: dark) { :root { --ground: #faf6ef; --accent: #10b981; } }',
        ':root[data-theme=dark] { --bg: #14171f; --accent: #34d399; }',
        '.quote::after { content: "*/"; }',
        'main { padding: 16px; }',
      ].join('\n'),
    };

    const artifact = await store.build(pkg);
    const byPath = new Map(artifact.files.map(file => [file.path, Buffer.from(file.data, 'base64')]));

    const indexHtml = byPath.get('index.html')!.toString('utf8');
    assert.match(indexHtml, /<title>Mom&#39;s &lt;Recipes&gt; &amp; &quot;Map&quot;<\/title>/);
    assert.match(indexHtml, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.doesNotMatch(indexHtml, /viewport-fit=cover/);
    assert.match(indexHtml, /<link rel="icon" type="image\/svg\+xml" href="\.\/icon\.svg">/);
    assert.match(indexHtml, /<link rel="apple-touch-icon" sizes="192x192" href="\.\/icon-192\.png">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#faf6ef" media="\(prefers-color-scheme: light\)">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#14171f" media="\(prefers-color-scheme: dark\)">/);
    assert.match(indexHtml, /calc\(14px \+ env\(safe-area-inset-bottom,0px\)\)/);
    // Keep microapps opening in the real browser (no standalone PWA chrome removal or split iOS storage).
    assert.doesNotMatch(indexHtml, /apple-mobile-web-app-capable|rel="manifest"/);
    assert.equal(byPath.has('manifest.webmanifest'), false);
    assert.equal(byPath.has('icon-512.png'), false);

    // Host bundle passes the branded app icon to BrowserConnectHandler (avoiding 404 /favicon.ico).
    const hostJs = byPath.get('host.js')!.toString('utf8');
    assert.match(hostJs, /\.\/icon\.svg/);

    const svg = byPath.get('icon.svg')!.toString('utf8');
    assert.match(svg, /^<svg /);
    assert.match(svg, /#10b981/);
    // Mid-bright emerald (#10b981) uses dark ink (#111827) for WCAG AA large-text contrast.
    assert.match(svg, /fill="#111827"/);
    assert.match(svg, />MR</);
    assert.doesNotMatch(svg, /<script/i);

    // Verify real PNG magic signature, IHDR dimensions, and zlib IDAT payload for 192x192 apple-touch-icon.
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = byPath.get('icon-192.png')!;
    assert.ok(png.subarray(0, 8).equals(pngSig), 'icon-192.png must start with valid PNG signature');
    assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
    assert.equal(png.readUInt32BE(16), 192);
    assert.equal(png.readUInt32BE(20), 192);
    const idatLen = png.readUInt32BE(33);
    assert.equal(png.subarray(37, 41).toString('ascii'), 'IDAT');
    const rawPixels = inflateSync(png.subarray(41, 41 + idatLen));
    assert.equal(rawPixels.length, 192 * (1 + 192 * 4));

    // Service worker precaches the generated app icons.
    const sw = byPath.get('sw.js')!.toString('utf8');
    assert.match(sw, /icon\.svg/);
    assert.match(sw, /icon-192\.png/);

    // upgradeHostedShell rebuilds legacy shell with icon.svg + icon-192.png and preserves user assets byte-for-byte.
    const legacyShellInput = artifact.files
      .filter(file => !['sw.js', 'icon.svg', 'icon-192.png'].includes(file.path))
      .map(file => releaseFile(
        file.path,
        file.path === 'index.html'
          ? Buffer.from('<!doctype html><script src="./host.js" defer></script>')
          : Buffer.from(file.data, 'base64'),
      ));
    const upgraded = await upgradeHostedShell(legacyShellInput);
    assert.ok(upgraded.some(file => file.path === 'icon.svg'));
    assert.ok(upgraded.some(file => file.path === 'icon-192.png'));
    assert.deepEqual(upgraded.find(file => file.path === 'app.js')!.data, byPath.get('app.js'));

    // verifiedPublicRelease reproduces the exact digest for branded releases with icon.svg + icon-192.png.
    const headersText = byPath.get('_headers')!.toString('utf8');
    const cspLine = headersText.split('\n').find(line => /Content-Security-Policy:/i.test(line))!;
    const csp = cspLine.slice(cspLine.indexOf(':') + 1).trim();
    const expectedDigest = releaseDigest(artifact.files.map(file => releaseFile(file.path, Buffer.from(file.data, 'base64'))));
    const mockFetch: typeof fetch = async input => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const filePath = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const data = byPath.get(filePath);
      if (!data) return new Response('Not found', { status: 404 });
      const headers = new Headers({
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin',
        'content-security-policy': csp,
        'content-type': filePath.endsWith('.js')
          ? 'application/javascript'
          : filePath.endsWith('.svg')
            ? 'image/svg+xml'
            : filePath.endsWith('.png')
              ? 'image/png'
              : 'text/html',
      });
      return new Response(new Uint8Array(data), { status: 200, headers });
    };
    const verified = await verifiedPublicRelease(mockFetch, 'https://moms-recipes.on.briand.app', expectedDigest);
    assert.equal(verified.effectiveDigest, expectedDigest);
    assert.ok(verified.files.some(file => file.path === 'icon.svg'));
    assert.ok(verified.files.some(file => file.path === 'icon-192.png'));

    // Backward compatibility: pre-icon 10-file artifacts stored on disk still pass store.read() integrity checks.
    const legacyAppId = 'app-legacy-pre-icon';
    const legacyVersionId = `v-${'9'.repeat(40)}`;
    const legacyFiles = ['index.html', 'host.js', 'app.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css', 'sw.js', '_headers']
      .map(name => {
        const data = Buffer.from(`legacy-${name}`);
        return { path: name, sha256: createHash('sha256').update(data).digest('hex'), size: data.length, data: data.toString('base64') };
      });
    const legacyArtifact = {
      appId: legacyAppId,
      versionId: legacyVersionId,
      digest: createHash('sha256').update(canonicalJson(legacyFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))).digest('hex'),
      files: legacyFiles,
      sourceArchive: 'legacy',
    };
    const legacyDir = join(dir, 'artifacts', legacyAppId, legacyVersionId);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(join(legacyDir, 'artifact.json'), JSON.stringify(legacyArtifact));
    const readLegacy = await store.read(legacyAppId, legacyVersionId);
    assert.equal(readLegacy.digest, legacyArtifact.digest);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
