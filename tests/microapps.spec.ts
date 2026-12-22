import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { MicroAppArtifactStore } from '@briand/server/microapp-artifacts';
import { WorkerSandboxManager } from '@briand/server/worker-sandbox';
import { protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { appBindingPaths } from '@briand/shared/personal-apps';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';

const STOCKS_PROTOCOL_URI = 'https://enbox.id/modules/watchlist';
const STOCKS_TEST_BUNDLE: ProtocolBundle = {
  id: STOCKS_PROTOCOL_URI,
  label: 'Stock Watchlist & Holdings',
  description: 'Track stock tickers, holdings, cost basis, and investment notes.',
  source: 'catalog',
  definition: {
    module: STOCKS_PROTOCOL_URI,
    published: false,
    types: {
      holding: {
        schema: 'https://enbox.id/schemas/watchlist/holding',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      note: {
        schema: 'https://enbox.id/schemas/watchlist/note',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      holding: {
        $size: { max: 32768 },
        $tags: { $allowUndefinedTags: true },
        note: { $size: { max: 32768 } },
      },
    },
  },
  schemas: {
    'https://enbox.id/schemas/watchlist/holding': {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        symbol: { type: 'string', minLength: 1, maxLength: 16 },
        name: { type: 'string', maxLength: 160 },
        status: { type: 'string', enum: ['holding', 'watching', 'sold'] },
        shares: { type: 'number' },
        averageCost: { type: 'number' },
        notes: { type: 'string', maxLength: 2000 },
      },
      required: ['symbol', 'status'],
      additionalProperties: false,
    },
    'https://enbox.id/schemas/watchlist/note': {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        headline: { type: 'string', minLength: 1, maxLength: 240 },
        body: { type: 'string', minLength: 1, maxLength: 4000 },
      },
      required: ['headline', 'body'],
      additionalProperties: false,
    },
  },
};

let dir: string;
let store: MicroAppArtifactStore;
let server: Server;
let base: string;
const artifacts = new Map<string, AppArtifact>();
const requests: string[] = [];
function pkg(source: string): AppBuildPackage {
  const bundle = STOCKS_TEST_BUNDLE;
  return {
    manifest: {
      schemaVersion: 1,
      appId: 'app-browser-test',
      name: 'Personal watchlist',
      description: 'Watchlist dashboard',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_PROTOCOL_URI,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
          paths: ['holding'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: {
      tsx: source,
      css: 'body{font-family:system-ui;background:#f7f8f5;color:#263f30;margin:0}main{padding:32px}input,button{padding:10px;margin:8px}li{padding:12px;border-bottom:1px solid #ddd}',
    },
  };
}
test.beforeAll(async () => {
  test.setTimeout(180_000);
  dir = await mkdtemp(join(tmpdir(), 'briand-microapp-browser-'));
  store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
  });
  const nested = pkg(`import React,{useState} from 'react';
    import {useFeature,useStore} from '@enbox/react';
    import {AppStore,EMPTY_COLLECTION_STATE} from './runtime';
    const moduleUri='${STOCKS_PROTOCOL_URI}';
    export default function App() {
      const app=useFeature(AppStore);
      const holdingsCol=app.collection(moduleUri,'holding');
      const notesFamily=app.collection(moduleUri,'holding/note');
      const {records:holdings}=useStore(holdingsCol);
      const [parent,setParent]=useState<string>();
      const [feedback,setFeedback]=useState('');
      const notesCol=parent ? notesFamily.within(parent) : null;
      const {records:notes}=useStore(notesCol, { fallback: EMPTY_COLLECTION_STATE });
      const holding=holdings.find(row=>row.record.contextId===parent);
      const note=notes[0];
      const run=async (action:()=>Promise<unknown>)=>{
        try { await action(); setFeedback('Saved'); } catch(error) { setFeedback(error instanceof Error ? error.message : 'Save failed'); }
      };
      return <main>{holdings.map(row=><button key={row.record.id} onClick={()=>setParent(row.record.contextId)}>{String(row.value.symbol)}</button>)}
        <ul>{notes.map(row=><li key={row.record.id}>{holding?.value.symbol} note</li>)}</ul>
        <button onClick={()=>void run(async()=>{
          const added=await holdingsCol.create.run({symbol:'TEST',status:'watching'});
          await notesFamily.within(added.contextId).create.run({headline:'Research',body:'Review filings'});
          setParent(added.contextId);
        })}>Start research</button>
        {holding && <button onClick={()=>void run(async()=>{await holdingsCol.patch.run({id:holding.record.id,patch:{status:'sold'}});})}>Edit position</button>}
        {note && notesCol && <section><p>{String(note.value.body)}</p><button onClick={()=>void run(async()=>{
          await notesCol.patch.run({id:note.record.id,patch:{body:'Filings reviewed'}});
        })}>Mark reviewed</button>
        <button onClick={()=>void run(async()=>{await notesCol.delete.run(note.record.id);})}>Delete note</button>
        <button onClick={()=>void run(async()=>{await notesFamily.within(note.record.contextId).create.run(note.value);})}>Attach note to note</button></section>}
        <p role="status">{feedback}</p></main>;
    }`);
  const nestedBundle = structuredClone(nested.modules[0]);
  Object.assign(nestedBundle.definition.structure.holding, { $immutable: true });
  nestedBundle.paths = protocolPaths(nestedBundle);
  nested.modules = [nestedBundle];
  nested.manifest.bindings[0].fingerprint = createHash('sha256')
    .update(moduleFingerprintSource(nestedBundle))
    .digest('hex');
  nested.manifest.bindings[0].paths.push('holding/note');
  nested.manifest.bindings[0].permissions.push('write', 'delete');
  artifacts.set('nested', await store.build(nested));
  const pair = pkg("import React from 'react'; export default function App(){return <main>My lists</main>;}");
  const selected = ['devices', 'warranties'].map(id => findModule(id)!.bundle);
  pair.manifest.bindings = selected.map((bundle, index) => ({
    module: bundle.definition.module,
    fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
    paths: appBindingPaths(bundle),
    permissions: index === 0 ? ['read', 'write', 'delete'] : ['read'],
  }));
  pair.modules = [...selected, findModule('belongings')!.bundle].map(bundle => ({
    ...bundle,
    paths: protocolPaths(bundle),
  }));
  artifacts.set('pair', await store.build(pair));
  const notebook = findModule('notebook')!.bundle;
  const realtime = findModule('notebook-realtime')!.bundle;
  const notebookApp = pkg(`import React, {useState} from 'react';
    import {useFeature,useStore} from '@enbox/react';
    import {AppStore} from './runtime';
    const notebook=${JSON.stringify(notebook.definition.module)}, realtime=${JSON.stringify(realtime.definition.module)};
    export default function App() {
      const app=useFeature(AppStore);
      const books=useStore(app.collection(notebook,'notebook'));
      const [count,setCount]=useState(1);
      const parents=books.records.slice(0,count).map(r=>r.record.contextId);
      const pages=useStore(app.children(notebook,'notebook/page',[...parents,...parents]));
      const page=pages.records[0];
      const sessions=useStore(app.children(realtime,'page/live',pages.records.map(r=>r.record.contextId)));
      const [message,setMessage]=useState('');
      const add=async()=>{
        try {
          const row=await app.collection(realtime,'page/live').within(page!.record.contextId).create.run({transport:'local', endpoint:'demo',topic:'Reading circle',topicKey:'sample',peerKey:'sample'});
          if (row.contextId !== page!.record.contextId+'/'+row.id) throw new Error('Incorrect parent in receipt');
          setMessage('Session added');
        } catch(error) { setMessage(error instanceof Error ? error.message : 'Save failed'); }
      };
      return <main><p>{sessions.records.length} sessions</p><ul>{sessions.records.map(row=><li key={row.record.id}>{String(row.value.topic)}</li>)}</ul>
        <button onClick={()=>setCount(2)}>First two notebooks</button>
        <button onClick={()=>setCount(0)}>No notebooks</button>
        <button onClick={()=>setMessage('View checked')}>Check view</button>
        <button disabled={!page} onClick={add}>Start session</button><p role="status">{message}</p></main>;
    }`);
  notebookApp.modules = [realtime, notebook].map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
  notebookApp.manifest.bindings = notebookApp.modules.map(bundle => ({
    module: bundle.definition.module,
    fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
    paths: appBindingPaths(bundle),
    permissions: bundle.id === realtime.id ? ['read', 'write'] : ['read'],
  }));
  artifacts.set('notebook', await store.build(notebookApp));
  artifacts.set(
    'watchlist',
    await store.build(
      pkg(
        `import React,{useState} from 'react';import{useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const app=useFeature(AppStore);const{records,error}=useStore(app.collection('${STOCKS_PROTOCOL_URI}','holding'));const[filter,setFilter]=useState('');return <main><h1>My watchlist</h1><label>Filter<input aria-label="Filter" value={filter} onChange={e=>setFilter(e.target.value)}/></label>{error?<p>{error.message}</p>:null}<ul>{records.filter(r=>String(r.value.symbol).includes(filter)).map(r=><li key={r.record.id}>{String(r.value.symbol)}</li>)}</ul></main>}`,
      ),
    ),
  );
  const tasksBundle = findModule('tasks')!.bundle;
  const tasksModuleUri = tasksBundle.definition.module;
  const formPkg: AppBuildPackage = {
    manifest: {
      schemaVersion: 1,
      appId: 'app-forms-test',
      name: 'Planner Forms App',
      description: 'Planner with native form pickers and live updates',
      runtimeVersion: 1,
      bindings: [
        {
          module: tasksModuleUri,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(tasksBundle)).digest('hex'),
          paths: ['task'],
          permissions: ['read', 'write'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...tasksBundle, paths: protocolPaths(tasksBundle) }],
    source: {
      tsx: `import React, { useState } from 'react';
        import { useFeature, useStore } from '@enbox/react';
        import { AppStore } from './runtime';
        const moduleUri = '${tasksModuleUri}';
        export default function App() {
          const app = useFeature(AppStore);
          const col = app.collection(moduleUri, 'task');
          const { records } = useStore(col);
          const { records: siblingRecords } = useStore(col);
          const [title, setTitle] = useState('');
          const [state, setState] = useState('in-progress');
          const [dueAt, setDueAt] = useState('');
          const [description, setDescription] = useState('');
          const [msg, setMsg] = useState('');
          const submit = async (e: React.FormEvent) => {
            e.preventDefault();
            try {
              await col.create.run({ title, state, dueAt, description });
              setTitle(''); setDescription('');
              setMsg('Task saved');
            } catch (err) {
              setMsg(err instanceof Error ? err.message : 'Save failed');
            }
          };
          return <main>
            <form onSubmit={submit}>
              <label>Title<input aria-label="Title" value={title} onChange={e => setTitle(e.target.value)} /></label>
              <label>Status<select aria-label="Status" value={state} onChange={e => setState(e.target.value)}>
                <option value="todo">To do</option>
                <option value="in-progress">In progress</option>
                <option value="done">Done</option>
              </select></label>
              <label>Due<input aria-label="Due" type="datetime-local" value={dueAt} onChange={e => setDueAt(e.target.value)} /></label>
              <label>Description<input aria-label="Description" value={description} onChange={e => setDescription(e.target.value)} /></label>
              <button>Add task</button>
            </form>
            <p role="status">{msg}</p>
            <p>Total tasks: {siblingRecords.length}</p>
            <ul>{records.map(r => <li key={r.record.id}>{String(r.value.title)} · {String(r.value.state)} · {String(r.value.dueAt ?? '')}</li>)}</ul>
          </main>;
        }`,
      css: 'main{max-width:720px;margin:0 auto;padding:20px}form{display:grid;gap:10px}',
    },
  };
  artifacts.set('form', await store.build(formPkg));
  const stocksBundle = STOCKS_TEST_BUNDLE;
  const stocksBinding = {
    module: STOCKS_PROTOCOL_URI,
    fingerprint: createHash('sha256').update(moduleFingerprintSource(stocksBundle)).digest('hex'),
    paths: ['holding'],
    permissions: ['read'] as Array<'read' | 'write' | 'delete'>,
  };
  const stocksModule = { ...stocksBundle, paths: protocolPaths(stocksBundle) };
  artifacts.set(
    'splash',
    await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-splash-test',
        name: 'Studio Archive',
        description: 'Curated creative archive.',
        runtimeVersion: 1,
        bindings: [stocksBinding],
        dataSources: [],
      },
      modules: [stocksModule],
      requireWalletUi: true,
      source: {
        tsx: `import React from 'react';
        import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
        import { AppStore, appMeta } from './runtime';
        export default function App() {
          const conn = useEnboxConnection();
          const app = useFeature(AppStore);
          const { records } = useStore(app.collection('${STOCKS_PROTOCOL_URI}', 'holding'));
          if (!conn.isConnected) {
            return <main className="splash-hero"><h1>Custom Studio Splash</h1><p>{appMeta.description}</p>{conn.connectionError ? <p role="alert">{conn.connectionError.message}</p> : null}<button type="button" onClick={() => void conn.connect()} disabled={conn.isConnecting}>{conn.isConnecting ? 'Connecting…' : 'Enter Studio'}</button></main>;
          }
          return <main><h1>Studio Workspace</h1><ul>{records.map(r => <li key={r.record.id}>{String(r.value.symbol)}</li>)}</ul></main>;
        }`,
        css: 'main{min-height:100dvh;padding:32px;background:#101420;color:#eef2ff}button{padding:10px 18px}',
      },
    }),
  );
  artifacts.set(
    'autoconnect',
    await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-autoconnect-test',
        name: 'Autoconnect Probe',
        description: 'Probes trusted user activation for wallet calls.',
        runtimeVersion: 1,
        bindings: [stocksBinding],
        dataSources: [],
      },
      modules: [stocksModule],
      requireWalletUi: true,
      source: {
        tsx: `import React, { useEffect } from 'react';
        import { useEnboxConnection } from '@enbox/react';
        export default function App() {
          const conn = useEnboxConnection();
          useEffect(() => { void conn.connect().catch(() => {}); }, []);
          return <main><h1>Autoconnect Guard</h1>{conn.connectionError ? <p role="alert">{conn.connectionError.message}</p> : null}<button type="button" onClick={() => void conn.connect()}>Manual Connect</button></main>;
        }`,
        css: 'main{min-height:100dvh;padding:32px}',
      },
    }),
  );
  artifacts.set(
    'drawer',
    await store.build(
      pkg(
        `import React,{useState}from'react';export default function App(){const[open,setOpen]=useState<'none'|'drawer'|'modal'>('none');const[cardClicks,setCardClicks]=useState(0);const[actionClicks,setActionClicks]=useState(0);const[title,setTitle]=useState('');return <main><button type="button" onClick={()=>setOpen('drawer')}>New Event</button><button type="button" onClick={()=>setOpen('modal')}>Open Modal</button><div role="button" tabIndex={0} onClick={()=>setCardClicks(c=>c+1)}><span>Event card ({cardClicks})</span><button type="button" onClick={e=>{e.stopPropagation();setActionClicks(c=>c+1);}}>Star ({actionClicks})</button></div>{open==='drawer'&&<div data-testid="drawer-backdrop" style={{position:'fixed',inset:0,padding:'64px'}} onClick={()=>setOpen('none')}><div role="dialog" aria-label="Event drawer" style={{padding:'24px'}} onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape')setOpen('none');}}><h2>Create Event</h2><input aria-label="Event title" autoFocus value={title} onChange={e=>setTitle(e.target.value)}/></div></div>}{open==='modal'&&<div data-testid="modal-backdrop" style={{position:'fixed',inset:0,padding:'64px'}} onClick={e=>{if(e.target===e.currentTarget)setOpen('none');}}><div role="dialog" aria-label="Confirm modal" style={{padding:'24px'}}><input aria-label="Modal input" autoFocus/></div></div>}</main>}`,
      ),
    ),
  );
  // Even when a script evades static checks with dynamic strings, AppStore and fetchDataSource refuse undeclared Enbox modules/sources at runtime.
  artifacts.set(
    'isolated',
    await store.build(
      pkg(
        `import React,{useEffect,useState}from'react';import{useFeature}from'@enbox/react';import{AppStore,fetchDataSource}from'./runtime';export default function App(){const app=useFeature(AppStore);const[result,setResult]=useState('checking');useEffect(()=>{void(async()=>{const checks:string[]=[];const mod:string=['https://enbox.id','private','other'].join('/');const path:string=['sec','ret'].join('');const src:string=['un','declared'].join('');try{app.collection(mod,path);checks.push('scope exposed')}catch{checks.push('scope blocked')}try{await fetchDataSource(src);checks.push('source exposed')}catch{checks.push('source blocked')}setResult(checks.join(' | '));})();},[app]);return <main><h1>Isolation check</h1><p>{result}</p></main>}`,
      ),
    ),
  );
  artifacts.set(
    'leafletMap',
    await store.build(
      pkg(`import React,{useEffect,useRef,useState}from'react';
    import L from 'leaflet';
    import 'leaflet/dist/leaflet.css';
    import { MapPin } from 'lucide-react';
    import { useFeature, useStore } from '@enbox/react';
    import { AppStore } from './runtime';
    export default function App() {
      const app = useFeature(AppStore);
      const { records } = useStore(app.collection('${STOCKS_PROTOCOL_URI}', 'holding'));
      const mapEl = useRef<HTMLDivElement>(null);
      const mapRef = useRef<L.Map | undefined>(undefined);
      const [status, setStatus] = useState('Geocoding…');
      const [error, setError] = useState('');
      useEffect(() => {
        if (!mapEl.current) return;
        const map = L.map(mapEl.current).setView([28.4177, -81.5812], 12);
        L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
          attribution: '© Esri',
        }).addTo(map);
        mapRef.current = map;
        return () => { map.remove(); mapRef.current = undefined; };
      }, []);
      useEffect(() => {
        let cancelled = false;
        void (async () => {
          try {
            const cacheKey = 'leaflet-map-test:geocode:Magic Kingdom Orlando';
            const res = await fetch('https://photon.komoot.io/api/?q=Magic%20Kingdom%20Orlando&limit=1');
            const json = await res.json();
            const coords = json?.features?.[0]?.geometry?.coordinates;
            if (!Array.isArray(coords) || coords.length < 2) throw new Error('No match');
            const [lng, lat] = coords;
            localStorage.setItem(cacheKey, JSON.stringify({ lat, lng }));
            if (cancelled || !mapRef.current) return;
            const icon = L.divIcon({ className: 'stop-pin', html: '<span>1</span>', iconSize: [24, 24] });
            L.marker([lat, lng], { icon }).addTo(mapRef.current).bindPopup('Magic Kingdom');
            mapRef.current.setView([lat, lng], 13);
            setStatus(\`Pinned \${records.length} stop at \${lat.toFixed(2)},\${lng.toFixed(2)}\`);
          } catch (err) {
            if (!cancelled) setError(err instanceof Error ? err.message : 'Map error');
          }
        })();
        return () => { cancelled = true; };
      }, [records.length]);
      return <main style={{ padding: 16 }}><h1>Trip Map <MapPin size={16} /></h1><p role="status">{status}</p>{error ? <p role="alert">{error}</p> : null}<div ref={mapEl} data-testid="trip-map" style={{ width: '100%', height: 360 }} /></main>;
    }`),
    ),
  );
  const eventsBundle = findModule('events')!.bundle;
  const eventsUri = eventsBundle.definition.module;
  const eventsArtifact = await store.build({
    manifest: {
      schemaVersion: 1,
      appId: 'app-events75-test',
      name: 'Calendar Stress Test',
      description: 'Validates batched child queries and pagination',
      runtimeVersion: 1,
      bindings: [
        {
          module: eventsUri,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(eventsBundle)).digest('hex'),
          paths: ['event', 'state', 'event/response', 'event/exception'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
    modules: [{ ...eventsBundle, paths: protocolPaths(eventsBundle) }],
    source: {
      tsx: `import React, { useState } from 'react';
        import { useFeature, useStore } from '@enbox/react';
        import { AppStore } from './runtime';
        const moduleUri = ${JSON.stringify(eventsUri)};
        export default function App() {
          const app = useFeature(AppStore);
          const eventsCol = app.collection(moduleUri, 'event', { loadAll: true });
          const statesCol = app.collection(moduleUri, 'state');
          const events = useStore(eventsCol);
          const states = useStore(statesCol);
          const first75 = events.records.slice(0, 75).map(r => r.record.contextId);
          const responsesCol = app.children(moduleUri, 'event/response', first75);
          const exceptionsCol = app.children(moduleUri, 'event/exception', first75);
          const responses = useStore(responsesCol);
          const exceptions = useStore(exceptionsCol);
          const [stress, setStress] = useState('');
          const loading = events.status === 'loading' || states.status === 'loading' || responses.status === 'loading' || exceptions.status === 'loading';
          const error = events.error || states.error || responses.error || exceptions.error;
          const refreshAll = async () => {
            await Promise.all([eventsCol.refresh(), statesCol.refresh(), responsesCol.refresh(), exceptionsCol.refresh()]);
            setStress('refreshed');
          };
          if (!loading && error) return <main role="alert"><h2>Failed</h2><p>{error.message}</p></main>;
          return <main>
            <p>{events.records.length} events · {responses.records.length} responses · {exceptions.records.length} exceptions</p>
            <button type="button" onClick={() => void refreshAll()}>Refresh all</button>
            <p role="status">{stress}</p>
          </main>;
        }`,
      css: 'main{padding:16px}',
    },
  });
  const largeFixtures = {
    [`${eventsUri}#event`]: Array.from({ length: 76 }, (_, i) => ({
      id: `ev-${i}`,
      contextId: `ev-${i}`,
      data: {
        title: `Event ${i}`,
        startsAt: '2026-11-24T10:00:00Z',
        endsAt: '2026-11-24T11:00:00Z',
        timeZone: 'UTC',
        state: 'confirmed',
      },
      dataCid: `cid-ev-${i}`,
      createdAt: '2026-11-24T00:00:00Z',
      updatedAt: '2026-11-24T00:00:00Z',
    })),
    [`${eventsUri}#state`]: [],
    [`${eventsUri}#event/response`]: [
      {
        id: 'r1',
        contextId: 'ev-0/r1',
        parentContextId: 'ev-0',
        data: { response: 'accepted', respondedAt: '2026-11-24T08:00:00Z' },
        dataCid: 'c1',
        createdAt: '2026-11-24T08:00:00Z',
        updatedAt: '2026-11-24T08:00:00Z',
      },
      {
        id: 'r2',
        contextId: 'ev-70/r2',
        parentContextId: 'ev-70',
        data: { response: 'tentative', respondedAt: '2026-11-24T08:00:00Z' },
        dataCid: 'c2',
        createdAt: '2026-11-24T08:00:00Z',
        updatedAt: '2026-11-24T08:00:00Z',
      },
      {
        id: 'r3',
        contextId: 'ev-75/r3',
        parentContextId: 'ev-75',
        data: { response: 'declined', respondedAt: '2026-11-24T08:00:00Z' },
        dataCid: 'c3',
        createdAt: '2026-11-24T08:00:00Z',
        updatedAt: '2026-11-24T08:00:00Z',
      },
    ],
    [`${eventsUri}#event/exception`]: [
      {
        id: 'x1',
        contextId: 'ev-55/x1',
        parentContextId: 'ev-55',
        data: { cancelled: true },
        dataCid: 'cx1',
        createdAt: '2026-11-24T08:00:00Z',
        updatedAt: '2026-11-24T08:00:00Z',
      },
      {
        id: 'x2',
        contextId: 'ev-75/x2',
        parentContextId: 'ev-75',
        data: { cancelled: true },
        dataCid: 'cx2',
        createdAt: '2026-11-24T08:00:00Z',
        updatedAt: '2026-11-24T08:00:00Z',
      },
    ],
  };
  artifacts.set('events75', {
    ...eventsArtifact,
    files: eventsArtifact.files.map(file =>
      file.path === 'fixtures.json'
        ? { ...file, data: Buffer.from(JSON.stringify(largeFixtures)).toString('base64') }
        : file,
    ),
  });
  const filesBundle = findModule('files')!.bundle;
  const filesUri = filesBundle.definition.module;
  const modernPkg: AppBuildPackage = {
    manifest: {
      schemaVersion: 1,
      appId: 'app-modern-features',
      name: 'Pagination Charts & Files',
      description: 'Validates ModuleStore pagination, Recharts, and safe files/v1 rendering',
      runtimeVersion: 1,
      bindings: [
        stocksBinding,
        {
          module: filesUri,
          fingerprint: createHash('sha256').update(moduleFingerprintSource(filesBundle)).digest('hex'),
          paths: ['file', 'file/content'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
    modules: [stocksModule, { ...filesBundle, paths: protocolPaths(filesBundle) }],
    source: {
      tsx: `import React from 'react';
        import { useFeature, useStore } from '@enbox/react';
        import { BarChart, Bar } from 'recharts';
        import { AppStore, useFileMedia } from './runtime';
        export default function App() {
          const app = useFeature(AppStore);
          const col = app.collection('${STOCKS_PROTOCOL_URI}', 'holding', { pagination: { limit: 2 } });
          const { records, hasMore } = useStore(col);
          const pngMedia = useFileMedia({ recordId: 'file-png-1' });
          const svgMedia = useFileMedia({ recordId: 'file-svg-1' });
          const chartData = records.map((r, i) => ({ name: String(r.value.symbol ?? i), v: i + 1 }));
          return <main>
            <p>Visible: {records.length} · hasMore: {String(hasMore)}</p>
            {hasMore && <button type="button" onClick={() => void col.loadMore()}>Load more</button>}
            <BarChart width={240} height={120} data={chartData}><Bar dataKey="v" fill="#2563eb" /></BarChart>
            {pngMedia.url && pngMedia.isInlineImage ? <img data-testid="safe-png" src={pngMedia.url} alt={pngMedia.filename} /> : null}
            {svgMedia.url && !svgMedia.isInlineImage ? <a data-testid="safe-svg-download" href={svgMedia.url} download={svgMedia.filename}>Download {svgMedia.filename}</a> : null}
          </main>;
        }`,
      css: 'main{padding:16px}',
    },
  };
  const modernBuilt = await store.build(modernPkg);
  const modernFixturesRaw = JSON.parse(
    Buffer.from(modernBuilt.files.find(f => f.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
  );
  modernFixturesRaw[`${filesUri}#file`] = [
    {
      id: 'file-png-1',
      contextId: 'file-png-1',
      data: { name: 'photo.png', mediaType: 'image/png', size: 68 },
      dataCid: 'cid-png',
      createdAt: '2026-06-10T10:00:00Z',
      updatedAt: '2026-06-10T10:00:00Z',
    },
    {
      id: 'file-svg-1',
      contextId: 'file-svg-1',
      data: { name: 'vector.svg', mediaType: 'image/svg+xml', size: 120 },
      dataCid: 'cid-svg',
      createdAt: '2026-06-10T10:00:00Z',
      updatedAt: '2026-06-10T10:00:00Z',
    },
  ];
  artifacts.set('modern', {
    ...modernBuilt,
    files: modernBuilt.files.map(file =>
      file.path === 'fixtures.json'
        ? { ...file, data: Buffer.from(JSON.stringify(modernFixturesRaw)).toString('base64') }
        : file,
    ),
  });
  server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/watchlist/private-record-probe') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ record: 'private-service-worker-test' }));
      return;
    }
    const [, key, ...parts] = url.pathname.split('/');
    const artifact = artifacts.get(key);
    const path = parts.join('/') || 'index.html';
    const file = artifact?.files.find(file => file.path === path);
    if (!file || !artifact) {
      res.writeHead(404);
      res.end();
      return;
    }
    const headerFile = Buffer.from(artifact.files.find(file => file.path === '_headers')!.data, 'base64').toString(
      'utf8',
    );
    for (const line of headerFile.split('\n').slice(1)) {
      const colon = line.indexOf(':');
      if (colon > 0) res.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    res.setHeader(
      'Content-Type',
      path.endsWith('.js')
        ? 'application/javascript'
        : path.endsWith('.css')
          ? 'text/css'
          : path.endsWith('.json')
            ? 'application/json'
            : 'text/html',
    );
    res.end(Buffer.from(file.data, 'base64'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

test.beforeEach(async ({ context }) => {
  // Isolate local microapp wallet-popup tests from external DID DHT gateway publication requests.
  await context.route('https://enbox-did-dht.fly.dev/**', route =>
    route.fulfill({ status: 200, contentType: 'application/octet-stream', body: '' }),
  );
});

test('the built React app renders and responds to input under the production CSP', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/watchlist/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByRole('heading', { name: 'My watchlist' })).toBeVisible();
  await expect(app.locator('li')).toHaveCount(3);
  await app.getByRole('textbox', { name: 'Filter' }).fill('DEMO2');
  await expect(app.locator('li')).toHaveCount(1);
  await expect(app.locator('li')).toHaveText('DEMO2');
  await expect(page.getByText('Sample data preview')).toBeVisible();
  expect(errors).toEqual([]);
  await page.screenshot({ path: '/tmp/briand-microapp-preview.png', fullPage: true });
});

test('a public app waits for its own wallet before displaying live records', async ({ page }) => {
  await page.goto(`${base}/watchlist/`);
  await expect(page.locator('#runtime-welcome')).toBeVisible();
  await expect(page.locator('#runtime-dock')).toBeHidden();
  await expect(page.locator('#runtime-status')).toContainText('Connect your wallet');
  await expect(page.getByRole('button', { name: 'Connect wallet', exact: true })).toBeVisible();
  await expect(page.locator('#app')).toBeHidden();
  await expect(page.locator('#runtime-refresh')).toBeHidden();
});

test('the browser wallet popup receives the app origin without the collection URL', async ({ page, context }) => {
  const walletOrigin = 'https://wallet.enbox.id';
  await context.addInitScript(wallet => {
    localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: 'browser', walletUrl: wallet }));
  }, walletOrigin);
  const walletUrl = walletOrigin + '/dweb-connect';
  // Exercise the SDK's real user-click/window.open. Capture Chromium's outgoing
  // navigation and stop it before loading an external wallet in this local suite.
  const navigation = context.waitForEvent(
    'request',
    request => request.url() === walletUrl && request.isNavigationRequest(),
  );
  await context.route(walletUrl, route => route.abort());
  await page.goto(`${base}/watchlist/?collection=private-collection`);
  await expect(page.locator('#runtime-status')).toContainText('Connect your wallet');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await page.getByRole('button', { name: 'Open wallet window', exact: true }).click();
  expect(await (await navigation).headerValue('referer')).toBe(new URL(base).origin + '/');
});

test('one wallet popup requests edits only on the editable module and installs the shared dependency once', async ({
  page,
  context,
}) => {
  const walletOrigin = 'https://wallet.enbox.id';
  await context.addInitScript(
    wallet =>
      localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: 'browser', walletUrl: wallet })),
    walletOrigin,
  );
  // Receive the artifact's actual signed request with the wallet SDK, without
  // connecting to an external wallet or approving a grant in this test.
  const { outputFiles } = await build({
    stdin: {
      contents: `
    import {WalletPostMessageTransport} from '@enbox/browser';
    const transport = await WalletPostMessageTransport.create();
    const {permissionRequests} = await transport.awaitRequest();
    document.body.textContent = JSON.stringify(permissionRequests.map(request => ({
      module: request.moduleDefinition.module,
      recordMethods: request.permissionScopes.filter(scope => scope.interface === 'Records').map(scope => scope.method),
      scopes: request.permissionScopes.length
    })));
  `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false,
  });
  await context.route(walletOrigin + '/dweb-connect', route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<body><script type="module" src="/test-receive.js"></script></body>',
    }),
  );
  await context.route(walletOrigin + '/test-receive.js', route =>
    route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text }),
  );
  await page.goto(base + '/pair/');
  await expect(page.locator('#runtime-status')).toContainText('Connect your wallet');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  const opened = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Open wallet window', exact: true }).click();
  const wallet = await opened;
  await expect(wallet.locator('body')).toContainText('recordMethods');
  const permissions = JSON.parse(await wallet.locator('body').innerText());
  expect(permissions.map((p: { module: string }) => p.module)).toEqual(
    ['belongings', 'devices', 'warranties'].map(id => findModule(id)!.bundle.definition.module),
  );
  expect(permissions[0].scopes).toBe(0);
  expect(permissions.slice(1).map((p: { recordMethods: string[] }) => p.recordMethods.sort())).toEqual([
    ['Delete', 'Read', 'Write'],
    ['Read'],
  ]);
});

