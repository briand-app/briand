import { BrowserConnectHandler, BrowserStorage, DwnInterface, Enbox, createApplication, defineModule, type ApplicationRuntime, type ConnectionSnapshot } from '@enbox/browser';
import type { BridgeHost } from './bridge';
import { createParent, previewRows, writePreviewRecord, type PreviewRow as Row } from './preview-records';
import { normalizeRecordForSchema } from './record-normalize';

type Binding = { module: string; fingerprint: string; paths: string[]; permissions: Array<'read' | 'write'> };
type Source = { id: string; label: string; url: string; format: 'json' | 'text'; parameters?: Record<string, {module:string;path:string;field:string;sample:string}>; sampleData?: unknown; requiresConsent?: boolean };
type Manifest = { appId: string; name: string; description: string; bindings: Binding[]; dataSources: Source[]; cache?: {module:string;path:'cache'}; services?: { dataSources: string; sourceToken: string } };
type Bundle = { id: string; label: string; definition: any; schemas: Record<string, any>; storage?: string; paths: Array<{ path: string; schemaUri?: string; immutable: boolean; encrypted: boolean; parentPath?: string; parentModule?: string }> };
interface MountedApp {
  updateWalletState: (state: unknown) => void;
  notifyRecordsChanged: (module?: string, path?: string) => void;
  unmount: () => void;
}
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const appRoot = element<HTMLDivElement>('app');
const status = element('runtime-status');
const urlParams = new URLSearchParams(location.search);
const demo = urlParams.get('demo') === '1';
const demoSplash = demo && urlParams.get('splash') === '1';
const pendingWrites = new Map<string, { payload: string; result: Promise<unknown> }>();
const accessCache = new Map<string, number>();
const accessInFlight = new Map<string, Promise<void>>();
const grantRevocationCache = new Map<string, { expiresAt: number; verifiedRemote: boolean }>();
const grantRevocationInFlight = new Map<string, Promise<{ revoked: boolean; verifiedRemote: boolean }>>();
function clearAccessCaches() {
  accessCache.clear();
  accessInFlight.clear();
  grantRevocationCache.clear();
  grantRevocationInFlight.clear();
}
let manifest: Manifest;
let bundles: Bundle[];
let fixtures: Record<string, Row[]>;
let appRuntime: ApplicationRuntime | undefined;
let snapshot: ConnectionSnapshot | undefined;
let enbox: Enbox | undefined;
let activeSession: ConnectionSnapshot['session'] | undefined;
let syncListeners: Array<() => void> = [];
let notifyTimer: ReturnType<typeof setTimeout> | undefined;
let pendingNotify: { all: boolean; module?: string; path?: string } | undefined;
let epoch = 0;
function assertEpoch(value: number) { if (value !== epoch) throw new Error('The wallet or app view changed. Refresh and try again.'); }
let appModule: { mountApp: (container: HTMLElement, host: BridgeHost) => MountedApp } | undefined;
let mountedApp: MountedApp | undefined;
let sourceLinks = new Map<string, Set<string>>();
let rpcCount = 0;
let rpcWindow = Date.now();
let listRpcCount = 0;
let listRpcWindow = Date.now();
let customWalletUi: boolean | undefined;
let connectBusy = false;
let revokedSession = false;
let lastWalletError: string | undefined;
let lastTrustedActivation = 0;

document.addEventListener('click', event => {
  if (event.isTrusted) lastTrustedActivation = Date.now();
}, true);
document.addEventListener('pointerdown', event => {
  if (event.isTrusted) lastTrustedActivation = Date.now();
}, true);
document.addEventListener('keydown', event => {
  if (event.isTrusted && (event.key === 'Enter' || event.key === ' ')) lastTrustedActivation = Date.now();
}, true);

