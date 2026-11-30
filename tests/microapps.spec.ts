import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { MicroAppArtifactStore } from '@briand/enclave/microapp-artifacts';
import { WorkerSandboxManager } from '@briand/enclave/worker-sandbox';
import { findStarterModulePack, starterPackToBundle, STOCKS_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { protocolPaths } from '@briand/shared/record-schema';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { appBindingPaths } from '@briand/shared/personal-apps';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';

let dir: string;
let store: MicroAppArtifactStore;
let server: Server;
let base: string;
const artifacts = new Map<string, AppArtifact>();
const requests: string[] = [];
function pkg(source: string): AppBuildPackage {
  const bundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  return { manifest: { schemaVersion: 1, appId: 'app-browser-test', name: 'Personal watchlist', description: 'Watchlist dashboard', runtimeVersion: 1, bindings: [{ module: STOCKS_PROTOCOL_URI, fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'), paths: ['holding'], permissions: ['read'] }], dataSources: [] }, modules: [{ ...bundle, paths: protocolPaths(bundle) }], source: { tsx: source, css: 'body{font-family:system-ui;background:#f7f8f5;color:#263f30;margin:0}main{padding:32px}input,button{padding:10px;margin:8px}li{padding:12px;border-bottom:1px solid #ddd}' } };
}
test.beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'briand-microapp-browser-'));
  store = new MicroAppArtifactStore({ rootDir: join(dir, 'artifacts'), sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }) });
  const nested = pkg(`import React,{useState,useRef} from 'react';
    import {useRecords,createRecord,updateRecord,type AppRecord} from './bridge';
    const moduleUri='${STOCKS_PROTOCOL_URI}';
    export default function App() {
      const {records:holdings,refresh:refreshHoldings}=useRecords(moduleUri,'holding');
      const [parent,setParent]=useState<string>();
      const [feedback,setFeedback]=useState('');
      const [prior,setPrior]=useState<AppRecord>();
      const {records:notes,refresh:refreshNotes}=useRecords(moduleUri,'holding/note',parent);
      const originalRefresh=useRef(refreshNotes);
      const holding=holdings.find(row=>row.contextId===parent);
      const note=notes[0];
      const run=async (action:()=>Promise<void>)=>{
        try { await action(); setFeedback('Saved'); } catch(error) { setFeedback(error instanceof Error ? error.message : 'Save failed'); }
      };
      return <main>{holdings.map(row=><button key={row.id} onClick={()=>setParent(row.contextId)}>{String(row.data.symbol)}</button>)}
        <ul>{notes.map(row=><li key={row.id}>{holding?.data.symbol} note</li>)}</ul>
        <button onClick={()=>void run(originalRefresh.current)}>Finish earlier refresh</button>
        <button onClick={()=>void run(async()=>{
          const added=await createRecord(moduleUri,'holding',{symbol:'TEST',status:'watching'});
          await createRecord(moduleUri,'holding/note',{headline:'Research',body:'Review filings'},added.contextId);
          await refreshHoldings(); setParent(added.contextId);
        })}>Start research</button>
        {holding && <button onClick={()=>void run(async()=>{await updateRecord(moduleUri,'holding',holding,{...holding.data,status:'sold'});})}>Edit position</button>}
        {note && <section><p>{note.data.body}</p><button onClick={()=>void run(async()=>{
          setPrior(note); await updateRecord(moduleUri,'holding/note',note,{...note.data,body:'Filings reviewed'}); await refreshNotes();
        })}>Mark reviewed</button>
        <button onClick={()=>void run(async()=>{await createRecord(moduleUri,'holding/note',note.data,note.contextId);})}>Attach note to note</button></section>}
        {prior && <button onClick={()=>void run(async()=>{await updateRecord(moduleUri,'holding/note',prior,prior.data);})}>Apply previous edit</button>}
        <p role="status">{feedback}</p></main>;
    }`);
  const nestedBundle = structuredClone(nested.modules[0]);
  Object.assign(nestedBundle.definition.structure.holding, { $immutable: true });
  nestedBundle.paths = protocolPaths(nestedBundle);
  nested.modules = [nestedBundle];
  nested.manifest.bindings[0].fingerprint = createHash('sha256').update(moduleFingerprintSource(nestedBundle)).digest('hex');
  nested.manifest.bindings[0].paths.push('holding/note');
  nested.manifest.bindings[0].permissions.push('write');
  artifacts.set('nested', await store.build(nested));
  const pair = pkg("import React from 'react'; export default function App(){return <main>My lists</main>;}");
  const selected = ['tasks','groceries'].map(id => findModule(id)!.bundle);
  pair.manifest.bindings = selected.map((bundle, index) => ({
    module: bundle.definition.module, fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
    paths: appBindingPaths(bundle), permissions: index === 0 ? ['read','write'] : ['read'],
  }));
  pair.modules = [...selected,findModule('collaboration')!.bundle].map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
  artifacts.set('pair', await store.build(pair));
  const notebook = findModule('notebook')!.bundle;
  const realtime = findModule('notebook-realtime')!.bundle;
  const notebookApp = pkg(`import React, {useState} from 'react'; import {createRecord,useRecords,useChildRecords} from './bridge';
    const notebook=${JSON.stringify(notebook.definition.module)}, realtime=${JSON.stringify(realtime.definition.module)};
    export default function App() {
      const books=useRecords(notebook,'notebook');
      const [count,setCount]=useState(1);
      const parents=books.records.slice(0,count);
      const pages=useChildRecords(notebook,'notebook/page',[...parents,...parents,{}]);
      const page=pages.records[0];
      const sessions=useChildRecords(realtime,'page/live',pages.records);
      const [message,setMessage]=useState('');
      const add=async()=>{
        try {
          const row=await createRecord(realtime,'page/live',{transport:'local', endpoint:'demo',topic:'Reading circle',topicKey:'sample',peerKey:'sample'},page?.contextId);
          if (row.contextId !== page?.contextId+'/'+row.recordId) throw new Error('Incorrect parent in receipt');
          await sessions.refresh(); setMessage('Session added');
        } catch(error) { setMessage(error instanceof Error ? error.message : 'Save failed'); }
      };
      return <main><p>{sessions.records.length} sessions</p><ul>{sessions.records.map(row=><li key={row.id}>{row.data.topic}</li>)}</ul>
        <button onClick={()=>setCount(2)}>First two notebooks</button>
        <button onClick={()=>setCount(0)}>No notebooks</button>
        <button onClick={()=>setMessage('View checked')}>Check view</button>
        <button disabled={!page} onClick={add}>Start session</button><p role="status">{message}</p></main>;
    }`);
  notebookApp.modules = [realtime, notebook].map(bundle => ({ ...bundle, paths: protocolPaths(bundle) }));
  notebookApp.manifest.bindings = notebookApp.modules.map(bundle => ({
    module: bundle.definition.module, fingerprint: createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex'),
    paths: appBindingPaths(bundle), permissions: bundle.id === realtime.id ? ['read', 'write'] : ['read'],
  }));
  artifacts.set('notebook', await store.build(notebookApp));
  artifacts.set('watchlist', await store.build(pkg(`import React,{useState} from 'react';import{useRecords}from './bridge';export default function App(){const{records,error}=useRecords('${STOCKS_PROTOCOL_URI}','holding');const[filter,setFilter]=useState('');return <main><h1>My watchlist</h1><label>Filter<input aria-label="Filter" value={filter} onChange={e=>setFilter(e.target.value)}/></label>{error?<p>{error}</p>:null}<ul>{records.filter(r=>String(r.data.symbol).includes(filter)).map(r=><li key={r.id}>{String(r.data.symbol)}</li>)}</ul></main>}`)));
  const tasksBundle = findModule('tasks')!.bundle;
  const tasksModuleUri = tasksBundle.definition.module;
  const formPkg: AppBuildPackage = {
    manifest: {
      schemaVersion: 1,
      appId: 'app-forms-test',
      name: 'Planner Forms App',
      description: 'Planner with native form pickers and live updates',
      runtimeVersion: 1,
      bindings: [{ module: tasksModuleUri, fingerprint: createHash('sha256').update(moduleFingerprintSource(tasksBundle)).digest('hex'), paths: ['task'], permissions: ['read', 'write'] }],
      dataSources: [],
    },
    modules: [{ ...tasksBundle, paths: protocolPaths(tasksBundle) }],
    source: {
      tsx: `import React, { useState } from 'react';
        import { createRecord, useRecords } from './bridge';
        const moduleUri = '${tasksModuleUri}';
        export default function App() {
          const { records, refresh } = useRecords(moduleUri, 'task');
          const { records: siblingRecords } = useRecords(moduleUri, 'task');
          const [title, setTitle] = useState('');
          const [state, setState] = useState('in-progress');
          const [dueAt, setDueAt] = useState('');
          const [description, setDescription] = useState('');
          const [msg, setMsg] = useState('');
          const submit = async (e: React.FormEvent) => {
            e.preventDefault();
            try {
              await createRecord(moduleUri, 'task', { title, state, dueAt, description });
              setTitle(''); setDescription('');
              await refresh();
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
            <ul>{records.map(r => <li key={r.id}>{String(r.data.title)} · {String(r.data.state)} · {String(r.data.dueAt ?? '')}</li>)}</ul>
          </main>;
        }`,
      css: 'main{max-width:720px;margin:0 auto;padding:20px}form{display:grid;gap:10px}',
    },
  };
  artifacts.set('form', await store.build(formPkg));
  const stocksBundle = starterPackToBundle(findStarterModulePack(STOCKS_PROTOCOL_URI)!);
  const stocksBinding = { module: STOCKS_PROTOCOL_URI, fingerprint: createHash('sha256').update(moduleFingerprintSource(stocksBundle)).digest('hex'), paths: ['holding'], permissions: ['read'] as Array<'read' | 'write'> };
  const stocksModule = { ...stocksBundle, paths: protocolPaths(stocksBundle) };
  artifacts.set('splash', await store.build({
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
        import { useRecords, useWallet } from './bridge';
        export default function App() {
          const wallet = useWallet();
          const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
          if (!wallet.connected && !wallet.demo) {
            return <main className="splash-hero"><h1>Custom Studio Splash</h1><p>{wallet.appDescription}</p>{wallet.error ? <p role="alert">{wallet.error}</p> : null}<button type="button" onClick={() => wallet.connect()} disabled={wallet.connecting}>{wallet.connecting ? 'Connecting…' : 'Enter Studio'}</button></main>;
          }
          return <main><h1>Studio Workspace</h1><ul>{records.map(r => <li key={r.id}>{String(r.data.symbol)}</li>)}</ul></main>;
        }`,
      css: 'main{min-height:100dvh;padding:32px;background:#101420;color:#eef2ff}button{padding:10px 18px}',
    },
  }));
  artifacts.set('autoconnect', await store.build({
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
        import { useWallet } from './bridge';
        export default function App() {
          const wallet = useWallet();
          useEffect(() => { wallet.connect(); }, []);
          return <main><h1>Autoconnect Guard</h1>{wallet.error ? <p role="alert">{wallet.error}</p> : null}<button type="button" onClick={() => wallet.connect()}>Manual Connect</button></main>;
        }`,
      css: 'main{min-height:100dvh;padding:32px}',
    },
  }));
  artifacts.set('drawer', await store.build(pkg(`import React,{useState}from'react';export default function App(){const[open,setOpen]=useState<'none'|'drawer'|'modal'>('none');const[cardClicks,setCardClicks]=useState(0);const[actionClicks,setActionClicks]=useState(0);const[title,setTitle]=useState('');return <main><button type="button" onClick={()=>setOpen('drawer')}>New Event</button><button type="button" onClick={()=>setOpen('modal')}>Open Modal</button><div role="button" tabIndex={0} onClick={()=>setCardClicks(c=>c+1)}><span>Event card ({cardClicks})</span><button type="button" onClick={e=>{e.stopPropagation();setActionClicks(c=>c+1);}}>Star ({actionClicks})</button></div>{open==='drawer'&&<div data-testid="drawer-backdrop" style={{position:'fixed',inset:0,padding:'64px'}} onClick={()=>setOpen('none')}><div role="dialog" aria-label="Event drawer" style={{padding:'24px'}} onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape')setOpen('none');}}><h2>Create Event</h2><input aria-label="Event title" autoFocus value={title} onChange={e=>setTitle(e.target.value)}/></div></div>}{open==='modal'&&<div data-testid="modal-backdrop" style={{position:'fixed',inset:0,padding:'64px'}} onClick={e=>{if(e.target===e.currentTarget)setOpen('none');}}><div role="dialog" aria-label="Confirm modal" style={{padding:'24px'}}><input aria-label="Modal input" autoFocus/></div></div>}</main>}`)));
  // Even when a script probes runtime boundaries, host RPCs refuse undeclared Enbox modules/sources.
  artifacts.set('isolated', await store.build(pkg(`import React,{useEffect,useState}from'react';import{request}from'./bridge';export default function App(){const[result,setResult]=useState('checking');useEffect(()=>{void(async()=>{const checks:string[]=[];try{await request('records.list',{module:'https://enbox.id/private/other',path:'secret'});checks.push('scope exposed')}catch{checks.push('scope blocked')}try{await request('source.read',{id:'undeclared'});checks.push('source exposed')}catch{checks.push('source blocked')}setResult(checks.join(' | '));})();},[]);return <main><h1>Isolation check</h1><p>{result}</p></main>}`)));
  artifacts.set('leafletMap', await store.build(pkg(`import React,{useEffect,useRef,useState}from'react';
    import L from 'leaflet';
    import 'leaflet/dist/leaflet.css';
    import { MapPin } from 'lucide-react';
    import { useRecords } from './bridge';
    export default function App() {
      const { records } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
      const mapEl = useRef<HTMLDivElement>(null);
      const mapRef = useRef<L.Map | undefined>(undefined);
      const [status, setStatus] = useState('Geocoding…');
      const [error, setError] = useState('');
      useEffect(() => {
        if (!mapEl.current) return;
        const map = L.map(mapEl.current).setView([28.4177, -81.5812], 12);
        L.tileLayer('https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png', {
          attribution: '© OpenStreetMap contributors © CARTO',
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
    }`)));
  const eventsBundle = findModule('events')!.bundle;
  const eventsUri = eventsBundle.definition.module;
  const eventsArtifact = await store.build({
    manifest: {
      schemaVersion: 1,
      appId: 'app-events75-test',
      name: 'Calendar Stress Test',
      description: 'Validates batched child queries and local list rate limits',
      runtimeVersion: 1,
      bindings: [{ module: eventsUri, fingerprint: createHash('sha256').update(moduleFingerprintSource(eventsBundle)).digest('hex'), paths: ['event', 'state', 'event/response', 'event/exception'], permissions: ['read'] }],
      dataSources: [],
    },
    modules: [{ ...eventsBundle, paths: protocolPaths(eventsBundle) }],
    source: {
      tsx: `import React, { useState } from 'react';
        import { useRecords, useChildRecords, request } from './bridge';
        const moduleUri = ${JSON.stringify(eventsUri)};
        export default function App() {
          const events = useRecords(moduleUri, 'event');
          const states = useRecords(moduleUri, 'state');
          const first75 = events.records.slice(0, 75);
          const responses = useChildRecords(moduleUri, 'event/response', first75);
          const exceptions = useChildRecords(moduleUri, 'event/exception', first75);
          const [stress, setStress] = useState('');
          const loading = events.loading || states.loading || responses.loading || exceptions.loading;
          const error = events.error || states.error || responses.error || exceptions.error;
          const refreshAll = async () => {
            await Promise.all([events.refresh(), states.refresh(), responses.refresh(), exceptions.refresh()]);
          };
          const burst130 = async () => {
            try {
              await Promise.all(Array.from({ length: 130 }, () => request('records.list', { module: moduleUri, path: 'event' })));
              setStress('130 list RPCs ok');
            } catch (err) {
              setStress(err instanceof Error ? err.message : 'failed');
            }
          };
          if (!loading && error) return <main role="alert"><h2>Failed</h2><p>{error}</p></main>;
          return <main>
            <p>{events.records.length} events · {responses.records.length} responses · {exceptions.records.length} exceptions</p>
            <button type="button" onClick={() => void refreshAll()}>Refresh all</button>
            <button type="button" onClick={() => void burst130()}>Burst 130 lists</button>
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
      data: { title: `Event ${i}`, startsAt: '2026-11-24T10:00:00Z', endsAt: '2026-11-24T11:00:00Z', timeZone: 'UTC', state: 'confirmed' },
      dataCid: `cid-ev-${i}`,
      createdAt: '2026-11-24T00:00:00Z',
      updatedAt: '2026-11-24T00:00:00Z',
    })),
    [`${eventsUri}#state`]: [],
    [`${eventsUri}#event/response`]: [
      { id: 'r1', contextId: 'ev-0/r1', parentContextId: 'ev-0', data: { response: 'accepted', respondedAt: '2026-11-24T08:00:00Z' }, dataCid: 'c1', createdAt: '2026-11-24T08:00:00Z', updatedAt: '2026-11-24T08:00:00Z' },
      { id: 'r2', contextId: 'ev-70/r2', parentContextId: 'ev-70', data: { response: 'tentative', respondedAt: '2026-11-24T08:00:00Z' }, dataCid: 'c2', createdAt: '2026-11-24T08:00:00Z', updatedAt: '2026-11-24T08:00:00Z' },
      { id: 'r3', contextId: 'ev-75/r3', parentContextId: 'ev-75', data: { response: 'declined', respondedAt: '2026-11-24T08:00:00Z' }, dataCid: 'c3', createdAt: '2026-11-24T08:00:00Z', updatedAt: '2026-11-24T08:00:00Z' },
    ],
    [`${eventsUri}#event/exception`]: [
      { id: 'x1', contextId: 'ev-55/x1', parentContextId: 'ev-55', data: { cancelled: true }, dataCid: 'cx1', createdAt: '2026-11-24T08:00:00Z', updatedAt: '2026-11-24T08:00:00Z' },
      { id: 'x2', contextId: 'ev-75/x2', parentContextId: 'ev-75', data: { cancelled: true }, dataCid: 'cx2', createdAt: '2026-11-24T08:00:00Z', updatedAt: '2026-11-24T08:00:00Z' },
    ],
  };
  artifacts.set('events75', {
    ...eventsArtifact,
    files: eventsArtifact.files.map(file => file.path === 'fixtures.json'
      ? { ...file, data: Buffer.from(JSON.stringify(largeFixtures)).toString('base64') }
      : file),
  });
  artifacts.set('silentProbe', await store.build(pkg(`import React from 'react';
    import { useRecords } from './bridge';
    export default function App() {
      const { records, error, refresh } = useRecords('${STOCKS_PROTOCOL_URI}', 'holding');
      return <main>
        <p>{records.length} rows</p>
        <ul>{records.map(row => <li key={row.id}>{String(row.data.symbol)}</li>)}</ul>
        {error ? <p role="alert">{error}</p> : null}
        <button type="button" onClick={() => void refresh()}>Explicit refresh</button>
      </main>;
    }`)));
  server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/watchlist/private-record-probe') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ record: 'private-service-worker-test' }));
      return;
    }
    const [, key, ...parts] = url.pathname.split('/');
    if (key === 'silent-probe') {
      const path = parts.join('/') || 'index.html';
      const probeArtifact = artifacts.get('silentProbe')!;
      const headerFile = Buffer.from(probeArtifact.files.find(file => file.path === '_headers')!.data, 'base64').toString('utf8');
      for (const line of headerFile.split('\n').slice(1)) { const colon = line.indexOf(':'); if (colon > 0) res.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim()); }
      if (path === 'index.html') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><html><body><div id="controls"><button id="silent-fail" type="button">Silent fail</button><button id="silent-revoke" type="button">Silent revoke</button><button id="mode-ok" type="button">Mode OK</button><button id="mode-fail" type="button">Mode Fail</button></div><div id="app"></div><script type="module" src="./harness.js"></script></body></html>');
        return;
      }
      if (path === 'harness.js') {
        res.setHeader('Content-Type', 'application/javascript');
        res.end(`
          import { mountApp } from './app.js';
          let mode = 'ok';
          const root = document.getElementById('app');
          const sample = { records: [
            { id: '1', data: { symbol: 'AAPL' }, dataCid: 'c1', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
            { id: '2', data: { symbol: 'MSFT' }, dataCid: 'c2', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
          ] };
          const mounted = mountApp(root, {
            initialWallet: { connected: true, connecting: false, reapprovalRequired: false, demo: false, status: 'Live', appName: 'Probe', appDescription: '', externalHosts: [] },
            async request() {
              if (mode === 'fail-temp') throw new Error('Temporary sync glitch');
              if (mode === 'fail-revoked') throw new Error('Wallet access has ended.');
              return sample;
            },
          });
          document.getElementById('silent-fail').onclick = () => { mode = 'fail-temp'; mounted.notifyRecordsChanged(); };
          document.getElementById('silent-revoke').onclick = () => { mode = 'fail-revoked'; mounted.notifyRecordsChanged(); };
          document.getElementById('mode-ok').onclick = () => { mode = 'ok'; };
          document.getElementById('mode-fail').onclick = () => { mode = 'fail-temp'; };
        `);
        return;
      }
      const file = probeArtifact.files.find(file => file.path === path);
      if (!file) { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', path.endsWith('.js') ? 'application/javascript' : 'text/plain');
      res.end(Buffer.from(file.data, 'base64'));
      return;
    }
    const artifact = artifacts.get(key);
    const path = parts.join('/') || 'index.html';
    const file = artifact?.files.find(file => file.path === path);
    if (!file || !artifact) { res.writeHead(404); res.end(); return; }
    const headerFile = Buffer.from(artifact.files.find(file => file.path === '_headers')!.data, 'base64').toString('utf8');
    for (const line of headerFile.split('\n').slice(1)) { const colon = line.indexOf(':'); if (colon > 0) res.setHeader(line.slice(0, colon).trim(), line.slice(colon + 1).trim()); }
    res.setHeader('Content-Type', path.endsWith('.js') ? 'application/javascript' : path.endsWith('.css') ? 'text/css' : path.endsWith('.json') ? 'application/json' : 'text/html');
    res.end(Buffer.from(file.data, 'base64'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); if (dir) await rm(dir, { recursive: true, force: true }); });