test('nested sample rows follow the selected parent in the standalone app', async ({ page }) => {
  await page.goto(`${base}/nested/?demo=1`);
  const app = page.locator('#app');
  await app.getByRole('button', { name: 'DEMO2' }).click();
  await expect(app.locator('li')).toHaveText(['DEMO2 note']);
  await app.getByRole('button', { name: 'DEMO1' }).click();
  await expect(app.locator('li')).toHaveText(['DEMO1 note']);
});

test('a preview can create a parent and child, edit and delete the child, and reject invalid changes', async ({
  page,
}) => {
  await page.goto(`${base}/nested/?demo=1`);
  const app = page.locator('#app');
  await app.getByRole('button', { name: 'Start research' }).click();
  await expect(app.locator('li')).toHaveText('TEST note');
  await expect(app.getByText('Review filings', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'Mark reviewed' }).click();
  await expect(app.getByText('Filings reviewed', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'Attach note to note' }).click();
  await expect(app.getByRole('status')).toContainText('The parent record is unavailable.');
  await app.getByRole('button', { name: 'Edit position' }).click();
  await expect(app.getByRole('status')).toContainText('This record cannot be edited.');
  await app.getByRole('button', { name: 'DEMO1' }).click();
  await app.getByRole('button', { name: 'TEST', exact: true }).click();
  await expect(app.getByText('Filings reviewed', { exact: true })).toBeVisible();
  await expect(app.locator('li')).toHaveCount(1);
  await app.getByRole('button', { name: 'Delete note' }).click();
  await expect(app.locator('li')).toHaveCount(0);
});

