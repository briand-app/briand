import { useCallback, useEffect, useRef, useState } from 'react';

export interface AppRecord { id: string; data: Record<string, any>; dataCid: string; contextId?: string; parentContextId?: string; createdAt: string; updatedAt: string }
export interface SourceResult<T = unknown> { data: T; fetchedAt: string; sourceUrl: string; stale?: boolean; demo?: boolean }
export interface WalletState {
  connected: boolean;
  connecting: boolean;
  reapprovalRequired: boolean;
  demo: boolean;
  did?: string;
  status: string;
  error?: string;
  appName: string;
  appDescription: string;
  externalHosts: string[];
  connect: () => void;
  disconnect: () => void;
}
export type WalletSnapshot = Omit<WalletState, 'connect' | 'disconnect'>;
export interface BridgeHost {
  initialWallet: WalletSnapshot;
  request: <T>(method: string, args: Record<string, unknown>) => Promise<T>;
  onRendered?: (visible: boolean, handlesWallet: boolean) => void;
  onError?: (message: string) => void;
}

const subscribers = new Set<(module?: string, path?: string) => void>();
const walletListeners = new Set<() => void>();
let activeHost: BridgeHost | undefined;
let walletHookUsed = false;
let walletSnapshot: WalletSnapshot = {
  connected: false,
  connecting: false,
  reapprovalRequired: false,
  demo: false,
  status: '',
  appName: '',
  appDescription: '',
  externalHosts: [],
};

function notifyWalletListeners() {
  for (const listener of walletListeners) listener();
}

function normalizeWalletSnapshot(raw: any): WalletSnapshot {
  return {
    connected: Boolean(raw?.connected),
    connecting: Boolean(raw?.connecting),
    reapprovalRequired: Boolean(raw?.reapprovalRequired),
    demo: Boolean(raw?.demo),
    ...(typeof raw?.did === 'string' && raw.did ? { did: raw.did } : {}),
    status: typeof raw?.status === 'string' ? raw.status : '',
    ...(typeof raw?.error === 'string' && raw.error ? { error: raw.error } : {}),
    appName: typeof raw?.appName === 'string' ? raw.appName : '',
    appDescription: typeof raw?.appDescription === 'string' ? raw.appDescription : '',
    externalHosts: Array.isArray(raw?.externalHosts) ? raw.externalHosts.filter((host: unknown): host is string => typeof host === 'string' && host.length > 0) : [],
  };
}

// The latest copy of every record this app has loaded, so an edit can name its record by ID alone.
const loaded = new Map<string, AppRecord>();
const loadedKey = (module: string, path: string, id: string) => JSON.stringify([module, path, id]);

export function configureBridge(host: BridgeHost): void {
  activeHost = host;
  walletHookUsed = false;
  loaded.clear();
  subscribers.clear();
  walletListeners.clear();
  walletSnapshot = normalizeWalletSnapshot(host.initialWallet);
}

export function notifyWalletState(raw: unknown): void {
  walletSnapshot = normalizeWalletSnapshot(raw);
  notifyWalletListeners();
}

export function hasCustomWalletUi(): boolean {
  return walletHookUsed;
}

const triggerWalletConnect = () => {
  void request('wallet.connect', {}).catch(error => {
    walletSnapshot = { ...walletSnapshot, error: error instanceof Error ? error.message : 'Wallet connection failed.' };
    notifyWalletListeners();
  });
};
const triggerWalletDisconnect = () => {
  void request('wallet.disconnect', {}).catch(error => {
    walletSnapshot = { ...walletSnapshot, error: error instanceof Error ? error.message : 'Wallet disconnect failed.' };
    notifyWalletListeners();
  });
};

export function useWallet(): WalletState {
  walletHookUsed = true;
  const [state, setState] = useState<WalletSnapshot>(() => walletSnapshot);
  useEffect(() => {
    const update = () => setState(walletSnapshot);
    walletListeners.add(update);
    update();
    return () => { walletListeners.delete(update); };
  }, []);
  return { ...state, connect: triggerWalletConnect, disconnect: triggerWalletDisconnect };
}

export function notifyRecordsChanged(module?: string, path?: string): void {
  for (const listener of subscribers) listener(module, path);
}

