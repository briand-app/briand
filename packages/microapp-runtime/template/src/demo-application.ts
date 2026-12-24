import type {
  ApplicationRuntime,
  ConnectionSnapshot,
  ConnectionStore,
  StoreCollection,
  StoreCollectionState,
  StoreCommand,
  StoreCommandState,
  TypedMaterializedRecord,
} from '@enbox/browser';
import { normalizeRecordForSchema } from './record-normalize';
import {
  AppStore,
  createObservedCollection,
  EMPTY_COLLECTION_STATE,
  FILES_PROTOCOL_URI,
  isSafeInlineImageMime,
  setBootData,
  validateRecordData,
  type AppBootData,
  type AppCollectionOptions,
  type PreviewFixtures,
  type PreviewRow,
} from './runtime';
import { createAppStoreApi } from './runtime-store';

const BASE32_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';
// Tiny valid 1x1 PNG bytes for safe raster image preview in demo mode.
const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
  0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Generate a valid random base32lower CIDv1 (dag-cbor + sha2-256, `bafyrei...`) for demo mutations. */
function randomRecordCid(): string {
  const bytes = new Uint8Array(36);
  bytes.set([0x01, 0x71, 0x12, 0x20]);
  crypto.getRandomValues(bytes.subarray(4));
  let [bits, value, out] = [0, 0, 'b'];
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_LOWER[(value >>> bits) & 31];
    }
  }
  return bits > 0 ? out + BASE32_LOWER[(value << (5 - bits)) & 31] : out;
}

function makeDemoMaterialized<T>(moduleUri: string, path: string, row: PreviewRow): TypedMaterializedRecord<T> {
  const record: any = {
    id: row.id,
    contextId: row.contextId ?? row.id,
    parentId: row.parentContextId?.split('/').at(-1),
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

function filterAndSortRows(rows: PreviewRow[], options?: AppCollectionOptions): PreviewRow[] {
  const dc = options?.filter?.dateCreated;
  let next = [...rows];
  if (dc && typeof dc === 'object') {
    if (typeof dc.from === 'string') next = next.filter(r => r.createdAt >= dc.from);
    if (typeof dc.to === 'string') next = next.filter(r => r.createdAt <= dc.to);
  }
  if (options?.dateSort === 'createdAscending') next.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  else if (options?.dateSort === 'createdDescending') next.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return next;
}

function createDemoCommand<Input, Output>(runImpl: (input: Input) => Promise<Output>): StoreCommand<Input, Output> {
  const listeners = new Set<(snapshot: StoreCommandState<Input>) => void>();
  const pending: Input[] = [];
  let error: Error | undefined;
  let state: StoreCommandState<Input> = Object.freeze({ pendingCount: 0, pendingInputs: Object.freeze([]), error });
  const publish = () => {
    state = Object.freeze({ pendingCount: pending.length, pendingInputs: Object.freeze([...pending]), error });
    for (const fn of [...listeners]) fn(state);
  };
  return {
    getSnapshot: () => state,
    subscribe: fn => (listeners.add(fn), () => void listeners.delete(fn)),
    reset: () => ((error = undefined), publish()),
    isCurrent: () => true,
    async run(input) {
      pending.push(input);
      error = undefined;
      publish();
      try {
        return await runImpl(input);
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err ?? 'Operation failed.'));
        throw error;
      } finally {
        const i = pending.indexOf(input);
        if (i >= 0) pending.splice(i, 1);
        publish();
      }
    },
  };
}

/**
 * Fixture-backed `ApplicationRuntime` for `?demo=1` (and `?demo=1&splash=1`) previews.
 * Implements the `@enbox/browser` + `@enbox/react` `ApplicationRuntime` contract via shared `createAppStoreApi`.
 */