test('an app can attach a new child to a nested record from a selected read-only parent module', async ({ page }) => {
  await page.goto(`${base}/notebook/?demo=1`);
  const app = page.locator('#app');
  // Notebook Realtime's "page" alias points to the real Notebook "notebook/page".
  await expect(app.getByText('1 sessions', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'Start session' }).click();
  await expect(app.getByRole('status')).toHaveText('Session added');
  await expect(app.getByText('2 sessions', { exact: true })).toBeVisible();
  await expect(app.getByText('Reading circle', { exact: true })).toBeVisible();
});

test('child collections load across two distinct parent contexts, including an external module', async ({ page }) => {
  await page.goto(base + '/notebook/?demo=1');
  const app = page.locator('#app');
  await expect(app.getByText('1 sessions', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'First two notebooks' }).click();
  await expect(app.locator('li')).toHaveCount(2);
  await app.getByRole('button', { name: 'Start session' }).click();
  await expect(app.getByRole('status')).toHaveText('Session added');
  await expect(app.locator('li')).toHaveCount(3);
  await app.getByRole('button', { name: 'No notebooks' }).click();
  await expect(app.getByText('0 sessions', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'First two notebooks' }).click();
  await expect(app.locator('li')).toHaveCount(3);
});

test('clearing the parent selection clears child rows and stays empty until parents are selected again', async ({
  page,
}) => {
  await page.goto(base + '/notebook/?demo=1');
  const app = page.locator('#app');
  await expect(app.getByText('1 sessions', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'First two notebooks' }).click();
  await expect(app.locator('li')).toHaveCount(2);
  await app.getByRole('button', { name: 'No notebooks' }).click();
  await expect(app.getByText('0 sessions', { exact: true })).toBeVisible();
  await app.getByRole('button', { name: 'Check view' }).click();
  await expect(app.getByRole('status')).toHaveText('View checked');
  await expect(app.locator('li')).toHaveCount(0);
  await app.getByRole('button', { name: 'First two notebooks' }).click();
  await expect(app.locator('li')).toHaveCount(2);
});