test('the built React app renders and responds to input under the production CSP', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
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
  await expect(page.getByRole('button', {name:'Connect wallet', exact:true})).toBeVisible();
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
  const navigation = context.waitForEvent('request', request => request.url() === walletUrl && request.isNavigationRequest());
  await context.route(walletUrl, route => route.abort());
  await page.goto(`${base}/watchlist/?collection=private-collection`);
  await expect(page.locator('#runtime-status')).toContainText('Connect your wallet');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await page.getByRole('button', { name: 'Open wallet window', exact: true }).click();
  expect(await (await navigation).headerValue('referer')).toBe(new URL(base).origin + '/');
});

test('one wallet popup requests edits only on the editable module and installs the shared dependency once', async ({page, context}) => {
  const walletOrigin = 'https://wallet.enbox.id';
  await context.addInitScript(wallet => localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: 'browser', walletUrl: wallet })), walletOrigin);
  // Receive the artifact's actual signed request with the wallet SDK, without
  // connecting to an external wallet or approving a grant in this test.
  const { outputFiles } = await build({ stdin:{contents:`
    import {WalletPostMessageTransport} from '@enbox/browser';
    const transport = await WalletPostMessageTransport.create();
    const {permissionRequests} = await transport.awaitRequest();
    document.body.textContent = JSON.stringify(permissionRequests.map(request => ({
      module: request.moduleDefinition.module,
      recordMethods: request.permissionScopes.filter(scope => scope.interface === 'Records').map(scope => scope.method),
      scopes: request.permissionScopes.length
    })));
  `,resolveDir:process.cwd()}, bundle:true, platform:'browser', format:'esm', target:'es2022', write:false });
  await context.route(walletOrigin+'/dweb-connect', route => route.fulfill({contentType:'text/html',body:'<body><script type="module" src="/test-receive.js"></script></body>'}));
  await context.route(walletOrigin+'/test-receive.js', route => route.fulfill({contentType:'text/javascript',body:outputFiles[0].text}));
  await page.goto(base+'/pair/');
  await expect(page.locator('#runtime-status')).toContainText('Connect your wallet');
  await page.getByRole('button',{name:'Connect wallet',exact:true}).click();
  const opened = page.waitForEvent('popup');
  await page.getByRole('button',{name:'Open wallet window',exact:true}).click();
  const wallet = await opened;
  await expect(wallet.locator('body')).toContainText('recordMethods');
  const permissions = JSON.parse(await wallet.locator('body').innerText());
  expect(permissions.map((p:{module:string})=>p.module)).toEqual(['collaboration','tasks','groceries'].map(id=>findModule(id)!.bundle.definition.module));
  expect(permissions[0].scopes).toBe(0);
  expect(permissions.slice(1).map((p:{recordMethods:string[]})=>p.recordMethods.sort())).toEqual([['Read','Write'],['Read']]);
});

