import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BrowserConnectHandler,
  BrowserStorage,
  createApplication,
  type ApplicationRuntime,
  type TypedModule,
} from '@enbox/browser';
import { useEnboxConnection, useFeature } from '@enbox/react';
import { buildTypedModulesMap, clearDecodedSnapshots, disposeValidatorWorker } from './runtime-modules';
import { buildAppStoreDefinition } from './runtime-store';
import {
  externalHostsOf,
  type AppBinding,
  type AppBootData,
  type AppDataSource,
  type AppManifest,
  type AppPermission,
  type FileMediaRef,
  type FileMediaState,
  type SourceResult,
} from './runtime-types';

export { parseCsv, parseRss } from './data-parsers';
export { createObservedCollection } from './runtime-collections';
export {
  clearDecodedSnapshots,
  disposeValidatorWorker,
  validateRecordWithWorker,
} from './runtime-modules';
export {
  EMPTY_COLLECTION_STATE,
  externalHostsOf,
  FILES_PROTOCOL_URI,
  isSafeInlineImageMime,
  recordParentContextId,
  resolveDeclaredBinding,
  SAFE_INLINE_IMAGE_MIMES,
  type AcquiredFileMedia,
  type AppBootData,
  type AppCollectionOptions,
  type AppRecord,
  type AppStoreApi,
  type FileMediaRef,
  type ObservedCollectionStore,
} from './runtime-types';

const emptyManifest: AppManifest = {
  schemaVersion: 1,
  appId: '',
  name: '',
  description: '',
  runtimeVersion: 1,
  bindings: [],
  dataSources: [],
};

let activeBoot: AppBootData = (globalThis as { __BRIAND_APP_BOOT__?: AppBootData }).__BRIAND_APP_BOOT__ ?? {
  manifest: emptyManifest,
  modules: [],
  fixtures: {},
  demo: false,
  demoSplash: false,
};

let activeEnboxGetter: (() => any) | undefined;

export function setBootData(boot: AppBootData): void {
  activeBoot = boot;
}

function setActiveEnboxGetter(getter: (() => any) | undefined): void {
  activeEnboxGetter = getter;
}

/** Live metadata snapshot of the running app (populated before App mounts). */
export const appMeta = {
  get appId(): string {
    return activeBoot.manifest.appId;
  },
  get name(): string {
    return activeBoot.manifest.name;
  },
  get description(): string {
    return activeBoot.manifest.description;
  },
  get demo(): boolean {
    return activeBoot.demo;
  },
  get bindings(): readonly AppBinding[] {
    return activeBoot.manifest.bindings;
  },
  get dataSources(): readonly AppDataSource[] {
    return activeBoot.manifest.dataSources;
  },
  get externalHosts(): string[] {
    return externalHostsOf(activeBoot.manifest);
  },
};

// Initialized with the boot data loaded by bootstrap.ts before importing ./app.js.
// Demo mode uses in-memory fixtures via createDemoApplication and never needs live TypedModule graphs.
let liveTypedModules = activeBoot.demo
  ? new Map<string, TypedModule<any, any>>()
  : buildTypedModulesMap(activeBoot, () => activeEnboxGetter?.());
export let AppStore = buildAppStoreDefinition(activeBoot, liveTypedModules);

export function createLiveApplication(boot: AppBootData): ApplicationRuntime {
  setBootData(boot);
  liveTypedModules = buildTypedModulesMap(boot, () => activeEnboxGetter?.());
  AppStore = buildAppStoreDefinition(boot, liveTypedModules);

  const key = `briand-app:${boot.manifest.appId}:password`;
  let password = localStorage.getItem(key);
  if (!password) {
    password = [...crypto.getRandomValues(new Uint8Array(48))]
      .map(value => value.toString(16).padStart(2, '0'))
      .join('');
    localStorage.setItem(key, password);
  }

  const explicitModules: Array<{ module: TypedModule<any, any>; permissions: AppPermission[] }> = boot.manifest.bindings
    .map(binding => {
      const mod = liveTypedModules.get(binding.module);
      return mod ? { module: mod, permissions: [...binding.permissions] } : undefined;
    })
    .filter((entry): entry is { module: TypedModule<any, any>; permissions: AppPermission[] } => Boolean(entry));

  const wallet = BrowserConnectHandler({
    appName: boot.manifest.name,
    appIcon: new URL('./icon.svg', location.href).href,
    walletUrl: 'https://wallet.enbox.id',
    relayWalletPath: '/connect/app',
  });

  const application = createApplication({
    stores: { app: AppStore },
    modules: explicitModules as any,
    connection: {
      dataPath: `briand-app-${boot.manifest.appId}`,
      storage: new BrowserStorage(`briand-app:${boot.manifest.appId}:`),
      password,
      localDwnStrategy: 'off',
      sync: 'live',
    },
    connectHandler: wallet,
  });

  setActiveEnboxGetter(() => application.connection.getSnapshot().enbox);
  application.connection.subscribe(snapshot => {
    if (snapshot.phase === 'disconnected') {
      clearDecodedSnapshots();
      disposeValidatorWorker();
    }
  });
  return application;
}