test('generated code cannot access undeclared Enbox modules/sources while HTTPS assets load under the production CSP', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('wallet-secret', 'never-pass-to-generated-code'));
  await page.goto(`${base}/isolated/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByText('scope blocked | source blocked')).toBeVisible();
  expect(requests.some(path => path.includes('never-pass-to-generated-code'))).toBe(false);
});

test('the app host permits HTTPS images and wallet icons while blocking insecure http images over CSP', async ({
  page,
}) => {
  await page.route('https://wallet.enbox.id/favicon.svg', route =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>',
    }),
  );
  await page.route('https://a.basemaps.cartocdn.com/**', route =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    }),
  );
  await page.goto(`${base}/watchlist/?demo=1`);
  const loaded = await page.evaluate(async () => {
    const load = (src: string) =>
      new Promise<boolean>(resolve => {
        const img = new Image();
        img.onload = () => resolve(true);
        img.onerror = () => resolve(false);
        img.src = src;
        document.body.append(img);
      });
    return {
      wallet: await load('https://wallet.enbox.id/favicon.svg'),
      tiles: await load('https://a.basemaps.cartocdn.com/rastertiles/voyager/10/280/425.png'),
      insecure: await load('http://insecure.example/pixel.png'),
    };
  });
  expect(loaded).toEqual({ wallet: true, tiles: true, insecure: false });
});

test('published micro-dapp renders an interactive Leaflet map with direct Photon fetch, CARTO tiles, and localStorage caching', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  const tilePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.route('https://photon.komoot.io/**', route =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-81.5812, 28.4177] },
            properties: { name: 'Magic Kingdom' },
          },
        ],
      }),
    }),
  );
  await page.route('https://server.arcgisonline.com/**', route =>
    route.fulfill({
      contentType: 'image/png',
      body: tilePng,
    }),
  );

  await page.goto(`${base}/leafletMap/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByRole('status')).toHaveText('Pinned 3 stop at 28.42,-81.58');
  const mapEl = app.getByTestId('trip-map');
  await expect(mapEl).toBeVisible();
  const box = await mapEl.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(300);
  await expect(app.locator('.leaflet-container')).toHaveCount(1);
  await expect(app.locator('.leaflet-marker-icon.stop-pin')).toHaveCount(1);
  await expect
    .poll(async () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLImageElement>('img.leaflet-tile')].some(
          img => img.complete && img.naturalWidth > 0,
        ),
      ),
    )
    .toBe(true);
  const cached = await page.evaluate(() => localStorage.getItem('leaflet-map-test:geocode:Magic Kingdom Orlando'));
  expect(cached).toBe(JSON.stringify({ lat: 28.4177, lng: -81.5812 }));
  expect(errors).toEqual([]);
});