test('nested sample rows follow the selected parent in the standalone app', async ({ page }) => {
  await page.goto(`${base}/nested/?demo=1`);
  const app = page.locator('#app');
  await app.getByRole('button', {name:'DEMO2'}).click();
  await expect(app.locator('li')).toHaveText(['DEMO2 note']);
  await app.getByRole('button', {name:'DEMO1'}).click();
  await expect(app.locator('li')).toHaveText(['DEMO1 note']);
  // An async workflow that started before the selection can still hold this callback.
  await app.getByRole('button', {name:'Finish earlier refresh'}).click();
  await expect(app.getByRole('status')).toHaveText('Saved');
  await expect(app.locator('li')).toHaveText(['DEMO1 note']);
});

test('a preview can create a parent and child, edit the child, and reject stale or invalid changes', async ({page}) => {
  await page.goto(`${base}/nested/?demo=1`);
  const app = page.locator('#app');
  await app.getByRole('button', {name:'Start research'}).click();
  await expect(app.locator('li')).toHaveText('TEST note');
  await expect(app.getByText('Review filings', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'Mark reviewed'}).click();
  await expect(app.getByText('Filings reviewed', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'Apply previous edit'}).click();
  await expect(app.getByRole('status')).toContainText('This record changed.');
  await app.getByRole('button', {name:'Attach note to note'}).click();
  await expect(app.getByRole('status')).toContainText('The parent record is unavailable.');
  await app.getByRole('button', {name:'Edit position'}).click();
  await expect(app.getByRole('status')).toContainText('This record cannot be edited.');
  await app.getByRole('button', {name:'DEMO1'}).click();
  await app.getByRole('button', {name:'TEST', exact:true}).click();
  await expect(app.getByText('Filings reviewed', {exact:true})).toBeVisible();
  await expect(app.locator('li')).toHaveCount(1);
});