/**
 * Read a declared manifest data source:
 * - In demo mode (`?demo=1`), returns the source's sampleData.
 * - If `source.corsDirect === true`, performs a plain direct browser `fetch()` with zero Briand proxy.
 * - Otherwise routes through Briand's signed capability proxy (`manifest.services.dataSources`).
 */
export async function fetchDataSource<T = unknown>(
  id: string,
  parameters: Record<string, string | number> = {},
): Promise<SourceResult<T>> {
  const manifest = activeBoot.manifest;
  const source = manifest.dataSources.find(item => item.id === id);
  if (!source) throw new Error('This data source is not declared by the app.');
  if (
    !parameters ||
    typeof parameters !== 'object' ||
    Array.isArray(parameters) ||
    Object.keys(parameters).some(key => !Object.hasOwn(source.parameters ?? {}, key))
  ) {
    throw new Error('Invalid lookup parameters.');
  }
  for (const name of Object.keys(source.parameters ?? {})) {
    const value = parameters[name];
    if (!['string', 'number'].includes(typeof value) || String(value).length > 256) {
      throw new Error('Invalid lookup parameter value.');
    }
  }
  if (activeBoot.demo) {
    return {
      data: (source.sampleData ?? null) as T,
      fetchedAt: '2026-01-02T12:00:00Z',
      sourceUrl: source.url,
      demo: true,
    };
  }

  const currentEnbox = activeEnboxGetter?.();
  if (Object.keys(source.parameters ?? {}).length && !currentEnbox) {
    throw new Error('Connect your wallet before using record fields in external lookups.');
  }

  if (source.corsDirect === true || !manifest.services?.dataSources) {
    const url = source.url.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, name) =>
      encodeURIComponent(String(parameters[name])),
    );
    const response = await fetch(url, {
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error('The external source could not be read.');
    const text = await response.text();
    if (text.length > 262_144) throw new Error('External data is too large.');
    return {
      data: (source.format === 'json' ? JSON.parse(text) : text) as T,
      fetchedAt: new Date().toISOString(),
      sourceUrl: url,
    };
  }

  const response = await fetch(manifest.services.dataSources, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: manifest.services.sourceToken, sourceId: source.id, parameters }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json();
  if (!response.ok) throw new Error((json as any).error || 'External data is temporarily unavailable.');
  return json as SourceResult<T>;
}

/** React hook for reading a declared manifest data source reactively when connected. */
export function useDataSource<T = unknown>(id: string, parameters: Record<string, string | number> = {}) {
  const connection = useEnboxConnection();
  const key = JSON.stringify(parameters);
  const [result, setResult] = useState<SourceResult<T>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const connectedRef = useRef(connection.isConnected);
  connectedRef.current = connection.isConnected;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    if (!connectedRef.current) {
      setResult(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const next = await fetchDataSource<T>(id, JSON.parse(key));
      if (!mountedRef.current || !connectedRef.current || requestSeqRef.current !== seq) return;
      setResult(next);
    } catch (err) {
      if (!mountedRef.current || !connectedRef.current || requestSeqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : 'External data is unavailable.');
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [id, key]);

  useEffect(() => {
    if (!connection.isConnected) {
      requestSeqRef.current += 1;
      setResult(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    void refresh();
    return () => {
      requestSeqRef.current += 1;
    };
  }, [refresh, connection.isConnected]);

  return {
    data: result?.data,
    fetchedAt: result?.fetchedAt,
    demo: result?.demo,
    stale: result?.stale,
    loading,
    error,
    refresh,
  };
}

/**
 * React hook for safely loading a linked `files/v1` record via `@enbox/browser`'s `BlobUrlPool`.
 * Only safe raster images return `isInlineImage: true`; PDFs, SVGs, HTML, and all other files
 * return `isInlineImage: false` with an `application/octet-stream` Blob URL for download links only.
 */
export function useFileMedia(ref: FileMediaRef | null | undefined): FileMediaState {
  const connection = useEnboxConnection();
  const app = useFeature(AppStore);
  const recordId = ref?.recordId ?? '';
  const contextId = ref?.contextId ?? '';
  const [state, setState] = useState<FileMediaState>({ isInlineImage: false, loading: false });

  useEffect(() => {
    if (!connection.isConnected || !recordId) {
      setState({ isInlineImage: false, loading: false });
      return;
    }
    let cancelled = false;
    let release: (() => void) | undefined;
    setState({ isInlineImage: false, loading: true });
    void app.files
      .acquire({ recordId, ...(contextId ? { contextId } : {}) })
      .then(acquired => {
        if (cancelled) {
          acquired?.release();
          return;
        }
        if (!acquired) {
          setState({ isInlineImage: false, loading: false });
          return;
        }
        release = acquired.release;
        setState({
          url: acquired.url,
          filename: acquired.filename,
          mimeType: acquired.mimeType,
          isInlineImage: acquired.isInlineImage,
          loading: false,
        });
      })
      .catch(err => {
        if (!cancelled) {
          setState({
            isInlineImage: false,
            loading: false,
            error: err instanceof Error ? err.message : 'Could not load attachment.',
          });
        }
      });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [app, connection.isConnected, recordId, contextId]);

  return state;
}