test('the Enbox worker controls the first wallet page, handles DRLs and caches only the static app', async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    sessionStorage.setItem('document-starts', String(Number(sessionStorage.getItem('document-starts')) + 1));
    const beforeControl: string[] = [];
    Object.defineProperty(window, '__earlyDbOpens', { value: beforeControl });
    const nativeOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args: Parameters<IDBFactory['open']>) {
      if (!navigator.serviceWorker.controller) beforeControl.push(args[0]);
      return nativeOpen.apply(this, args);
    };
  });

  const origin = base + '/watchlist/';
  await page.goto(origin);
  await expect(page.getByRole('button', { name: 'Connect wallet', exact: true })).toBeEnabled();
  const firstVisit = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration(location.href);
    const drl = await fetch('https://dweb/did:unsupported:probe');
    return {
      active: registration?.active?.scriptURL,
      controller: navigator.serviceWorker.controller?.scriptURL,
      starts: sessionStorage.getItem('document-starts'),
      earlyDbOpens: (window as any).__earlyDbOpens,
      drlResult: (await drl.json()).didResolutionMetadata.error,
    };
  });
  expect(firstVisit.active).toBe(origin + 'sw.js');
  expect(firstVisit.controller).toBe(firstVisit.active);
  expect(firstVisit.starts).toBe('1');
  expect(firstVisit.earlyDbOpens).toEqual([]);
  expect(firstVisit.drlResult).toBe('methodNotSupported');

  const entries = await page.evaluate(async () => {
    const response = await fetch('./private-record-probe', { headers: { Authorization: 'Bearer synthetic' } });
    if ((await response.json()).record !== 'private-service-worker-test')
      throw new Error('The authenticated request did not reach the server.');
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
    }
    return urls.sort();
  });
  expect(entries).toEqual(
    [
      '',
      'host.js',
      'app.js',
      'validator.js',
      'manifest.json',
      'modules.json',
      'fixtures.json',
      'styles.css',
      'icon-192.png',
      'icon.svg',
    ]
      .map(file => origin + file)
      .sort(),
  );
  await context.setOffline(true);
  await page.goto(origin + '?demo=1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app').getByText('DEMO1', { exact: true })).toBeVisible();
});