test('an app can attach a new child to a nested record from a selected read-only parent module', async ({page}) => {
  await page.goto(`${base}/notebook/?demo=1`);
  const app = page.locator('#app');
  // Notebook Realtime's "page" alias points to the real Notebook "notebook/page".
  await expect(app.getByText('1 sessions', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'Start session'}).click();
  await expect(app.getByRole('status')).toHaveText('Session added');
  await expect(app.getByText('2 sessions', {exact:true})).toBeVisible();
  await expect(app.getByText('Reading circle', {exact:true})).toBeVisible();
});

test('child collections load across two distinct parent contexts, including an external module', async ({page}) => {
  await page.goto(base+'/notebook/?demo=1');
  const app = page.locator('#app');
  await expect(app.getByText('1 sessions', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'First two notebooks'}).click();
  await expect(app.locator('li')).toHaveCount(2);
  await app.getByRole('button', {name:'Start session'}).click();
  await expect(app.getByRole('status')).toHaveText('Session added');
  await expect(app.locator('li')).toHaveCount(3);
  await app.getByRole('button', {name:'No notebooks'}).click();
  await expect(app.getByText('0 sessions', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'First two notebooks'}).click();
  await expect(app.locator('li')).toHaveCount(3);
});

test('clearing the parent selection clears child rows and stays empty until parents are selected again', async ({page}) => {
  await page.goto(base+'/notebook/?demo=1');
  const app = page.locator('#app');
  await expect(app.getByText('1 sessions', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'First two notebooks'}).click();
  await expect(app.locator('li')).toHaveCount(2);
  await app.getByRole('button', {name:'No notebooks'}).click();
  await expect(app.getByText('0 sessions', {exact:true})).toBeVisible();
  await app.getByRole('button', {name:'Check view'}).click();
  await expect(app.getByRole('status')).toHaveText('View checked');
  await expect(app.locator('li')).toHaveCount(0);
  await app.getByRole('button', {name:'First two notebooks'}).click();
  await expect(app.locator('li')).toHaveCount(2);
});

