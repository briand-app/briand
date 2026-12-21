import type {
  ApplicationRuntime,
  ConnectionSnapshot,
  ConnectionStore,
  StoreCollection,
  StoreCollectionFamily,
  StoreCollectionState,
  StoreCommand,
  StoreCommandState,
  TypedMaterializedRecord,
} from '@enbox/browser';
import { createBlobUrlPool } from '@enbox/browser';
import { normalizeRecordForSchema, prepareForwardCompatiblePatch, validateBriandRefs } from './record-normalize';
import {
  createParent,
  deletePreviewRecord,
  previewRows,
  writePreviewRecord,
  type PreviewFixtures,
  type PreviewRow,
} from './preview-records';
import {
  AppStore,
  FILES_PROTOCOL_URI,
  isSafeInlineImageMime,
  resolveDeclaredBinding,
  setBootData,
  validateRecordWithWorker,
  type AcquiredFileMedia,
  type AppBootData,
  type AppCollectionOptions,
  type AppStoreApi,
  type FileMediaRef,
  type ObservedCollectionStore,
} from './runtime';

function recordDemoMutation(
  operation: 'create' | 'update' | 'delete',
  moduleUri: string,
  path: string,
  recordId: string,
  data: Record<string, unknown>,
) {
  const prevCount = Number(document.documentElement.dataset.briandDemoWrites || '0');
  document.documentElement.dataset.briandDemoWrites = String((Number.isFinite(prevCount) ? prevCount : 0) + 1);
  try {
    const parsed = JSON.parse(document.documentElement.dataset.briandDemoWriteLog || '[]');
    const prevLog = Array.isArray(parsed) ? parsed : [];
    document.documentElement.dataset.briandDemoWriteLog = JSON.stringify([
      ...prevLog.slice(-19),
      { operation, module: moduleUri, path, recordId, data },
    ]);
  } catch {
    /* keep write count authoritative */
  }
}

function makeDemoMaterialized<T>(moduleUri: string, path: string, row: PreviewRow): TypedMaterializedRecord<T> {
  const parentId = row.parentContextId ? row.parentContextId.split('/').at(-1) : undefined;
  const record: any = {
    id: row.id,
    contextId: row.contextId ?? row.id,
    parentId,
    dataCid: row.dataCid,
    dateCreated: row.createdAt,
    timestamp: row.updatedAt,
    module: moduleUri,
    modulePath: path,
    dataFormat: 'application/json',
    value: async () => structuredClone(row.data),
    data: { json: async () => structuredClone(row.data) },
  };
  return Object.freeze({ record, value: structuredClone(row.data) as T });
}

function applyCollectionFilterAndSort(rows: PreviewRow[], options?: AppCollectionOptions): PreviewRow[] {
  let next = [...rows];
  const filter = options?.filter;
  if (filter && typeof filter === 'object') {
    const dc = filter.dateCreated;
    if (dc && typeof dc === 'object') {
      if (typeof dc.from === 'string') next = next.filter(r => r.createdAt >= dc.from);
      if (typeof dc.to === 'string') next = next.filter(r => r.createdAt <= dc.to);
    }
  }
  const sort = options?.dateSort;
  if (sort === 'createdAscending') next.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  else if (sort === 'createdDescending') next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return next;
}

function createDemoCommand<Input, Output>(runImpl: (input: Input) => Promise<Output>): StoreCommand<Input, Output> {
  const listeners = new Set<(snapshot: StoreCommandState<Input>) => void>();
  let pending: Input[] = [];
  let lastError: Error | undefined;
  let state: StoreCommandState<Input> = Object.freeze({
    pendingCount: 0,
    pendingInputs: Object.freeze([]),
    error: undefined,
  });
  const publish = () => {
    state = Object.freeze({
      pendingCount: pending.length,
      pendingInputs: Object.freeze([...pending]),
      error: lastError,
    });
    for (const listener of [...listeners]) listener(state);
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: (snapshot: StoreCommandState<Input>) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      lastError = undefined;
      publish();
    },
    isCurrent: () => true,
    async run(input: Input): Promise<Output> {
      pending.push(input);
      lastError = undefined;
      publish();
      try {
        return await runImpl(input);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err ?? 'Operation failed.'));
        throw lastError;
      } finally {
        const idx = pending.indexOf(input);
        if (idx >= 0) pending.splice(idx, 1);
        publish();
      }
    },
  };
}

/**
 * Fixture-backed `ApplicationRuntime` for `?demo=1` (and `?demo=1&splash=1`) previews.
 * Implements the exact `@enbox/browser` + `@enbox/react` `ApplicationRuntime`, `ConnectionStore`,
 * `StoreCollection`, `StoreCollectionFamily`, `ObservedCollection`, and `StoreCommand` contract.
 */