test('micro-app forms support native pickers, form button submit, blank optional fields and live hook sync', async ({
  page,
}) => {
  await page.goto(`${base}/form/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByRole('combobox', { name: 'Status' })).toHaveValue('in-progress');
  await app.getByRole('textbox', { name: 'Title' }).fill('File quarterly taxes');
  await app.getByLabel('Due').fill('2026-11-21T09:30');
  await app.getByRole('combobox', { name: 'Status' }).selectOption('done');
  await app.getByRole('button', { name: 'Add task' }).click();
  await expect(app.getByRole('status')).toHaveText('Task saved');
  await expect(app.locator('li').filter({ hasText: 'File quarterly taxes' })).toContainText('done');
  await expect(app.locator('li').filter({ hasText: 'File quarterly taxes' })).toContainText('2026-11-21T09:30:00');
  await expect(app.getByText(/Total tasks: 4/)).toBeVisible();
});

test('native dapp shell fills 100% of the viewport without a top header bar and syncs theme toggles via corner dock', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${base}/form/?demo=1`);
  await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#runtime-header')).toHaveCount(0);
  await expect(page.locator('#runtime-welcome')).toBeHidden();
  await expect(page.locator('#runtime-dock')).toBeVisible();
  const layout = await page.evaluate(() => {
    const frame = document.getElementById('app')!.getBoundingClientRect();
    const dock = document.getElementById('runtime-dock')!.getBoundingClientRect();
    return {
      frameTop: frame.top,
      frameLeft: frame.left,
      frameWidth: frame.width,
      frameHeight: frame.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      dockRight: dock.right,
      dockBottom: dock.bottom,
      bodyOverflow: document.documentElement.scrollHeight > window.innerHeight,
    };
  });
  expect(layout.frameTop).toBe(0);
  expect(layout.frameLeft).toBe(0);
  expect(layout.frameWidth).toBe(layout.viewportWidth);
  expect(layout.frameHeight).toBe(layout.viewportHeight);
  expect(layout.dockRight).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.dockBottom).toBeLessThanOrEqual(layout.viewportHeight);
  expect(layout.bodyOverflow).toBe(false);

  const beforeTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.locator('#runtime-dock-toggle').click();
  await expect(page.locator('#runtime-dock-menu')).toBeVisible();
  await page.locator('#runtime-theme').click();
  const expectedTheme = beforeTheme === 'dark' ? 'light' : 'dark';
  await expect(page.locator('html')).toHaveAttribute('data-theme', expectedTheme);
});