test('generated code cannot access undeclared Enbox modules/sources while HTTPS assets load under the production CSP', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('wallet-secret', 'never-pass-to-generated-code'));
  await page.goto(`${base}/isolated/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByText('scope blocked | source blocked')).toBeVisible();
  expect(requests.some(path => path.includes('never-pass-to-generated-code'))).toBe(false);
});

test('the app host permits HTTPS images and wallet icons while blocking insecure http images over CSP', async ({ page }) => {
  await page.route('https://wallet.enbox.id/favicon.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="green"/></svg>' }));
  await page.route('https://a.basemaps.cartocdn.com/**', route => route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') }));
  await page.goto(`${base}/watchlist/?demo=1`);
  const loaded = await page.evaluate(async () => {
    const load = (src: string) => new Promise<boolean>(resolve => { const img = new Image(); img.onload = () => resolve(true); img.onerror = () => resolve(false); img.src = src; document.body.append(img); });
    return {
      wallet: await load('https://wallet.enbox.id/favicon.svg'),
      tiles: await load('https://a.basemaps.cartocdn.com/rastertiles/voyager/10/280/425.png'),
      insecure: await load('http://insecure.example/pixel.png'),
    };
  });
  expect(loaded).toEqual({ wallet: true, tiles: true, insecure: false });
});

test('published micro-dapp renders an interactive Leaflet map with direct Photon fetch, CARTO tiles, and localStorage caching', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(err.message));
  const tilePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.route('https://photon.komoot.io/**', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-81.5812, 28.4177] }, properties: { name: 'Magic Kingdom' } }],
    }),
  }));
  await page.route('https://*.basemaps.cartocdn.com/**', route => route.fulfill({
    contentType: 'image/png',
    body: tilePng,
  }));

  await page.goto(`${base}/leafletMap/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByRole('status')).toHaveText('Pinned 3 stop at 28.42,-81.58');
  const mapEl = app.getByTestId('trip-map');
  await expect(mapEl).toBeVisible();
  const box = await mapEl.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(300);
  await expect(app.locator('.leaflet-container')).toHaveCount(1);
  await expect(app.locator('.leaflet-marker-icon.stop-pin')).toHaveCount(1);
  await expect.poll(async () => page.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement>('img.leaflet-tile')].some(img => img.complete && img.naturalWidth > 0),
  )).toBe(true);
  const cached = await page.evaluate(() => localStorage.getItem('leaflet-map-test:geocode:Magic Kingdom Orlando'));
  expect(cached).toBe(JSON.stringify({ lat: 28.4177, lng: -81.5812 }));
  expect(errors).toEqual([]);
});