export function createDemoApplication(boot: AppBootData): ApplicationRuntime {
  setBootData(boot);
  const fixtures: PreviewFixtures = structuredClone(boot.fixtures ?? {});
  const appListeners = new Set<() => void>();
  const connListeners = new Set<(snapshot: ConnectionSnapshot) => void>();
  const dataListeners = new Map<string, Set<() => void>>();
  const blobUrlPool = createBlobUrlPool();
  const demoAbort = new AbortController();

  const notifyDataChanged = (moduleUri: string, path: string) => {
    const key = `${moduleUri}#${path}`;
    for (const fn of [...(dataListeners.get(key) ?? [])]) fn();
  };
  const subscribeData = (moduleUri: string, path: string, fn: () => void) => {
    const key = `${moduleUri}#${path}`;
    let set = dataListeners.get(key);
    if (!set) {
      set = new Set();
      dataListeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
    };
  };

  let connected = !boot.demoSplash;
  const buildConnSnapshot = (): ConnectionSnapshot =>
    connected
      ? ({
          phase: 'connected',
          enbox: { connectedDid: 'did:jwk:demo-preview' },
          session: {
            did: 'did:jwk:demo-preview',
            identity: { name: 'Demo Preview' },
            signal: demoAbort.signal,
          },
          sync: { state: 'idle', connectivity: 'online' },
        } as unknown as ConnectionSnapshot)
      : ({ phase: 'disconnected' } as unknown as ConnectionSnapshot);

  let connSnapshot: ConnectionSnapshot = Object.freeze(buildConnSnapshot());

  const publishConn = () => {
    connSnapshot = Object.freeze(buildConnSnapshot());
    for (const fn of [...connListeners]) fn(connSnapshot);
    for (const fn of [...appListeners]) fn();
  };

  const connection: ConnectionStore = {
    getSnapshot: () => connSnapshot,
    subscribe(listener: (snapshot: ConnectionSnapshot) => void) {
      connListeners.add(listener);
      return () => {
        connListeners.delete(listener);
      };
    },
    async initialize() {
      return connSnapshot;
    },
    async connect() {
      connected = true;
      publishConn();
      return connSnapshot;
    },
    async connectVault() {
      connected = true;
      publishConn();
      return connSnapshot;
    },
    async disconnect() {
      connected = false;
      publishConn();
      return connSnapshot;
    },
    async refresh() {
      connected = true;
      publishConn();
      return connSnapshot;
    },
    async refreshDwnEndpoints() {
      return connSnapshot;
    },
    async retryRemote() {
      return connSnapshot;
    },
    async dispose() {
      demoAbort.abort();
      blobUrlPool.dispose();
    },
  } as unknown as ConnectionStore;

  const lookupBriandTargets = (moduleUri: string) => async (targetType: string, targetField: string) => {
    const values = new Set<string>();
    for (const row of fixtures[`${moduleUri}#${targetType}`] ?? []) {
      const val = row.data?.[targetField];
      if (typeof val === 'string' && val.trim()) values.add(val);
    }
    return values;
  };

  const makeDemoCollection = <T>(
    moduleUri: string,
    path: string,
    options?: AppCollectionOptions,
    within?: string,
  ): StoreCollection<T> => {
    const { binding, bundle, descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
    const schema = descriptor.schemaUri ? bundle.schemas[descriptor.schemaUri] : undefined;
    const pageLimit = Math.max(1, options?.pagination?.limit ?? 20);
    let visibleLimit = options?.loadAll ? Number.MAX_SAFE_INTEGER : pageLimit;
    const listeners = new Set<(snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void>();

    const computeSnapshot = (): StoreCollectionState<TypedMaterializedRecord<T>> => {
      if (!connected) {
        return Object.freeze({
          status: 'idle' as const,
          records: Object.freeze([]),
          hasMore: false as const,
          current: false as const,
          isLoadingMore: false as const,
        });
      }
      const raw = previewRows(fixtures, moduleUri, descriptor, within).records;
      const filtered = applyCollectionFilterAndSort(raw, options);
      const sliced = filtered.slice(0, visibleLimit);
      const records = Object.freeze(sliced.map(row => makeDemoMaterialized<T>(moduleUri, path, row)));
      return Object.freeze({
        status: 'ready' as const,
        records,
        hasMore: sliced.length < filtered.length,
        current: true as const,
        isLoadingMore: false as const,
      });
    };

    let snapshot = computeSnapshot();
    const republish = () => {
      snapshot = computeSnapshot();
      for (const fn of [...listeners]) fn(snapshot);
    };

    const unsubData = subscribeData(moduleUri, path, republish);
    const unsubConn = connection.subscribe(republish);

    const create = createDemoCommand<T, any>(async (inputData: T) => {
      if (!binding.permissions.includes('write')) {
        throw new Error('This app has not requested write permission for this collection.');
      }
      if (!inputData || typeof inputData !== 'object' || Array.isArray(inputData)) {
        throw new Error('Invalid record fields.');
      }
      const normalized = normalizeRecordForSchema(inputData as Record<string, unknown>, schema, bundle.schemas);
      if (schema) {
        await validateRecordWithWorker(moduleUri, path, normalized);
        await validateBriandRefs(normalized, schema, lookupBriandTargets(moduleUri), bundle.schemas, path);
      }
      const res = writePreviewRecord(fixtures, 'records.create', descriptor, {
        module: moduleUri,
        path,
        data: normalized,
        parentContextId: within,
      });
      recordDemoMutation('create', moduleUri, path, res.recordId, normalized);
      notifyDataChanged(moduleUri, path);
      const createdRow = (fixtures[`${moduleUri}#${path}`] ?? []).find(r => r.id === res.recordId)!;
      return makeDemoMaterialized<T>(moduleUri, path, createdRow).record;
    });

    const patch = createDemoCommand<Readonly<{ id: string; patch: any }>, any>(async ({ id, patch: patchInput }) => {
      if (!binding.permissions.includes('write')) {
        throw new Error('This app has not requested write permission for this collection.');
      }
      if (descriptor.immutable) throw new Error('This record cannot be edited.');
      const existingRow = (fixtures[`${moduleUri}#${path}`] ?? []).find(r => r.id === id);
      if (!existingRow) throw new Error('Record not found.');
      if (within !== undefined && existingRow.parentContextId !== within) {
        throw new Error(`Store collection: record '${id}' belongs to another parent context.`);
      }
      const resolvedPatch =
        typeof patchInput === 'function' ? await patchInput(structuredClone(existingRow.data)) : patchInput;
      if (resolvedPatch === undefined) {
        return makeDemoMaterialized<T>(moduleUri, path, existingRow).record;
      }
      if (!resolvedPatch || typeof resolvedPatch !== 'object' || Array.isArray(resolvedPatch)) {
        throw new Error('Invalid record fields.');
      }
      const { toValidate, toWrite } = prepareForwardCompatiblePatch(
        existingRow.data,
        resolvedPatch as Record<string, unknown>,
        schema,
        bundle.schemas,
        { mode: 'merge' },
      );
      if (schema) {
        await validateRecordWithWorker(moduleUri, path, toValidate);
        await validateBriandRefs(toWrite, schema, lookupBriandTargets(moduleUri), bundle.schemas, path);
      }
      writePreviewRecord(fixtures, 'records.update', descriptor, {
        module: moduleUri,
        path,
        recordId: id,
        data: toWrite,
      });
      recordDemoMutation('update', moduleUri, path, id, toWrite);
      notifyDataChanged(moduleUri, path);
      const updatedRow = (fixtures[`${moduleUri}#${path}`] ?? []).find(r => r.id === id)!;
      return makeDemoMaterialized<T>(moduleUri, path, updatedRow).record;
    });

    const del = createDemoCommand<string, void>(async (id: string) => {
      if (!binding.permissions.includes('delete')) {
        throw new Error('This app has not requested delete permission for this collection.');
      }
      const existingRow = (fixtures[`${moduleUri}#${path}`] ?? []).find(r => r.id === id);
      if (!existingRow) return;
      if (within !== undefined && existingRow.parentContextId !== within) {
        throw new Error(`Store collection: record '${id}' belongs to another parent context.`);
      }
      deletePreviewRecord(fixtures, moduleUri, descriptor, id, false);
      recordDemoMutation('delete', moduleUri, path, id, {});
      notifyDataChanged(moduleUri, path);
    });

    return {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      retain() {
        return () => {};
      },
      async ready() {
        return snapshot as any;
      },
      async retry() {
        republish();
      },
      async refresh() {
        republish();
        return snapshot as any;
      },
      async loadMore() {
        visibleLimit += pageLimit;
        republish();
      },
      async close() {
        unsubData();
        unsubConn();
        listeners.clear();
      },
      create,
      patch,
      delete: del,
    };
  };

  const collectionCache = new Map<string, any>();
  const childrenCache = new Map<string, ObservedCollectionStore<TypedMaterializedRecord<any>>>();

  const demoStoreApi: AppStoreApi = {
    manifest: boot.manifest,
    demo: true,
    module(moduleUri: string): any {
      if (!boot.manifest.bindings.some(b => b.module === moduleUri)) {
        throw new Error('This app has not requested that data permission.');
      }
      return {
        collection: (path: string, options?: AppCollectionOptions) => demoStoreApi.collection(moduleUri, path, options),
        native: () => {
          throw new Error('Direct native DWN handles are unavailable in demo mode.');
        },
      };
    },
    collection(moduleUri: string, path: string, options?: AppCollectionOptions): any {
      const { descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
      const key = JSON.stringify([moduleUri, path, options ?? {}]);
      const existing = collectionCache.get(key);
      if (existing) return existing;
      if (descriptor.parentPath) {
        const parents = new Map<string, StoreCollection<any>>();
        const family: StoreCollectionFamily<any> = Object.freeze({
          within(parentContextId: string) {
            const valid = createParent(descriptor, parentContextId)!;
            let col = parents.get(valid);
            if (!col) {
              col = makeDemoCollection(moduleUri, path, options, valid);
              parents.set(valid, col);
            }
            return col;
          },
        });
        collectionCache.set(key, family);
        return family;
      }
      const col = makeDemoCollection(moduleUri, path, options);
      collectionCache.set(key, col);
      return col;
    },
    children<T = Record<string, any>>(
      moduleUri: string,
      path: string,
      parentContextIds: readonly string[],
    ): ObservedCollectionStore<TypedMaterializedRecord<T>> {
      const { descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
      if (!descriptor.parentPath) throw new Error('This record does not have a parent.');
      const normalized = [
        ...new Set(parentContextIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)),
      ].sort();
      const key = JSON.stringify([moduleUri, path, normalized]);
      let cached = childrenCache.get(key);
      if (!cached) {
        const listeners = new Set<(snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void>();
        const compute = (): StoreCollectionState<TypedMaterializedRecord<T>> => {
          if (!connected) {
            return Object.freeze({
              status: 'idle',
              records: Object.freeze([]),
              hasMore: false,
              current: false,
              isLoadingMore: false,
            });
          }
          const rows = previewRows(fixtures, moduleUri, descriptor, undefined, normalized).records;
          return Object.freeze({
            status: 'ready',
            records: Object.freeze(rows.map(row => makeDemoMaterialized<T>(moduleUri, path, row))),
            hasMore: false,
            current: true,
            isLoadingMore: false,
          });
        };
        let snapshot = compute();
        const republish = () => {
          snapshot = compute();
          for (const fn of [...listeners]) fn(snapshot);
        };
        const unsubData = subscribeData(moduleUri, path, republish);
        const unsubConn = connection.subscribe(republish);
        cached = {
          getSnapshot: () => snapshot,
          subscribe(listener: (snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void) {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
          retain() {
            return () => {};
          },
          async ready() {
            return snapshot as any;
          },
          async retry() {
            republish();
          },
          async refresh() {
            republish();
            return snapshot as any;
          },
          async loadMore() {},
          async close() {
            unsubData();
            unsubConn();
            listeners.clear();
          },
        };
        childrenCache.set(key, cached);
      }
      return cached as ObservedCollectionStore<TypedMaterializedRecord<T>>;
    },
    files: {
      async acquire(ref: FileMediaRef): Promise<AcquiredFileMedia | undefined> {
        if (!boot.manifest.bindings.some(b => b.module === FILES_PROTOCOL_URI)) {
          throw new Error('This app has not requested files permission.');
        }
        if (!ref?.recordId) return undefined;
        const row = (fixtures[`${FILES_PROTOCOL_URI}#file`] ?? []).find(item => item.id === ref.recordId);
        const mimeType = String(row?.data?.mediaType || 'image/png')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const filename = String(row?.data?.name || 'sample-attachment.png');
        const isInlineImage = isSafeInlineImageMime(mimeType);
        // Tiny valid 1x1 PNG bytes for safe raster image preview in demo mode.
        const png1x1 = new Uint8Array([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
          0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
          0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
          0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ]);
        const safeBlob = isInlineImage
          ? new Blob([png1x1], { type: mimeType })
          : new Blob([new TextEncoder().encode(`Sample file: ${filename}`)], { type: 'application/octet-stream' });
        const lease = blobUrlPool.acquire(safeBlob);
        return {
          url: lease.url,
          filename,
          mimeType,
          isInlineImage,
          release: () => lease.release(),
        };
      },
    },
  };

  return {
    manifest: { modules: [] } as any,
    connection,
    subscribe(listener) {
      appListeners.add(listener);
      return () => {
        appListeners.delete(listener);
      };
    },
    store(definition: any): any {
      if (definition === AppStore) return demoStoreApi;
      throw new TypeError('Application.store: unknown store definition in demo runtime.');
    },
    async initialize() {
      return connSnapshot;
    },
    async dispose() {
      await connection.dispose();
      appListeners.clear();
      connListeners.clear();
      dataListeners.clear();
    },
  };
}