test('an app using useWallet owns its full-viewport splash screen, requires a trusted click, and connects cleanly', async ({
  page,
  context,
}) => {
  const walletOrigin = 'https://wallet.enbox.id';
  await context.addInitScript(wallet => {
    localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: 'browser', walletUrl: wallet }));
  }, walletOrigin);
  const walletUrl = walletOrigin + '/dweb-connect';
  const navigation = context.waitForEvent(
    'request',
    request => request.url() === walletUrl && request.isNavigationRequest(),
  );
  await context.route(walletUrl, route => route.abort());

  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(`${base}/splash/`);
  const app = page.locator('#app');
  await expect(app.getByRole('heading', { name: 'Custom Studio Splash' })).toBeVisible();
  await expect(app.getByText('Curated creative archive.')).toBeVisible();
  await expect(page.locator('#runtime-welcome')).toBeHidden();
  await expect(page.locator('#runtime-dock')).toBeHidden();
  await expect(app.locator('li')).toHaveCount(0);

  const frameBox = await page.locator('#app').boundingBox();
  expect(frameBox?.x).toBe(0);
  expect(frameBox?.y).toBe(0);
  expect(frameBox?.width).toBe(1200);
  expect(frameBox?.height).toBe(800);

  await app.getByRole('button', { name: 'Enter Studio', exact: true }).click();
  await page.getByRole('button', { name: 'Open wallet window', exact: true }).click();
  expect(await (await navigation).headerValue('referer')).toBe(new URL(base).origin + '/');
});