test('the Enbox worker controls the first wallet page, handles DRLs and caches only the static app', async ({ page, context }) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    sessionStorage.setItem('document-starts', String(Number(sessionStorage.getItem('document-starts')) + 1));
    const beforeControl: string[] = [];
    Object.defineProperty(window, '__earlyDbOpens', { value: beforeControl });
    const nativeOpen = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(...args: Parameters<IDBFactory['open']>) {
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
    return { active: registration?.active?.scriptURL, controller: navigator.serviceWorker.controller?.scriptURL,
      starts: sessionStorage.getItem('document-starts'), earlyDbOpens: (window as any).__earlyDbOpens,
      drlResult: (await drl.json()).didResolutionMetadata.error };
  });
  expect(firstVisit.active).toBe(origin + 'sw.js');
  expect(firstVisit.controller).toBe(firstVisit.active);
  expect(firstVisit.starts).toBe('1');
  expect(firstVisit.earlyDbOpens).toEqual([]);
  expect(firstVisit.drlResult).toBe('methodNotSupported');

  const entries = await page.evaluate(async () => {
    const response = await fetch('./private-record-probe', { headers: { Authorization: 'Bearer synthetic' } });
    if ((await response.json()).record !== 'private-service-worker-test') throw new Error('The authenticated request did not reach the server.');
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
    }
    return urls.sort();
  });
  expect(entries).toEqual(['', 'host.js', 'app.js', 'validator.js', 'manifest.json', 'modules.json', 'fixtures.json', 'styles.css'].map(file => origin + file).sort());
  await context.setOffline(true);
  await page.goto(origin + '?demo=1', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app').getByText('DEMO1', { exact: true })).toBeVisible();
});