export function createDemoApplication(boot: AppBootData): ApplicationRuntime {
  setBootData(boot);
  const fixtures: PreviewFixtures = structuredClone(boot.fixtures ?? {});
  const appListeners = new Set<() => void>();
  const connListeners = new Set<(snapshot: ConnectionSnapshot) => void>();
  const dataListeners = new Map<string, Set<() => void>>();
  const disposeCallbacks = new Set<() => void>();
  const demoAbort = new AbortController();
  let stateVersion = 0;

  const notifyData = (key: string) => {
    stateVersion += 1;
    for (const fn of [...(dataListeners.get(key) ?? [])]) fn();
  };

  let connected = !boot.demoSplash;
  const makeSnapshot = (): ConnectionSnapshot =>
    Object.freeze(
      (connected
        ? {
            phase: 'connected',
            enbox: { connectedDid: 'did:jwk:demo-preview' },
            session: { did: 'did:jwk:demo-preview', identity: { name: 'Demo Preview' }, signal: demoAbort.signal },
            sync: { state: 'idle', connectivity: 'online' },
          }
        : { phase: 'disconnected' }) as unknown as ConnectionSnapshot,
    );

  let connSnapshot = makeSnapshot();
  const setConnected = async (next: boolean) => {
    connected = next;
    stateVersion += 1;
    connSnapshot = makeSnapshot();
    for (const fn of [...connListeners]) fn(connSnapshot);
    for (const fn of [...appListeners]) fn();
    return connSnapshot;
  };

  const connection: ConnectionStore = {
    getSnapshot: () => connSnapshot,
    subscribe: (fn: (s: ConnectionSnapshot) => void) => (connListeners.add(fn), () => void connListeners.delete(fn)),
    initialize: async () => connSnapshot,
    connect: () => setConnected(true),
    connectVault: () => setConnected(true),
    disconnect: () => setConnected(false),
    refresh: () => setConnected(true),
    refreshDwnEndpoints: async () => connSnapshot,
    retryRemote: async () => connSnapshot,
    async dispose() {
      demoAbort.abort();
      for (const fn of disposeCallbacks) fn();
      disposeCallbacks.clear();
    },
  } as unknown as ConnectionStore;

  const watchKey = (key: string) => (republish: () => void) => {
    let set = dataListeners.get(key);
    if (!set) dataListeners.set(key, (set = new Set()));
    set.add(republish);
    const unsubConn = connection.subscribe(republish);
    return () => {
      set.delete(republish);
      if (set.size === 0) dataListeners.delete(key);
      unsubConn();
    };
  };

  const demoStoreApi = createAppStoreApi(boot, {
    demo: true,
    onDispose: fn => void disposeCallbacks.add(fn),
    assertParentExists(moduleUri, descriptor, within) {
      if (
        descriptor.parentPath &&
        !fixtures[`${descriptor.parentModule ?? moduleUri}#${descriptor.parentPath}`]?.some(r => r.contextId === within)
      ) {
        throw new Error('The parent record is unavailable.');
      }
    },
    createCollectionFactory({ moduleUri, path, bundle, descriptor, options }) {
      const schema = descriptor.schemaUri ? bundle.schemas[descriptor.schemaUri] : undefined;
      const pageLimit = Math.max(1, options?.pagination?.limit ?? 20);
      const bucketKey = `${moduleUri}#${path}`;
      const normalizeAndValidate = (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid record fields.');
        const normalized = normalizeRecordForSchema(raw as Record<string, unknown>, schema, bundle.schemas);
        if (schema) validateRecordData(moduleUri, path, normalized);
        return normalized;
      };

      return (within?: string): StoreCollection<any> => {
        let visibleLimit = options?.loadAll ? Number.MAX_SAFE_INTEGER : pageLimit;
        const assertWithin = (row: PreviewRow) => {
          if (within !== undefined && row.parentContextId !== within) {
            throw new Error(`Store collection: record '${row.id}' belongs to another parent context.`);
          }
        };

        const create = createDemoCommand<any, any>(async inputData => {
          const normalized = normalizeAndValidate(inputData);
          const now = new Date().toISOString();
          const id = randomRecordCid();
          const row: PreviewRow = {
            id,
            data: structuredClone(normalized),
            dataCid: randomRecordCid(),
            contextId: within ? `${within}/${id}` : id,
            parentContextId: within,
            createdAt: now,
            updatedAt: now,
          };
          (fixtures[bucketKey] ??= []).push(row);
          notifyData(bucketKey);
          return makeDemoMaterialized(moduleUri, path, row).record;
        });

        const patch = createDemoCommand<Readonly<{ id: string; patch: any }>, any>(async ({ id, patch: input }) => {
          const rows = fixtures[bucketKey] ?? [];
          const idx = rows.findIndex(r => r.id === id);
          if (idx < 0) throw new Error('Record not found.');
          const existing = rows[idx];
          assertWithin(existing);
          const resolved = typeof input === 'function' ? await input(structuredClone(existing.data)) : input;
          if (resolved === undefined) return makeDemoMaterialized(moduleUri, path, existing).record;
          if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
            throw new Error('Invalid record fields.');
          }
          const merged: Record<string, unknown> = { ...existing.data };
          for (const [k, v] of Object.entries(resolved as Record<string, unknown>)) {
            if (v === undefined) delete merged[k];
            else merged[k] = v;
          }
          const normalized = normalizeAndValidate(merged);
          const updated: PreviewRow = {
            ...existing,
            data: structuredClone(normalized),
            dataCid: randomRecordCid(),
            updatedAt: new Date().toISOString(),
          };
          rows[idx] = updated;
          notifyData(bucketKey);
          return makeDemoMaterialized(moduleUri, path, updated).record;
        });

        const del = createDemoCommand<string, void>(async id => {
          const rows = fixtures[bucketKey] ?? [];
          const idx = rows.findIndex(r => r.id === id);
          if (idx < 0) return;
          assertWithin(rows[idx]);
          rows.splice(idx, 1);
          notifyData(bucketKey);
        });

        return createObservedCollection<
          TypedMaterializedRecord<any>,
          Pick<StoreCollection<any>, 'create' | 'patch' | 'delete'>
        >({
          getVersion: () => stateVersion,
          computeSnapshot: (): StoreCollectionState<TypedMaterializedRecord<any>> => {
            if (!connected) return EMPTY_COLLECTION_STATE;
            const filtered = filterAndSortRows(
              (fixtures[bucketKey] ?? []).filter(row => row.parentContextId === within),
              options,
            );
            const sliced = filtered.slice(0, visibleLimit);
            return Object.freeze({
              status: 'ready' as const,
              records: Object.freeze(sliced.map(row => makeDemoMaterialized(moduleUri, path, row))),
              hasMore: sliced.length < filtered.length,
              current: true as const,
              isLoadingMore: false as const,
            });
          },
          watch: watchKey(bucketKey),
          onLoadMore: republish => {
            visibleLimit += pageLimit;
            republish();
          },
          commands: () => ({ create, patch, delete: del }),
        });
      };
    },
    createChildren(moduleUri, path, _descriptor, parentContextIds, onIdle) {
      const key = `${moduleUri}#${path}`;
      const allowed = new Set(parentContextIds);
      return createObservedCollection<TypedMaterializedRecord<any>>({
        getVersion: () => stateVersion,
        computeSnapshot: (): StoreCollectionState<TypedMaterializedRecord<any>> => {
          if (!connected) return EMPTY_COLLECTION_STATE;
          const rows = allowed.size
            ? (fixtures[key] ?? []).filter(r => r.parentContextId !== undefined && allowed.has(r.parentContextId))
            : [];
          return Object.freeze({
            status: 'ready',
            records: Object.freeze(rows.map(r => makeDemoMaterialized(moduleUri, path, r))),
            hasMore: false,
            current: true,
            isLoadingMore: false,
          });
        },
        watch: watchKey(key),
        onIdle,
      });
    },
    async loadFile(ref) {
      const row = (fixtures[`${FILES_PROTOCOL_URI}#file`] ?? []).find(item => item.id === ref.recordId);
      const mimeType = String(row?.data?.mediaType || 'image/png');
      const filename = String(row?.data?.name || 'sample-attachment.png');
      const blob = isSafeInlineImageMime(mimeType)
        ? new Blob([PNG_1X1], { type: mimeType })
        : new Blob([new TextEncoder().encode(`Sample file: ${filename}`)], { type: 'application/octet-stream' });
      return { blob, filename, mimeType };
    },
  });

  return {
    manifest: { modules: [] } as any,
    connection,
    subscribe: fn => (appListeners.add(fn), () => void appListeners.delete(fn)),
    store(definition: any): any {
      if (definition === AppStore) return demoStoreApi;
      throw new TypeError('Application.store: unknown store definition in demo runtime.');
    },
    initialize: async () => connSnapshot,
    async dispose() {
      await connection.dispose();
      appListeners.clear();
      connListeners.clear();
      dataListeners.clear();
    },
  };
}