type StatusTone = 'idle' | 'live' | 'syncing' | 'warn' | 'error';
type ThemeMode = 'light' | 'dark';
const encodeKey = (module: string, path: string) => `${module}#${path}`;
const setStatus = (message: string, tone: StatusTone = 'idle') => {
  status.textContent = message;
  element('runtime-welcome-status').dataset.tone = tone;
  element('runtime-dot').dataset.state = tone;
};
const show = (message: string) => setStatus(message, 'idle');
const placeStatus = (target: 'welcome' | 'dock') => {
  const slot = element(target === 'dock' ? 'runtime-dock-status' : 'runtime-welcome-status');
  if (status.parentElement !== slot) slot.replaceChildren(status);
};
const externalHosts = () => manifest ? [...new Set(manifest.dataSources.map(source => new URL(source.url.replace(/\{[^}]+\}/g, 'example')).hostname))] : [];
const buildWalletState = () => {
  if (demoSplash) {
    return {
      connected: false,
      connecting: false,
      reapprovalRequired: false,
      demo: false,
      status: 'Connect your wallet to use this app with your own data.',
      appName: manifest?.name ?? '',
      appDescription: manifest?.description ?? '',
      externalHosts: externalHosts(),
    };
  }
  const phaseBusy = Boolean(snapshot && (snapshot.phase === 'connecting' || snapshot.phase === 'disconnecting' || snapshot.phase === 'initializing'));
  return {
    connected: demo || Boolean(enbox),
    connecting: !demo && (connectBusy || phaseBusy),
    reapprovalRequired: !demo && (revokedSession || Boolean(snapshot?.walletReapprovalRequired)),
    demo,
    ...(!demo && enbox?.connectedDid ? { did: enbox.connectedDid } : {}),
    status: status.textContent ?? '',
    ...(lastWalletError ? { error: lastWalletError } : {}),
    appName: manifest?.name ?? '',
    appDescription: manifest?.description ?? '',
    externalHosts: externalHosts(),
  };
};
const pushWalletState = () => {
  mountedApp?.updateWalletState(buildWalletState());
};
const truncateDid = (did: string) => did.length <= 18 ? did : `${did.slice(0, 12)}…${did.slice(-4)}`;
const themeStorageKey = () => `briand-app:${manifest.appId}:theme`;
function resolveTheme(): ThemeMode {
  try {
    const saved = manifest ? localStorage.getItem(themeStorageKey()) : null;
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
let themeColorPalette: { light: string; dark: string } | undefined;
function syncThemeColorMeta(theme: ThemeMode) {
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  if (!metas.length) return;
  if (!themeColorPalette) {
    const fallback = metas[0]?.content;
    const light = metas.find(meta => meta.media.includes('light'))?.content || fallback || '#f5f6f8';
    const dark = metas.find(meta => meta.media.includes('dark'))?.content || fallback || '#111318';
    themeColorPalette = { light, dark };
  }
  const [primary, ...extras] = metas;
  primary.removeAttribute('media');
  primary.setAttribute('content', themeColorPalette[theme]);
  for (const extra of extras) extra.remove();
}
function applyTheme(theme: ThemeMode) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  syncThemeColorMeta(theme);
  const button = document.getElementById('runtime-theme');
  if (button) button.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
}
function setDockOpen(open: boolean) {
  const menu = element('runtime-dock-menu');
  const toggle = element<HTMLButtonElement>('runtime-dock-toggle');
  menu.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
const hex = async (value: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const ordered = (schema: any, value: any): any => Array.isArray(value) ? value.map(item => ordered(schema?.items, item)) : value && typeof value === 'object' && schema?.properties ? Object.fromEntries(Object.entries(schema.properties).filter(([key]) => Object.hasOwn(value, key)).map(([key, child]) => [key, ordered(child, value[key])])) : value;
function selected(module: string, path: string, write = false) {
  const binding = manifest.bindings.find(item => item.module === module && item.paths.includes(path));
  const bundle = bundles.find(item => item.definition.module === module);
  const descriptor = bundle?.paths.find(item => item.path === path);
  if (!binding || !bundle || !descriptor || (write && !binding.permissions.includes('write'))) throw new Error('This app has not requested that data permission.');
  return { binding, bundle, descriptor };
}
const typedModules = new WeakMap<Bundle, ReturnType<typeof defineModule>>();
function typed(bundle: Bundle, visited = new Set<string>()): any {
  const cached = typedModules.get(bundle);
  if (cached) return cached;
  if (visited.has(bundle.definition.module)) throw new Error('Invalid module dependencies.');
  const next = new Set(visited).add(bundle.definition.module);
  const dependencies = Object.fromEntries(Object.entries(bundle.definition.uses ?? {}).map(([alias, uri]) => {
    const dependency = bundles.find(item => item.definition.module === uri);
    if (!dependency) throw new Error('A required module is missing.');
    return [alias, typed(dependency, next)];
  }));
  const codecs = Object.fromEntries(Object.keys(bundle.definition.types).map(type => [type, { encode: (data: unknown) => ({ data: new Blob([JSON.stringify(data)], { type: 'application/json' }), dataFormat: 'application/json' }), decode: (data: any) => data.json() }]));
  const result = defineModule({ definition: bundle.definition, codecs, ...(Object.keys(dependencies).length ? { dependencies } : {}) } as any);
  typedModules.set(bundle, result);
  return result;
}
function teardownSync() {
  clearTimeout(notifyTimer);
  notifyTimer = undefined;
  pendingNotify = undefined;
  for (const stop of syncListeners) {
    try { stop(); } catch {}
  }
  syncListeners = [];
}
function notifyRecordsChanged(module?: string, path?: string) {
  if (demo || !mountedApp) return;
  if (!module || !path) {
    pendingNotify = { all: true };
  } else if (!pendingNotify) {
    pendingNotify = { all: false, module, path };
  } else if (!pendingNotify.all && (pendingNotify.module !== module || pendingNotify.path !== path)) {
    pendingNotify = { all: true };
  }
  clearTimeout(notifyTimer);
  const nextDelay = pendingNotify.all ? 400 : 0;
  notifyTimer = setTimeout(() => {
    const next = pendingNotify;
    pendingNotify = undefined;
    notifyTimer = undefined;
    if (!next || demo || !mountedApp) return;
    mountedApp.notifyRecordsChanged(
      !next.all && next.module ? next.module : undefined,
      !next.all && next.path ? next.path : undefined,
    );
  }, nextDelay);
}
function bindLiveSync(current: Enbox, currentSession: NonNullable<ConnectionSnapshot['session']>) {
  teardownSync();
  const abort = new AbortController();
  syncListeners.push(() => abort.abort());
  try {
    const stopAgent = currentSession.agent.sync.on(event => {
      if (
        event.type === 'delivery:applied' ||
        event.type === 'pull:currentness-change' ||
        event.type === 'checkpoint:pull-advance' ||
        (event.type === 'link:status-change' && event.to === 'live')
      ) {
        notifyRecordsChanged();
      }
    });
    if (typeof stopAgent === 'function') syncListeners.push(stopAgent);
  } catch { /* Sync engine listeners remain optional across runtimes. */ }
  for (const binding of manifest.bindings) {
    const bundle = bundles.find(item => item.definition.module === binding.module);
    if (!bundle) continue;
    for (const path of binding.paths) {
      try {
        Promise.resolve((current.using(typed(bundle)).records as any).subscribe(path, { signal: abort.signal }, () => {
          notifyRecordsChanged(binding.module, path);
        })).then((sub: any) => {
          const close = () => {
            if (typeof sub === 'function') sub();
            else if (typeof sub?.close === 'function') void Promise.resolve(sub.close()).catch(() => {});
          };
          if (abort.signal.aborted) close();
          else syncListeners.push(close);
        }).catch(() => { /* Record path subscription falls back to sync engine notifications. */ });
      } catch { /* Record path subscription falls back to sync engine notifications. */ }
    }
  }
}
async function checkGrantRevoked(
  current: Enbox,
  generation: number,
  delegateDid: string,
  grantRecordId: string,
  isOffline: boolean,
  write: boolean,
): Promise<{ revoked: boolean; verifiedRemote: boolean }> {
  const now = Date.now();
  const key = `${generation}:${delegateDid}:${grantRecordId}:${isOffline ? 'off' : 'on'}`;
  const cached = grantRevocationCache.get(key);
  if (cached && cached.expiresAt > now && (cached.verifiedRemote || !write)) {
    return { revoked: false, verifiedRemote: cached.verifiedRemote };
  }
  let pending = grantRevocationInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      let revoked = false;
      let verifiedRemote = !isOffline;
      if (isOffline) {
        revoked = await current.agent.permissions.isGrantRevoked({ author: delegateDid, target: current.connectedDid, grantRecordId, remote: false });
      } else {
        try {
          revoked = await current.agent.permissions.isGrantRevoked({ author: delegateDid, target: current.connectedDid, grantRecordId, remote: true });
        } catch {
          verifiedRemote = false;
          revoked = await current.agent.permissions.isGrantRevoked({ author: delegateDid, target: current.connectedDid, grantRecordId, remote: false });
        }
      }
      if (!revoked && generation === epoch) {
        grantRevocationCache.set(key, { expiresAt: Date.now() + (verifiedRemote ? 30_000 : 10_000), verifiedRemote });
      }
      return { revoked, verifiedRemote };
    })();
    grantRevocationInFlight.set(key, pending);
    void pending.finally(() => { if (grantRevocationInFlight.get(key) === pending) grantRevocationInFlight.delete(key); });
  }
  const result = await pending;
  if (!result.revoked && !result.verifiedRemote && write) {
    throw new Error('Your DWN could not be reached to confirm write access. Reconnect when online.');
  }
  return result;
}
async function verifyRecordAccess(current: Enbox, module: string, path: string, write = false): Promise<void> {
  const generation = epoch;
  const delegateDid = current.delegateDid;
  if (!delegateDid) throw new Error('Connect your wallet to continue.');
  const cacheKey = `${generation}:${delegateDid}:${module}:${path}:${write ? 'w' : 'r'}`;
  const now = Date.now();
  if ((accessCache.get(cacheKey) ?? 0) > now) return;
  let pending = accessInFlight.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const checkTime = Date.now();
      const isOffline = snapshot?.sync?.connectivity === 'offline' || (typeof navigator !== 'undefined' && navigator.onLine === false);
      const methods = [DwnInterface.RecordsRead, DwnInterface.RecordsQuery];
      if (write) methods.push(DwnInterface.RecordsWrite);
      let active: boolean;
      let verifiedRemote = !isOffline;
      try {
        const entries = await Promise.all(methods.map(messageType => current.agent.permissions.getPermissionForRequest({
          connectedDid: current.connectedDid, delegateDid, delegate: true, module, modulePath: path, messageType,
        })));
        const grants = new Map(entries.map(({ grant }) => [grant.id, grant]));
        active = [...grants.values()].every(grant => Date.parse(grant.dateGranted) <= checkTime && checkTime < Date.parse(grant.dateExpires));
        if (active) {
          const results = await Promise.all([...grants.keys()].map(grantRecordId =>
            checkGrantRevoked(current, generation, delegateDid, grantRecordId, isOffline, write)));
          active = results.every(item => !item.revoked);
          verifiedRemote = results.every(item => item.verifiedRemote);
        }
      } catch (error) {
        clearAccessCaches();
        if (error instanceof Error && error.message.includes('confirm write access')) throw error;
        if (!(error instanceof Error && error.name === 'PermissionGrantNotFoundError')) throw new Error('Your DWN could not verify access. Refresh to retry.');
        active = false;
      }
      assertEpoch(generation);
      if (!active) {
        clearAccessCaches();
        teardownSync();
        revokedSession = true;
        activeSession = undefined;
        enbox = undefined;
        setStatus('Wallet access has ended. Renew access to see your records.', 'warn');
        mount();
        element<HTMLButtonElement>('runtime-connect').textContent = 'Renew access';
        throw new Error('Wallet access has ended.');
      }
      if (!verifiedRemote) setStatus('Connected · Offline', 'idle');
      accessCache.set(cacheKey, Date.now() + (verifiedRemote ? 30_000 : 10_000));
    })();
    accessInFlight.set(cacheKey, pending);
    void pending.finally(() => { if (accessInFlight.get(cacheKey) === pending) accessInFlight.delete(cacheKey); });
  }
  await pending;
}
const PARENT_BATCH_SIZE = 50;
async function listRecords(module: string, path: string, parentContextId?: unknown, parentContextIds?: unknown): Promise<{ records: Row[] }> {
  const generation = epoch; const current = enbox;
  const { bundle, descriptor } = selected(module, path);
  if (parentContextIds !== undefined && (!Array.isArray(parentContextIds) || parentContextId !== undefined)) {
    throw new Error('Choose a parent record for this item.');
  }
  if (demo) return previewRows(fixtures, module, descriptor, parentContextId, parentContextIds as unknown[] | undefined);
  const records: Row[] = [];
  const collectPage = async (filter: Record<string, unknown>, allowedParents?: Set<string>) => {
    let cursor: any;
    do {
      const page = await current!.dwn.records.query({ filter, pagination: { limit: 100, ...(cursor ? { cursor } : {}) } });
      if (page.status.code !== 200) throw new Error('Wallet access expired or the DWN is unavailable. Reconnect and retry.');
      for (const record of page.records) {
        const rowParentContextId = record.parentId ? record.contextId?.split('/').slice(0, -1).join('/') : undefined;
        if (allowedParents && (!rowParentContextId || !allowedParents.has(rowParentContextId))) continue;
        let data = await record.data.json() as any;
        if (bundle.storage === 'broker-catalog-v1') {
          const schema = descriptor.schemaUri ? bundle.schemas[descriptor.schemaUri] : undefined;
          if (data?.schemaVersion !== 1 || data.inputDigest !== await hex(bundle.id + '\0' + JSON.stringify(ordered(schema, data.data)))) throw new Error('A saved record failed integrity validation.');
          data = data.data;
        }
        assertEpoch(generation);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('A saved record has an unsupported format.');
        records.push({ id: record.id, data, dataCid: record.dataCid!, contextId: record.contextId, parentContextId: rowParentContextId, createdAt: record.dateCreated, updatedAt: record.timestamp });
      }
      cursor = page.cursor;
      if (records.length > 5000) throw new Error('This collection is too large for the app. Narrow its scope.');
    } while (cursor);
  };
  if (parentContextIds !== undefined) {
    if (!descriptor.parentPath) throw new Error('This record does not have a parent.');
    if (parentContextIds.length === 0) return { records: [] };
    const validatedParents = [...new Set(parentContextIds.map(item => createParent(descriptor, item)!))];
    if (validatedParents.length > 5000) throw new Error('This collection is too large for the app. Narrow its scope.');
    if (!current) throw new Error('Connect your wallet to load your data.');
    await verifyRecordAccess(current, module, path);
    assertEpoch(generation);
    if (validatedParents.length === 1) {
      await collectPage({ module, modulePath: path, contextId: validatedParents[0] });
    } else {
      const allowedParents = new Set(validatedParents);
      const directParentIds = [...new Set(validatedParents.map(ctx => ctx.split('/').at(-1)!))];
      for (let i = 0; i < directParentIds.length; i += PARENT_BATCH_SIZE) {
        const chunk = directParentIds.slice(i, i + PARENT_BATCH_SIZE);
        await collectPage({ module, modulePath: path, parentId: chunk.length === 1 ? chunk[0] : chunk }, allowedParents);
      }
    }
    assertEpoch(generation);
    return { records };
  }
  if (descriptor.parentPath && parentContextId === undefined) return { records: [] };
  const validParent = createParent(descriptor, parentContextId);
  if (!current) throw new Error('Connect your wallet to load your data.');
  await verifyRecordAccess(current, module, path);
  assertEpoch(generation);
  await collectPage({ module, modulePath: path, ...(validParent ? { contextId: validParent } : {}) });
  assertEpoch(generation);
  return { records };
}
async function validate(module: string, path: string, data: unknown): Promise<void> {
  const validator = new Worker(new URL('./validator.js', location.href));
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { validator.terminate(); reject(new Error('Record validation timed out.')); }, 1500);
      validator.onmessage = event => { clearTimeout(timeout); event.data.valid ? resolve() : reject(new Error(event.data.errors?.join('; ') || 'The record does not match its module.')); };
      validator.onerror = () => { clearTimeout(timeout); reject(new Error('Record validation failed.')); };
      validator.postMessage({ module, path, data });
    });
  } finally { validator.terminate(); }
}
async function writeRecord(method: 'records.create' | 'records.update', args: any) {
  const generation = epoch; const current = enbox;
  const { bundle, descriptor } = selected(args.module, args.path, true);
  if (!args.data || typeof args.data !== 'object' || Array.isArray(args.data) || JSON.stringify(args.data).length > 65536) throw new Error('Invalid record fields.');
  const schema = descriptor.schemaUri ? bundle.schemas[descriptor.schemaUri] : undefined;
  const normalizedData = normalizeRecordForSchema(args.data, schema);
  await validate(args.module, args.path, normalizedData); assertEpoch(generation);
  const parentModule = descriptor.parentModule ?? args.module;
  if (method === 'records.create' && descriptor.parentPath) selected(parentModule, descriptor.parentPath);
  if (demo) return writePreviewRecord(fixtures, method, descriptor, { ...args, data: normalizedData });
  if (!current) throw new Error('Connect your wallet first.');
  await verifyRecordAccess(current, args.module, args.path, true);
  assertEpoch(generation);
  const inner = ordered(schema, normalizedData);
  assertEpoch(generation);
  const data = bundle.storage === 'broker-catalog-v1' ? { schemaVersion: 1, importId: crypto.randomUUID().replace(/-/g, ''), inputDigest: await hex(bundle.id + '\0' + JSON.stringify(inner)), data: inner } : normalizedData;
  if (method === 'records.create') {
    const parentContextId = createParent(descriptor, args.parentContextId);
    if (parentContextId && descriptor.parentPath) {
      await verifyRecordAccess(current, parentModule, descriptor.parentPath);
      assertEpoch(generation);
      const parent = await current.dwn.records.read({ filter: { module: parentModule, modulePath: descriptor.parentPath, recordId: parentContextId.split('/').at(-1) } });
      assertEpoch(generation);
      if (parent.status.code !== 200 || parent.record?.contextId !== parentContextId || parent.record.module !== parentModule || parent.record.modulePath !== descriptor.parentPath) throw new Error('The parent record is unavailable.');
    }
    assertEpoch(generation);
    const record = await current.using(typed(bundle)).records.create(args.path, { data, parentContextId });
    notifyRecordsChanged(args.module, args.path);
    return { saved: true, recordId: record.id, contextId: record.contextId };
  }
  if (descriptor.immutable) throw new Error('This record cannot be edited.');
  const read = await current.dwn.records.read({ filter: { module: args.module, modulePath: args.path, recordId: String(args.recordId) } });
  assertEpoch(generation);
  if (read.status.code !== 200 || !read.record) throw new Error('Record not found.');
  const record = read.record;
  if (record.dataCid !== args.expectedDataCid) throw new Error('This record changed. Refresh before editing it.');
  const raw = record.rawMessage;
  if (raw.descriptor.method !== 'Write') throw new Error('This record was deleted.');
  // Write locally so live sync replicates any required audience controls
  // ahead of encrypted record updates.
  const result = await current.dwn.records.write({
    recordId: record.id, module: args.module, modulePath: args.path,
    schema: raw.descriptor.schema, dataFormat: raw.descriptor.dataFormat, dateCreated: record.dateCreated,
    recipient: record.recipient, parentContextId: record.parentId ? record.contextId?.split('/').slice(0, -1).join('/') : undefined,
    published: raw.descriptor.published, datePublished: raw.descriptor.datePublished,
    tags: record.tags, data: new Blob([JSON.stringify(data)], { type: 'application/json' }),
  });
  if (result.status.code < 200 || result.status.code >= 300 || !result.record) throw new Error('The DWN did not confirm this change. Refresh before retrying.');
  notifyRecordsChanged(args.module, args.path);
  return { saved: true, recordId: result.record.id };
}
async function rpc(method: string, args: any): Promise<unknown> {
  const generation = epoch; const current = enbox;
  if (method === 'records.list') {
    if (Date.now() - listRpcWindow > 60_000) { listRpcWindow = Date.now(); listRpcCount = 0; }
    if (++listRpcCount > 5000) throw new Error('Too many requests. Wait a moment before refreshing.');
    return listRecords(String(args.module), String(args.path), args.parentContextId, args.parentContextIds);
  }
  if (Date.now() - rpcWindow > 60_000) { rpcWindow = Date.now(); rpcCount = 0; }
  if (++rpcCount > 300) throw new Error('Too many requests. Wait a moment before refreshing.');
  if (method === 'records.create' || method === 'records.update') {
    const payload = JSON.stringify([args.expectedDataCid, args.data]);
    const key = JSON.stringify([generation, method, args.module, args.path, method === 'records.update' ? args.recordId : [args.parentContextId, payload]]);
    const existing = pendingWrites.get(key);
    if (existing) {
      if (existing.payload !== payload) throw new Error('This record is being edited. Refresh before retrying.');
      return existing.result;
    }
    const promise = writeRecord(method, args); pendingWrites.set(key, { payload, result: promise });
    try { return await promise; } finally { pendingWrites.delete(key); }
  }
  if (method === 'source.read') {
    const source = manifest.dataSources.find(source => source.id === args.id);
    if (!source) throw new Error('This data source is not declared by the app.');
    const parameters = args.parameters ?? {};
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters) || Object.keys(parameters).some(key => !Object.hasOwn(source.parameters ?? {}, key))) throw new Error('Invalid lookup parameters.');
    for (const name of Object.keys(source.parameters ?? {})) {
      const value = parameters[name];
      if (!['string', 'number'].includes(typeof value) || String(value).length > 256) throw new Error('Invalid lookup parameter value.');
    }
    if (demo) return { data: source.sampleData ?? null, fetchedAt: '2026-01-02T12:00:00Z', sourceUrl: source.url, demo: true };
    if (Object.keys(source.parameters ?? {}).length) {
      if (!current) throw new Error('Connect your wallet before using record fields in external lookups.');
      const scopes = new Map(Object.values(source.parameters ?? {}).map(binding => [encodeKey(binding.module, binding.path), binding]));
      await Promise.all([...scopes.values()].map(binding => verifyRecordAccess(current, binding.module, binding.path)));
      assertEpoch(generation);
    }
    let cached: {data:unknown;fetchedAt:string;sourceUrl:string;stale?:boolean} | undefined;
    if (current && manifest.cache) {
      try {
        const sourceHash = await hex(JSON.stringify(canonical({url:source.url,format:source.format,parameters:source.parameters??{}})));
        const key = await hex(`${manifest.appId}:${source.id}:${await hex(JSON.stringify(canonical(parameters)))}:${sourceHash}`);
        const response = await current.dwn.records.query({filter:{module:manifest.cache.module,modulePath:manifest.cache.path,tags:{key}},pagination:{limit:2}});
        if(response.status.code===200&&response.records.length===1){const value=await response.records[0].data.json() as any;if(value.appId===manifest.appId&&value.sourceId===source.id&&typeof value.sourceUrl==='string'&&typeof value.fetchedAt==='string'&&Number.isFinite(Date.parse(value.fetchedAt)))cached={data:value.data,fetchedAt:value.fetchedAt,sourceUrl:value.sourceUrl,stale:true};}
      } catch { /* Live public data remains available if no cache grant exists. */ }
      assertEpoch(generation);
    }
    let result: {data:unknown;fetchedAt:string;sourceUrl:string;stale?:boolean};
    try {
    if (manifest.services?.dataSources) {
      const response = await fetch(manifest.services.dataSources, { method: 'POST', credentials: 'omit', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ token: manifest.services.sourceToken, sourceId: source.id, parameters }), signal: AbortSignal.timeout(20_000) });
      result = await response.json();
      if (!response.ok) throw new Error((result as any).error || 'External data is temporarily unavailable.');
    } else {
      const url = source.url.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) => encodeURIComponent(String(parameters[name])));
      const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error('The external source could not be read.');
      const text = await response.text(); if (text.length > 262144) throw new Error('External data is too large.');
      result = { data: source.format === 'json' ? JSON.parse(text) : text, fetchedAt: new Date().toISOString(), sourceUrl: url };
    }
    } catch(error) { if (!cached) throw error; result = cached; }
    assertEpoch(generation);
    const links = new Set<string>();
    const collect = (value: unknown, depth = 0) => {
      if (depth > 20) return;
      if (typeof value === 'string') for (const match of value.matchAll(/https:\/\/[^\s"'<>]+/g)) { try { const link = new URL(match[0].replace(/&amp;/g,'&').replace(/[\]\),.;]+$/, '')); if (!link.username && !link.password) links.add(link.href); } catch {} }
      else if (value && typeof value === 'object') for (const child of Object.values(value)) collect(child, depth + 1);
    };
    collect(result.data); sourceLinks.set(source.id, links);
    return result;
  }
  if (method === 'wallet.connect') {
    if (Date.now() - lastTrustedActivation > 2000) throw new Error('Wallet connection requires a user click.');
    lastTrustedActivation = 0;
    void connect();
    return { started: true };
  }
  if (method === 'wallet.disconnect') {
    if (Date.now() - lastTrustedActivation > 2000) throw new Error('Wallet connection requires a user click.');
    lastTrustedActivation = 0;
    void disconnectWallet();
    return { started: true };
  }
  if (method === 'source.open-link') {
    let url: URL; try { url = new URL(args.url); } catch { throw new Error('Invalid source link.'); }
    if (url.protocol !== 'https:' || !sourceLinks.get(String(args.sourceId))?.has(url.href)) throw new Error('Only links returned by this data source can be opened.');
    const link = document.createElement('a'); link.href = url.href; link.textContent = 'Open source link'; link.target = '_blank'; link.rel = 'noopener noreferrer';
    const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.className = 'news-dismiss'; dismiss.setAttribute('aria-label', 'Dismiss source link'); dismiss.textContent = '×';
    dismiss.onclick = () => element('runtime-news').replaceChildren();
    element('runtime-news').replaceChildren(link, dismiss); return { ready: true };
  }
  throw new Error('Unsupported app request.');
}
function showFallbackWelcome() {
  mountedApp?.unmount();
  mountedApp = undefined;
  appRoot.replaceChildren();
  document.body.classList.add('is-disconnected');
  appRoot.hidden = true;
  appRoot.setAttribute('aria-busy', 'false');
  element('runtime-welcome').hidden = false;
  element('runtime-dock').hidden = true;
  setDockOpen(false);
  placeStatus('welcome');
  element('runtime-connect').hidden = false;
  const canSignOut = !demo && Boolean(revokedSession || snapshot?.session || snapshot?.walletReapprovalRequired);
  element('runtime-disconnect').hidden = !canSignOut;
  element('runtime-welcome-disconnect').hidden = !canSignOut;
  element('runtime-refresh').hidden = true;
}
function mount() {
  epoch++;
  const mountedGeneration = epoch;
  clearAccessCaches();
  clearTimeout(notifyTimer);
  notifyTimer = undefined;
  pendingNotify = undefined;
  mountedApp?.unmount();
  mountedApp = undefined;
  appRoot.replaceChildren();
  sourceLinks.clear();
  element('runtime-news').replaceChildren();
  const activeView = (demo && !demoSplash) || Boolean(enbox);
  if (!activeView && customWalletUi === false) {
    showFallbackWelcome();
    return;
  }
  document.body.classList.toggle('is-disconnected', !activeView);
  if (activeView) document.body.classList.remove('is-busy');
  element('runtime-welcome').hidden = true;
  element('runtime-dock').hidden = !activeView;
  setDockOpen(false);
  placeStatus(activeView ? 'dock' : 'welcome');
  element('runtime-connect').hidden = activeView;
  const canSignOut = !demo && Boolean(revokedSession || snapshot?.session || snapshot?.walletReapprovalRequired);
  element('runtime-disconnect').hidden = !canSignOut;
  element('runtime-welcome-disconnect').hidden = !canSignOut;
  element('runtime-refresh').hidden = !activeView;
  const didRow = element('runtime-did-row');
  if (!demo && enbox?.connectedDid) {
    didRow.hidden = false;
    const didNode = element('runtime-did');
    didNode.textContent = truncateDid(enbox.connectedDid);
    didNode.title = enbox.connectedDid;
  } else {
    didRow.hidden = true;
  }
  if (!appModule) return;
  appRoot.hidden = !activeView && customWalletUi !== true;
  appRoot.setAttribute('aria-busy', 'true');
  if (activeView && !demo) setStatus('Opening your app…', 'syncing');
  mountedApp = appModule.mountApp(appRoot, {
    initialWallet: buildWalletState(),
    request: <T>(method: string, args: Record<string, unknown>) => rpc(method, args ?? {}) as Promise<T>,
    onRendered(visible: boolean, handlesWallet: boolean) {
      if (mountedGeneration !== epoch) return;
      const currentActive = (demo && !demoSplash) || Boolean(enbox);
      if (!currentActive) {
        if (handlesWallet) {
          customWalletUi = true;
          appRoot.setAttribute('aria-busy', 'false');
          appRoot.hidden = false;
          element('runtime-welcome').hidden = true;
          element('runtime-dock').hidden = true;
        } else {
          customWalletUi = false;
          showFallbackWelcome();
        }
        return;
      }
      if (appRoot.getAttribute('aria-busy') === 'true' && visible) {
        appRoot.setAttribute('aria-busy', 'false');
        appRoot.hidden = false;
        if (!demo) {
          setStatus('Connected.', 'live');
          pushWalletState();
        }
      }
    },
    onError(message: string) {
      if (mountedGeneration !== epoch) return;
      appRoot.setAttribute('aria-busy', 'false');
      lastWalletError = String(message);
      setStatus(lastWalletError, 'error');
      if (!demo && !enbox) {
        customWalletUi = false;
        showFallbackWelcome();
      } else {
        pushWalletState();
      }
    },
  });
}
async function connect() {
  if (!appRuntime || connectBusy) return;
  connectBusy = true;
  lastWalletError = undefined;
  const button = element<HTMLButtonElement>('runtime-connect'); button.disabled = true;
  document.body.classList.add('is-busy');
  setStatus('Approve this app’s module permissions in your wallet.', 'syncing');
  pushWalletState();
  try {
    if (revokedSession || snapshot?.walletReapprovalRequired) await appRuntime.connection.refresh();
    else await appRuntime.connection.connect();
  } catch (error) {
    if (!(error instanceof Error && error.name === 'ConnectDeniedError')) {
      lastWalletError = error instanceof Error ? error.message : 'Wallet connection failed.';
      setStatus(lastWalletError, 'error');
    } else {
      setStatus('Connect your wallet to use this app with your own data.', 'idle');
    }
  } finally {
    connectBusy = false;
    button.disabled = false;
    document.body.classList.remove('is-busy');
    pushWalletState();
  }
}
async function disconnectWallet() {
  if (!appRuntime) return;
  setDockOpen(false);
  connectBusy = true;
  lastWalletError = undefined;
  pushWalletState();
  element<HTMLButtonElement>('runtime-connect').disabled = true;
  try {
    await appRuntime.connection.disconnect({ clearStorage: true });
    revokedSession = false;
    element('runtime-connect').textContent = 'Connect wallet';
    setStatus('Disconnected.', 'idle');
  } catch {
    lastWalletError = 'Your wallet could not finish disconnecting. Try again.';
    setStatus(lastWalletError, 'error');
  } finally {
    connectBusy = false;
    element<HTMLButtonElement>('runtime-connect').disabled = false;
    pushWalletState();
  }
}
function sourcesDisclosure(): string {
  const hosts = externalHosts();
  if (!hosts.length) return '';
  return 'External sources: ' + hosts.join(', ') + '. Only declared lookup fields are sent.';
}
function applyConnectionSnapshot(next: ConnectionSnapshot) {
  snapshot = next;
  if (next.phase === 'connected') {
    revokedSession = false;
    lastWalletError = undefined;
    const changedSession = next.session !== activeSession || next.enbox !== enbox;
    enbox = next.enbox;
    activeSession = next.session;
    if (changedSession) {
      bindLiveSync(next.enbox, next.session);
      mount();
    } else if (appRoot.getAttribute('aria-busy') === 'false') {
      if (next.sync?.state === 'error') setStatus('Sync issue', 'error');
      else if (next.sync?.connectivity === 'offline') setStatus('Connected · Offline', 'idle');
      else if (next.sync?.state === 'syncing') setStatus('Connected · Syncing…', 'syncing');
      else setStatus('Connected · Live', 'live');
      pushWalletState();
    }
    return;
  }
  const hadEnbox = Boolean(enbox);
  enbox = undefined;
  activeSession = undefined;
  teardownSync();
  const connectButton = element<HTMLButtonElement>('runtime-connect');
  const busy = next.phase === 'connecting' || next.phase === 'disconnecting' || next.phase === 'initializing';
  document.body.classList.toggle('is-busy', busy);
  element('runtime-welcome-disconnect').hidden = busy || demo || (!revokedSession && !next.session && !next.walletReapprovalRequired);
  if (busy) {
    connectButton.disabled = true;
    if (next.phase === 'connecting') setStatus('Connecting your wallet…', 'syncing');
    else if (next.phase === 'disconnecting') setStatus('Disconnecting…', 'idle');
    else setStatus(`Opening ${manifest.name}…`, 'idle');
  } else {
    connectButton.disabled = false;
    const needsRenewal = revokedSession || Boolean(next.walletReapprovalRequired);
    connectButton.textContent = needsRenewal ? 'Renew access' : 'Connect wallet';
    if (needsRenewal) {
      lastWalletError = undefined;
      setStatus('Wallet access has ended. Renew access to see your records.', 'warn');
    } else if (next.error && next.error.name !== 'ConnectDeniedError') {
      lastWalletError = next.error.message || 'Wallet connection failed.';
      setStatus(lastWalletError, 'error');
    } else {
      lastWalletError = undefined;
      setStatus('Connect your wallet to use this app with your own data.', 'idle');
    }
  }
  if (hadEnbox) {
    mount();
  } else if (!demo) {
    if (customWalletUi === true && mountedApp) {
      pushWalletState();
    } else if (!busy && !mountedApp && customWalletUi !== false) {
      mount();
    } else if (customWalletUi === false) {
      document.body.classList.add('is-disconnected');
      element('runtime-welcome').hidden = false;
      element('runtime-dock').hidden = true;
      placeStatus('welcome');
      element('runtime-connect').hidden = false;
      element('runtime-disconnect').hidden = !revokedSession && !next.session && !next.walletReapprovalRequired;
      element('runtime-refresh').hidden = true;
    }
  }
}
async function mustOk(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load app resource (${res.status}).`);
  return res;
}
async function start() {
  const appUrl = new URL('./app.js', import.meta.url).href;
  [manifest, bundles, fixtures, appModule] = await Promise.all([
    mustOk('./manifest.json').then(response => response.json()),
    mustOk('./modules.json').then(response => response.json()),
    mustOk('./fixtures.json').then(response => response.json()),
    import(appUrl) as Promise<{ mountApp: (container: HTMLElement, host: BridgeHost) => MountedApp }>,
  ]);
  document.title = manifest.name;
  element('runtime-name').textContent = manifest.name;
  element('runtime-dock-name').textContent = manifest.name;
  const desc = element('runtime-description');
  desc.textContent = manifest.description || '';
  desc.hidden = !manifest.description;
  element('runtime-dock-mode').textContent = demo ? 'Preview mode' : 'Your Enbox wallet';
  const note = sourcesDisclosure();
  for (const id of ['runtime-welcome-sources', 'runtime-dock-sources']) {
    const node = element(id);
    node.textContent = note;
    node.hidden = !note;
  }
  applyTheme(resolveTheme());
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(resolveTheme()));
  if (demo) {
    placeStatus(demoSplash ? 'welcome' : 'dock');
    setStatus(demoSplash ? 'Connect your wallet to use this app with your own data.' : 'Sample data preview', 'idle');
    mount();
  } else {
    const key = `briand-app:${manifest.appId}:password`;
    let password = localStorage.getItem(key); if (!password) { password = [...crypto.getRandomValues(new Uint8Array(48))].map(value => value.toString(16).padStart(2, '0')).join(''); localStorage.setItem(key, password); }
    const bindings = manifest.bindings.map(binding => ({ module: typed(bundles.find(bundle => bundle.definition.module === binding.module)!), permissions: binding.permissions }));
    if (manifest.cache) { const bundle = bundles.find(bundle => bundle.definition.module === manifest.cache!.module); if (bundle) bindings.push({ module: typed(bundle), permissions: ['read'] }); }
    const wallet = BrowserConnectHandler({ appName: manifest.name, appIcon: new URL('./icon.svg', location.href).href, walletUrl: 'https://wallet.enbox.id', relayWalletPath: '/connect/app' });
    appRuntime = createApplication({
      stores: {},
      modules: bindings as any,
      connection: { dataPath: `briand-app-${manifest.appId}`, storage: new BrowserStorage(`briand-app:${manifest.appId}:`), password, localDwnStrategy: 'off', sync: 'live' },
      connectHandler: { requestAccess: request => wallet.requestAccess({ ...request, permissionRequests: request.permissionRequests.map(item => item.moduleDefinition.module === manifest.cache?.module ? { ...item, permissionScopes: item.permissionScopes.map(scope => scope.interface === 'Records' ? { ...scope, modulePath: 'cache' } : scope) } : item) }) },
    });
    appRuntime.connection.subscribe(applyConnectionSnapshot);
    applyConnectionSnapshot(await appRuntime.connection.initialize());
  }
  element('runtime-connect').onclick = () => { void connect(); };
  element('runtime-refresh').onclick = () => { setDockOpen(false); mount(); };
  element('runtime-dock-toggle').onclick = () => setDockOpen(element('runtime-dock-menu').hidden);
  element('runtime-theme').onclick = () => {
    const next: ThemeMode = resolveTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(themeStorageKey(), next); } catch {}
    applyTheme(next);
  };
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  element('runtime-copy-did').onclick = async () => {
    if (!enbox?.connectedDid) return;
    const button = element('runtime-copy-did');
    try {
      await navigator.clipboard.writeText(enbox.connectedDid);
      button.textContent = 'Copied';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { button.textContent = 'Copy ID'; }, 1500);
    } catch {}
  };
  document.addEventListener('click', event => {
    const dock = element('runtime-dock');
    if (!dock.hidden && event.target instanceof Node && !dock.contains(event.target)) setDockOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !element('runtime-dock-menu').hidden) setDockOpen(false);
  });
  element('runtime-disconnect').onclick = () => { void disconnectWallet(); };
  element('runtime-welcome-disconnect').onclick = () => { void disconnectWallet(); };
}
void start().catch(error => {
  const message = error instanceof Error ? error.message : 'The app could not start.';
  lastWalletError = message;
  setStatus(message, 'error');
  if (customWalletUi !== true) showFallbackWelcome();
  else pushWalletState();
});