test('micro-app forms support native pickers, form button submit, blank optional fields and live hook sync', async ({ page }) => {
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

test('native dapp shell fills 100% of the viewport without a top header bar and syncs theme toggles via corner dock', async ({ page }) => {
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

test('an app using useWallet owns its full-viewport splash screen, requires a trusted click, and connects cleanly', async ({ page, context }) => {
  const walletOrigin = 'https://wallet.enbox.id';
  await context.addInitScript(wallet => {
    localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: 'browser', walletUrl: wallet }));
  }, walletOrigin);
  const walletUrl = walletOrigin + '/dweb-connect';
  const navigation = context.waitForEvent('request', request => request.url() === walletUrl && request.isNavigationRequest());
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

test('programmatic wallet.connect without a user click is blocked, while ?demo=1 skips custom splash', async ({ page }) => {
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

test('modals and nested interactive controls support stopPropagation, target === currentTarget, autoFocus, Escape, and real DOM events', async ({ page }) => {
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

test('batched useChildRecords and local list RPC caps handle 75+ events and rapid refreshes without rate-limit errors', async ({ page }) => {
  await page.goto(`${base}/events75/?demo=1`);
  const app = page.locator('#app');
  await expect(app.getByText('76 events · 2 responses · 1 exceptions')).toBeVisible();
  for (let i = 0; i < 6; i++) {
    await app.getByRole('button', { name: 'Refresh all' }).click();
    await expect(app.getByText('76 events · 2 responses · 1 exceptions')).toBeVisible();
  }
  await app.getByRole('button', { name: 'Burst 130 lists' }).click();
  await expect(app.getByRole('status')).toHaveText('130 list RPCs ok');
});

test('silent background refresh failure preserves loaded records while explicit refresh or revocation surfaces errors', async ({ page }) => {
  await page.goto(`${base}/silent-probe/`);
  const app = page.locator('#app');
  await expect(app.getByText('2 rows')).toBeVisible();
  await expect(app.locator('li')).toHaveText(['AAPL', 'MSFT']);

  // Silent sync glitch leaves already-displayed records intact without flashing to an error state.
  await page.getByRole('button', { name: 'Silent fail' }).click();
  await expect(app.getByText('2 rows')).toBeVisible();
  await expect(app.getByRole('alert')).toHaveCount(0);

  // Explicit refresh still reports errors cleanly.
  await page.getByRole('button', { name: 'Mode Fail' }).click();
  await app.getByRole('button', { name: 'Explicit refresh' }).click();
  await expect(app.getByRole('alert')).toHaveText('Temporary sync glitch');
  await expect(app.getByText('0 rows')).toBeVisible();

  // Recover records, then simulate wallet revocation during a silent notification -> surfaces error.
  await page.getByRole('button', { name: 'Mode OK' }).click();
  await app.getByRole('button', { name: 'Explicit refresh' }).click();
  await expect(app.getByText('2 rows')).toBeVisible();
  await page.getByRole('button', { name: 'Silent revoke' }).click();
  await expect(app.getByRole('alert')).toHaveText('Wallet access has ended.');
  await expect(app.getByText('0 rows')).toBeVisible();
});