test('programmatic wallet.connect without a user click is blocked, while ?demo=1 skips custom splash', async ({
  page,
}) => {
  await page.goto(`${base}/autoconnect/`);
  const autoconnectApp = page.locator('#app');
  await expect(autoconnectApp.getByRole('heading', { name: 'Autoconnect Guard' })).toBeVisible();
  await expect(autoconnectApp.getByRole('alert')).toContainText('Wallet connection requires a user click.');
  await expect(page.getByRole('button', { name: 'Open wallet window', exact: true })).toHaveCount(0);

  await page.goto(`${base}/splash/?demo=1`);
  const demoApp = page.locator('#app');
  await expect(demoApp.getByRole('heading', { name: 'Studio Workspace' })).toBeVisible();
  await expect(demoApp.locator('li')).toHaveText(['DEMO1', 'DEMO2', 'DEMO3']);
  await expect(page.locator('#runtime-dock')).toBeVisible();
  await expect(page.locator('#runtime-welcome')).toBeHidden();
});

test('modals and nested interactive controls support stopPropagation, target === currentTarget, autoFocus, Escape, and real DOM events', async ({
  page,
}) => {
  await page.goto(`${base}/drawer/?demo=1`);
  const app = page.locator('#app');

  // Opening the drawer focuses the autoFocus input without closing on inner clicks (stopPropagation).
  await app.getByRole('button', { name: 'New Event' }).click();
  const drawerDialog = app.getByRole('dialog', { name: 'Event drawer' });
  await expect(drawerDialog).toBeVisible();
  const titleInput = app.getByLabel('Event title');
  await expect(titleInput).toBeFocused();
  await titleInput.click();
  await titleInput.fill('Opening keynote');
  await expect(drawerDialog).toBeVisible();
  await expect(titleInput).toHaveValue('Opening keynote');

  // Escape closes the drawer.
  await titleInput.press('Escape');
  await expect(drawerDialog).toBeHidden();

  // Backdrop click with target === currentTarget stays open inside dialog and closes when clicking the backdrop itself.
  await app.getByRole('button', { name: 'Open Modal' }).click();
  const modalDialog = app.getByRole('dialog', { name: 'Confirm modal' });
  await expect(modalDialog).toBeVisible();
  const modalInput = app.getByLabel('Modal input');
  await expect(modalInput).toBeFocused();
  await modalInput.click();
  await expect(modalDialog).toBeVisible();
  await app.getByTestId('modal-backdrop').click({ position: { x: 10, y: 10 } });
  await expect(modalDialog).toBeHidden();

  // Nested action button inside a clickable card stops propagation to the parent card.
  await app.getByRole('button', { name: 'Star (0)', exact: true }).click();
  await expect(app.getByText('Star (1)')).toBeVisible();
  await expect(app.getByText('Event card (0)')).toBeVisible();
});

test('batched app.children handles 75+ events and rapid refreshes cleanly', async ({ page }) => {
  await page.goto(`${base}/events75/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByText('76 events · 2 responses · 1 exceptions')).toBeVisible();
  for (let i = 0; i < 6; i++) {
    await app.getByRole('button', { name: 'Refresh all' }).click();
    await expect(app.getByText('76 events · 2 responses · 1 exceptions')).toBeVisible();
  }
  await expect(app.getByRole('status')).toHaveText('refreshed');
});

test('ModuleStore pagination (loadMore), Recharts SVG rendering, and safe files/v1 raster-only inline media work under production CSP', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(`${base}/modern/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByText('Visible: 2 · hasMore: true')).toBeVisible();
  await app.getByRole('button', { name: 'Load more' }).click();
  await expect(app.getByText('Visible: 3 · hasMore: false')).toBeVisible();
  await expect(app.locator('.recharts-surface')).toBeVisible();
  await expect(app.getByTestId('safe-png')).toBeVisible();
  const downloadLink = app.getByTestId('safe-svg-download');
  await expect(downloadLink).toBeVisible();
  await expect(downloadLink).toHaveAttribute('download', 'vector.svg');
  expect(errors).toEqual([]);
});

test('sample data mode (?demo=1) opens without wallet prompt, supports in-memory writes, and resets after reload', async ({
  page,
}) => {
  await page.goto(`${base}/form/?demo=1`);
  const app = page.locator('#app');
  await expect(page.locator('#runtime-welcome')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Open wallet window' })).toHaveCount(0);
  await expect(app.getByRole('button', { name: 'Add task' })).toBeVisible();

  const initialCount = await app.locator('li').count();
  await app.getByLabel('Title').fill('Keynote rehearsal');
  await app.getByLabel('Description').fill('Walk through QR demo on stage');
  await app.getByRole('button', { name: 'Add task' }).click();

  await expect(app.getByRole('status')).toHaveText('Task saved');
  await expect(app.locator('li')).toHaveCount(initialCount + 1);
  await expect(app.getByText('Keynote rehearsal')).toBeVisible();
  const demoWrites = await page.evaluate(() => document.documentElement.dataset.briandDemoWrites);
  expect(demoWrites).toBe('1');
  const demoWriteLog = await page.evaluate(() =>
    JSON.parse(document.documentElement.dataset.briandDemoWriteLog || '[]'),
  );
  expect(demoWriteLog).toHaveLength(1);
  expect(demoWriteLog[0]).toMatchObject({ operation: 'create', path: 'task' });
  expect(demoWriteLog[0].data.title).toBe('Keynote rehearsal');

  // Reloading ?demo=1 resets in-memory demo writes back to the clean sample dataset.
  await page.reload();
  await expect(app.getByRole('button', { name: 'Add task' })).toBeVisible();
  await expect(app.locator('li')).toHaveCount(initialCount);
  await expect(app.getByText('Keynote rehearsal')).toHaveCount(0);
});