export function request<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
  const host = activeHost;
  if (!host) return Promise.reject(new Error('App bridge is not initialized.'));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The app request timed out.'));
    }, 30_000);
    host.request<T>(method, args).then(
      value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error ?? 'The request failed.')));
      },
    );
  });
}

type RecordView = { records: AppRecord[]; loading: boolean; loaded: boolean; error?: string };

function useRecordQueries(module: string, path: string, parents: readonly (string | null)[]) {
  // A filtered or mapped parent array can be new on every render. Reload only
  // when the actual ordered contexts change.
  const key = JSON.stringify([module, path, parents]);
  const current = useRef<string | undefined>(key);
  const sequence = useRef(0);
  const [canRead, setCanRead] = useState(() => walletSnapshot.connected || walletSnapshot.demo);
  const [view, setView] = useState<RecordView & {key: string}>({ key, records: [], loading: walletSnapshot.connected || walletSnapshot.demo, loaded: false });
  useEffect(() => {
    const update = () => setCanRead(walletSnapshot.connected || walletSnapshot.demo);
    walletListeners.add(update);
    update();
    return () => { walletListeners.delete(update); };
  }, []);
  const refresh = useCallback(async (silent = false) => {
    const active = current.current;
    if (active === undefined) return;
    if (!(walletSnapshot.connected || walletSnapshot.demo)) {
      sequence.current++;
      setView({ key: active, records: [], loading: false, loaded: false });
      return;
    }
    const [module, path, contexts] = JSON.parse(active) as [string, string, (string | null)[]];
    const call = ++sequence.current;
    setView(previous => ({
      key: active,
      records: previous.key === active ? previous.records : [],
      loading: silent && previous.key === active ? previous.loading : true,
      loaded: previous.key === active ? previous.loaded : false,
      error: silent && previous.key === active ? previous.error : undefined,
    }));
    try {
      let nextRecords: AppRecord[];
      if (contexts.length === 0) {
        nextRecords = [];
      } else if (contexts.length === 1 && contexts[0] === null) {
        const result = await request<{records: AppRecord[]}>('records.list', { module, path });
        nextRecords = result.records;
      } else if (contexts.length === 1 && typeof contexts[0] === 'string') {
        const result = await request<{records: AppRecord[]}>('records.list', { module, path, parentContextId: contexts[0] });
        nextRecords = result.records;
      } else {
        const parentContextIds = contexts.filter((value): value is string => typeof value === 'string');
        const result = await request<{records: AppRecord[]}>('records.list', { module, path, parentContextIds });
        nextRecords = result.records;
      }
      if (call !== sequence.current) return;
      for (const record of nextRecords) loaded.set(loadedKey(module, path, record.id), record);
      setView({ key: active, records: nextRecords, loading: false, loaded: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not load records.';
      if (call === sequence.current) {
        setView(previous => {
          if (silent && previous.key === active && previous.loaded && message !== 'Wallet access has ended.') {
            return { key: active, records: previous.records, loading: false, loaded: true };
          }
          return { key: active, records: [], loading: false, loaded: false, error: message };
        });
      }
    }
  }, []);
  useEffect(() => {
    current.current = key;
    if (!canRead) {
      sequence.current++;
      setView({ key, records: [], loading: false, loaded: false });
      return () => { current.current = undefined; sequence.current++; };
    }
    void refresh(false);
    const onChange = (changedModule?: string, changedPath?: string) => {
      if (changedModule && changedModule !== module) return;
      if (changedPath && changedPath !== path) return;
      void refresh(true);
    };
    subscribers.add(onChange);
    return () => { subscribers.delete(onChange); current.current = undefined; sequence.current++; };
  }, [key, module, path, refresh, canRead]);
  const publicRefresh = useCallback(() => refresh(false), [refresh]);
  if (!canRead) return { records:[] as AppRecord[], loading:false, error:undefined, refresh: publicRefresh };
  if (view.key !== key) return { records:[] as AppRecord[], loading:true, error:undefined, refresh: publicRefresh };
  return { records:view.records, loading:view.loading, error:view.error, refresh: publicRefresh };
}

export function useRecords(module: string, path: string, parentContextId?: string) {
  return useRecordQueries(module, path, [parentContextId ?? null]);
}

/** Read the selected child collection independently under every supplied parent.
 * An empty parent set never issues a collection-wide or root query. */
export function useChildRecords(module: string, path: string, parents: readonly Pick<AppRecord, 'contextId'>[]) {
  const contexts = new Set<string>();
  for (const parent of parents) {
    if (typeof parent?.contextId === 'string' && parent.contextId.trim()) contexts.add(parent.contextId);
  }
  return useRecordQueries(module, path, [...contexts]);
}

/** Replace a record's data. Pass the record from useRecords; its ID alone also works for a record this app has loaded. */
export async function updateRecord(module: string, path: string, record: string | { id: string; dataCid?: string }, data: Record<string, unknown>): Promise<void> {
  const recordId = typeof record === 'string' ? record : record?.id;
  if (typeof recordId !== 'string' || !recordId) throw new Error('Choose the record to update.');
  const expectedDataCid = (typeof record === 'object' && record.dataCid) || loaded.get(loadedKey(module, path, recordId))?.dataCid;
  if (!expectedDataCid) throw new Error('This record is not loaded. Refresh and try again.');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Provide the record fields to save.');
  await request('records.update', { module, path, recordId, expectedDataCid, data });
  notifyRecordsChanged(module, path);
}
export async function createRecord(module: string, path: string, data: Record<string, unknown>, parentContextId?: string): Promise<{ recordId: string; contextId?: string }> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Provide the record fields to save.');
  const result = await request<{ recordId: string; contextId?: string }>('records.create', { module, path, data, ...(typeof parentContextId === 'string' && parentContextId ? { parentContextId } : {}) });
  notifyRecordsChanged(module, path);
  return result;
}
export function readDataSource<T = unknown>(id: string, parameters: Record<string, string | number> = {}): Promise<SourceResult<T>> {
  return request('source.read', { id, parameters });
}
export function useDataSource<T = unknown>(id: string, parameters: Record<string, string | number> = {}) {
  const key = JSON.stringify(parameters);
  const [canRead, setCanRead] = useState(() => walletSnapshot.connected || walletSnapshot.demo);
  const [result, setResult] = useState<SourceResult<T>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    const update = () => setCanRead(walletSnapshot.connected || walletSnapshot.demo);
    walletListeners.add(update);
    update();
    return () => { walletListeners.delete(update); };
  }, []);
  const refresh = useCallback(async () => {
    if (!(walletSnapshot.connected || walletSnapshot.demo)) {
      setResult(undefined); setError(undefined); setLoading(false);
      return;
    }
    setLoading(true); setError(undefined);
    try { setResult(await readDataSource<T>(id, JSON.parse(key))); }
    catch (error) { setError(error instanceof Error ? error.message : 'External data is unavailable.'); }
    finally { setLoading(false); }
  }, [id, key]);
  useEffect(() => {
    if (!canRead) { setResult(undefined); setError(undefined); setLoading(false); return; }
    void refresh();
  }, [refresh, canRead]);
  return { data: result?.data, fetchedAt: result?.fetchedAt, demo: result?.demo, stale: result?.stale, loading, error, refresh };
}
export async function openSourceLink(sourceId: string, url: string): Promise<void> { await request('source.open-link', { sourceId, url }); }
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = []; let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < Math.min(text.length, 262144); i++) {
    const char = text[i];
    if (char === '"') { if (quoted && text[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (char === ',' && !quoted) { row.push(field); field = ''; }
    else if ((char === '\n' || char === '\r') && !quoted) { if (char === '\r' && text[i + 1] === '\n') i++; row.push(field); if (row.some(value => value.trim())) rows.push(row); row = []; field = ''; }
    else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const headers = (rows.shift() ?? []).map(value => value.trim().replace(/^\uFEFF/, ''));
  return rows.slice(0, 5000).map(values => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
}
export function parseRss(text: string): Array<{ title: string; url: string; summary: string; publishedAt: string }> {
  const decode = (value: string) => value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  const items = [...text.slice(0, 262144).matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)].slice(0, 100);
  return items.map(([, body]) => {
    const field = (name: string) => decode(body.match(new RegExp('<(?:' + name + ')\\b[^>]*>([\\s\\S]*?)<\\/(?:' + name + ')>', 'i'))?.[1] ?? '');
    return { title: field('title').slice(0, 500), url: field('link') || body.match(/<link[^>]+href=["']([^"']+)/i)?.[1]?.replace(/&amp;/g, '&') || '', summary: field('description|summary').slice(0, 1000), publishedAt: field('pubDate|published|updated') };
  });
}
