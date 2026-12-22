import { useCallback, useEffect, useState } from 'react';
import {
  BrowserConnectHandler,
  BrowserStorage,
  createApplication,
  createBlobUrlPool,
  defineModule,
  defineStore,
  type ApplicationRuntime,
  type BlobUrlPool,
  type ModuleStore,
  type ObservedStore,
  type RecordCodec,
  type RecordViewState,
  type StoreCollection,
  type StoreCollectionFamily,
  type StoreCollectionState,
  type StoreCommand,
  type TypedMaterializedRecord,
  type TypedModule,
} from '@enbox/browser';
import { useEnboxConnection, useFeature } from '@enbox/react';
import { normalizeRecordForSchema, prepareForwardCompatiblePatch, validateBriandRefs } from './record-normalize';
import { createParent, type PreviewFixtures } from './preview-records';
export { parseCsv, parseRss } from './data-parsers';

export type AppPermission = 'read' | 'write' | 'delete';
export interface AppBinding {
  module: string;
  fingerprint: string;
  paths: string[];
  permissions: AppPermission[];
}
export interface AppDataSourceParam {
  module: string;
  path: string;
  field: string;
  sample: string;
}
export interface AppDataSource {
  id: string;
  label: string;
  url: string;
  format: 'json' | 'text';
  corsDirect?: boolean;
  parameters?: Record<string, AppDataSourceParam>;
  sampleData?: unknown;
  requiresConsent?: boolean;
}
export interface AppManifest {
  schemaVersion: 1;
  appId: string;
  name: string;
  description: string;
  runtimeVersion: number;
  bindings: AppBinding[];
  dataSources: AppDataSource[];
  cache?: { module: string; path: 'cache' };
  services?: { dataSources: string; sourceToken: string };
}
export interface AppPathDescriptor {
  path: string;
  schemaUri?: string;
  immutable: boolean;
  encrypted: boolean;
  parentPath?: string;
  parentModule?: string;
  rules?: Record<string, any>;
}
export interface AppModuleBundle {
  id: string;
  label: string;
  definition: any;
  schemas: Record<string, any>;
  storage?: string;
  paths: AppPathDescriptor[];
}
export interface AppBootData {
  manifest: AppManifest;
  modules: AppModuleBundle[];
  fixtures: PreviewFixtures;
  demo: boolean;
  demoSplash: boolean;
}

export interface SourceResult<T = unknown> {
  data: T;
  fetchedAt: string;
  sourceUrl: string;
  stale?: boolean;
  demo?: boolean;
}

export interface FileMediaRef {
  recordId: string;
  moduleUri?: string;
  modulePath?: string;
  contextId?: string;
}

export interface AcquiredFileMedia {
  url: string;
  filename: string;
  mimeType: string;
  isInlineImage: boolean;
  release: () => void;
}

export interface FileMediaState {
  url?: string;
  filename?: string;
  mimeType?: string;
  isInlineImage: boolean;
  loading: boolean;
  error?: string;
}

export interface AppCollectionOptions {
  filter?: Record<string, any>;
  dateSort?: any;
  pagination?: { limit: number };
  loadAll?: boolean;
}

export type AppRecord<T = Record<string, any>> = TypedMaterializedRecord<T>;

export type ObservedCollectionStore<Item> = ObservedStore<RecordViewState<Item>> & {
  getSnapshot(): StoreCollectionState<Item>;
  refresh(): Promise<any>;
  loadMore(): Promise<void>;
};

export interface AppStoreApi {
  readonly manifest: AppManifest;
  readonly demo: boolean;
  /** Resolve the underlying Enbox ModuleStore for a declared module URI. */
  module(moduleUri: string): ModuleStore<any>;
  /**
   * Resolve a reactive StoreCollection (for root paths) or StoreCollectionFamily (for nested paths;
   * call `.within(parentContextId)` to get a StoreCollection). Pass the resulting collection to
   * `@enbox/react`'s `useStore(collection)`.
   */
  collection<Path extends string, T = Record<string, any>>(
    moduleUri: string,
    path: Path,
    options?: AppCollectionOptions,
  ): Path extends `${string}/${string}` ? StoreCollectionFamily<T> : StoreCollection<T>;
  /**
   * Observe child records across multiple parent context IDs (batched in chunks of 50 parentIds
   * to avoid N+1 DWN query storms). Pass directly to `@enbox/react`'s `useStore(store)`.
   */
  children<T = Record<string, any>>(
    moduleUri: string,
    path: string,
    parentContextIds: readonly string[],
  ): ObservedCollectionStore<TypedMaterializedRecord<T>>;
  /**
   * Safe `files/v1` binary reader backed by `@enbox/browser`'s `BlobUrlPool`.
   * Only safe raster images (`png`, `jpeg`, `webp`, `gif`) return `isInlineImage: true`;
   * PDFs, SVGs, HTML, and all other files return download-only `application/octet-stream` Blob URLs.
   */
  files: {
    acquire(ref: FileMediaRef): Promise<AcquiredFileMedia | undefined>;
  };
}

export const FILES_PROTOCOL_URI = 'https://enbox.id/modules/files/v1';

/** Only safe raster images may be rendered inline in `<img>`. SVGs, HTML, PDFs, etc. are download-only. */
export const SAFE_INLINE_IMAGE_MIMES = new Set<string>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function isSafeInlineImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  return SAFE_INLINE_IMAGE_MIMES.has(mimeType.split(';')[0].trim().toLowerCase());
}

/** Frozen idle fallback state for nullable `@enbox/react` `useStore(collection, { fallback: EMPTY_COLLECTION_STATE })` calls. */
export const EMPTY_COLLECTION_STATE: StoreCollectionState<never> = Object.freeze({
  status: 'idle' as const,
  records: Object.freeze([]) as readonly never[],
  hasMore: false as const,
  current: false as const,
  isLoadingMore: false as const,
});

/** Extract direct parentContextId from any materialized record handle. */
export function recordParentContextId(
  item: { record?: { contextId?: string; parentId?: string }; contextId?: string; parentId?: string } | undefined,
): string | undefined {
  if (!item) return undefined;
  const rec = item.record ?? item;
  if (!rec.parentId || !rec.contextId) return undefined;
  const idx = rec.contextId.lastIndexOf('/');
  return idx > 0 ? rec.contextId.slice(0, idx) : undefined;
}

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
const sourceLinks = new Map<string, Set<string>>();

export function setBootData(boot: AppBootData): void {
  activeBoot = boot;
  sourceLinks.clear();
}

export function getBootData(): AppBootData {
  return activeBoot;
}

export function setActiveEnboxGetter(getter: (() => any) | undefined): void {
  activeEnboxGetter = getter;
}

export function isDemoMode(): boolean {
  return activeBoot.demo;
}

export function externalHostsOf(manifest: AppManifest): string[] {
  const hosts = new Set<string>();
  for (const source of manifest.dataSources ?? []) {
    try {
      hosts.add(new URL(source.url.replace(/\{[^}]+\}/g, 'example')).hostname);
    } catch {
      /* ignore malformed */
    }
  }
  return [...hosts];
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

const hexDigest = async (value: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))]
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

const canonicalValue = (value: any): any =>
  Array.isArray(value)
    ? value.map(canonicalValue)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, canonicalValue(value[key])]),
        )
      : value;

const orderedBySchema = (schema: any, value: any): any =>
  Array.isArray(value)
    ? value.map(item => orderedBySchema(schema?.items, item))
    : value && typeof value === 'object' && schema?.properties
      ? Object.fromEntries(
          Object.entries(schema.properties)
            .filter(([key]) => Object.hasOwn(value, key))
            .map(([key, child]) => [key, orderedBySchema(child, value[key])]),
        )
      : value;

/** Run the compiled standalone Ajv validator in its dedicated Web Worker. */
export async function validateRecordWithWorker(moduleUri: string, path: string, data: unknown): Promise<void> {
  const customValidatorUrl = (globalThis as { __BRIAND_VALIDATOR_URL__?: string }).__BRIAND_VALIDATOR_URL__;
  const validator = new Worker(customValidatorUrl || new URL('./validator.js', location.href));
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        validator.terminate();
        reject(new Error('Record validation timed out.'));
      }, 1500);
      validator.onmessage = event => {
        clearTimeout(timeout);
        event.data?.valid
          ? resolve()
          : reject(new Error(event.data?.errors?.join('; ') || 'The record does not match its module.'));
      };
      validator.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('Record validation failed.'));
      };
      validator.postMessage({ module: moduleUri, path, data });
    });
  } finally {
    validator.terminate();
  }
}

export function resolveDeclaredBinding(
  boot: AppBootData,
  moduleUri: string,
  path: string,
  requiredPermission: AppPermission = 'read',
): { binding: AppBinding; bundle: AppModuleBundle; descriptor: AppPathDescriptor } {
  const binding = boot.manifest.bindings.find(item => item.module === moduleUri && item.paths.includes(path));
  const bundle = boot.modules.find(item => item.definition.module === moduleUri);
  const descriptor = bundle?.paths.find(item => item.path === path);
  if (!binding || !bundle || !descriptor) {
    throw new Error('This app has not requested that data permission.');
  }
  if (requiredPermission !== 'read' && !binding.permissions.includes(requiredPermission)) {
    throw new Error(`This app has not requested ${requiredPermission} permission for this collection.`);
  }
  return { binding, bundle, descriptor };
}

function isSingletonPath(bundle: AppModuleBundle, path: string): boolean {
  const segments = path.split('/');
  let node = bundle.definition?.structure;
  for (const seg of segments) {
    if (!node || typeof node !== 'object') return false;
    node = node[seg];
  }
  return Boolean(node && typeof node === 'object' && node.$recordLimit?.max === 1);
}

// Track the last decoded snapshot per recordId so forward-compatible `patch` preserves
// untouched unknown fields added by newer additive in-place module upgrades.
const decodedSnapshots = new Map<string, Record<string, unknown>>();
const snapshotCacheKey = (moduleUri: string, path: string, recordId: string) => `${moduleUri}#${path}#${recordId}`;

function buildTypedModulesMap(boot: AppBootData, getEnbox: () => any): Map<string, TypedModule<any, any>> {
  const built = new Map<string, TypedModule<any, any>>();

  const buildOne = (bundle: AppModuleBundle, visiting = new Set<string>()): TypedModule<any, any> => {
    const uri = bundle.definition.module as string;
    const cached = built.get(uri);
    if (cached) return cached;
    if (visiting.has(uri)) throw new Error('Invalid module dependencies.');
    const nextVisiting = new Set(visiting).add(uri);

    const dependencies: Record<string, TypedModule<any, any>> = {};
    for (const [alias, depUri] of Object.entries<string>(bundle.definition.uses ?? {})) {
      const depBundle = boot.modules.find(item => item.definition.module === depUri);
      if (!depBundle) throw new Error('A required module is missing.');
      dependencies[alias] = buildOne(depBundle, nextVisiting);
    }

    const codecs: Record<string, RecordCodec<any>> = {};
    for (const [typeName, typeDef] of Object.entries<any>(bundle.definition.types ?? {})) {
      const formats: string[] = Array.isArray(typeDef?.dataFormats) ? typeDef.dataFormats : ['application/json'];
      if (formats.includes('application/json')) {
        codecs[typeName] = {
          async encode(value: unknown, context) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw new Error('Invalid record fields.');
            }
            const rawObj = value as Record<string, unknown>;
            if (JSON.stringify(rawObj).length > 65_536) {
              throw new Error('Invalid record fields.');
            }
            const modulePath = context?.modulePath ?? typeName;
            const descriptor = bundle.paths.find(p => p.path === modulePath);
            const schemaUri = context?.schema ?? descriptor?.schemaUri ?? typeDef?.schema;
            const schema = schemaUri ? bundle.schemas[schemaUri] : undefined;

            let toValidate: Record<string, unknown>;
            let toWrite: Record<string, unknown>;
            if (context?.recordId) {
              const prior = decodedSnapshots.get(snapshotCacheKey(uri, modulePath, context.recordId)) ?? {};
              const prepared = prepareForwardCompatiblePatch(prior, rawObj, schema, bundle.schemas, {
                mode: 'replace',
              });
              toValidate = prepared.toValidate;
              toWrite = prepared.toWrite;
            } else {
              toValidate = normalizeRecordForSchema(rawObj, schema, bundle.schemas);
              toWrite = toValidate;
            }

            const hasSchemaBinding = boot.manifest.bindings.some(
              b => b.module === uri && b.paths.includes(modulePath) && b.permissions.includes('write'),
            );
            if (schema && hasSchemaBinding) {
              await validateRecordWithWorker(uri, modulePath, toValidate);
            }

            if (schema) {
              const enbox = getEnbox();
              await validateBriandRefs(
                toWrite,
                schema,
                async (targetType, targetField) => {
                  const found = new Set<string>();
                  if (!enbox) return found;
                  let cursor: any;
                  do {
                    const page = await enbox.dwn.records.query({
                      filter: { module: uri, modulePath: targetType },
                      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
                    });
                    if (page.status.code !== 200) break;
                    for (const rec of page.records) {
                      const recData = await rec.data.json().catch(() => undefined);
                      const v =
                        recData && typeof recData === 'object'
                          ? (recData as Record<string, unknown>)[targetField]
                          : undefined;
                      if (typeof v === 'string' && v.trim()) found.add(v);
                    }
                    cursor = page.cursor;
                  } while (cursor);
                  return found;
                },
                bundle.schemas,
                modulePath,
              );
            }

            let payload: unknown = toWrite;
            if (bundle.storage === 'broker-catalog-v1') {
              const inner = orderedBySchema(schema, toWrite);
              payload = {
                schemaVersion: 1,
                importId: crypto.randomUUID().replace(/-/g, ''),
                inputDigest: await hexDigest(bundle.id + '\0' + JSON.stringify(inner)),
                data: inner,
              };
            }
            return {
              data: new Blob([JSON.stringify(payload)], { type: 'application/json' }),
              dataFormat: 'application/json',
            };
          },
          async decode(data, _dataFormat, context) {
            let parsed = await data.json();
            const modulePath = context?.modulePath ?? typeName;
            const descriptor = bundle.paths.find(p => p.path === modulePath);
            const schemaUri = context?.schema ?? descriptor?.schemaUri ?? typeDef?.schema;
            const schema = schemaUri ? bundle.schemas[schemaUri] : undefined;
            if (bundle.storage === 'broker-catalog-v1') {
              if (
                !parsed ||
                typeof parsed !== 'object' ||
                (parsed as any).schemaVersion !== 1 ||
                (parsed as any).inputDigest !==
                  (await hexDigest(bundle.id + '\0' + JSON.stringify(orderedBySchema(schema, (parsed as any).data))))
              ) {
                throw new Error('A saved record failed integrity validation.');
              }
              parsed = (parsed as any).data;
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new Error('A saved record has an unsupported format.');
            }
            if (context?.recordId) {
              decodedSnapshots.set(
                snapshotCacheKey(uri, modulePath, context.recordId),
                structuredClone(parsed as Record<string, unknown>),
              );
            }
            return parsed;
          },
        };
      } else if (formats.includes('text/plain')) {
        codecs[typeName] = {
          encode: (value: unknown) => ({
            data: new Blob([String(value ?? '')], { type: 'text/plain' }),
            dataFormat: 'text/plain',
          }),
          decode: async data => data.text(),
        };
      } else {
        const format = formats[0] ?? 'application/octet-stream';
        codecs[typeName] = {
          encode: (value: unknown) => ({
            data: value instanceof Blob ? value : new Blob([value as BlobPart], { type: format }),
            dataFormat: format,
          }),
          decode: async data => data.blob(),
        };
      }
    }

    const result = defineModule({
      definition: bundle.definition,
      codecs,
      ...(Object.keys(dependencies).length ? { dependencies } : {}),
    } as any);
    built.set(uri, result);
    return result;
  };

  for (const bundle of boot.modules) {
    buildOne(bundle);
  }
  return built;
}

function wrapCommandGuard<Input, Output>(
  command: StoreCommand<Input, Output>,
  guard: (input: Input) => void,
): StoreCommand<Input, Output> {
  return {
    getSnapshot: () => command.getSnapshot(),
    subscribe: listener => command.subscribe(listener),
    reset: () => command.reset(),
    isCurrent: () => command.isCurrent(),
    run: async (input: Input) => {
      guard(input);
      return command.run(input);
    },
  };
}

function wrapCollectionWithPermissions<T>(
  raw: StoreCollection<T>,
  binding: AppBinding,
  descriptor: AppPathDescriptor,
  enboxGetter: () => any,
  moduleUri: string,
  within?: string,
): StoreCollection<T> {
  const canWrite = binding.permissions.includes('write');
  const canDelete = binding.permissions.includes('delete');
  const guardedCreate = wrapCommandGuard(raw.create, () => {
    if (!canWrite) throw new Error('This app has not requested write permission for this collection.');
    if (descriptor.parentPath) {
      createParent(descriptor, within);
    }
  });
  const guardedPatch = wrapCommandGuard(raw.patch, () => {
    if (!canWrite) throw new Error('This app has not requested write permission for this collection.');
    if (descriptor.immutable) throw new Error('This record cannot be edited.');
  });
  const guardedDelete = wrapCommandGuard(raw.delete, () => {
    if (!canDelete) throw new Error('This app has not requested delete permission for this collection.');
  });
  const runCreateWithParentCheck: StoreCommand<T, any> = {
    ...guardedCreate,
    run: async (data: T) => {
      if (!canWrite) throw new Error('This app has not requested write permission for this collection.');
      if (descriptor.parentPath && within) {
        const parentModule = descriptor.parentModule ?? moduleUri;
        const current = enboxGetter();
        const parentId = within.split('/').at(-1);
        const parentRead = await current.dwn.records.read({
          filter: { module: parentModule, modulePath: descriptor.parentPath, recordId: parentId },
        });
        if (
          parentRead.status.code !== 200 ||
          parentRead.record?.contextId !== within ||
          parentRead.record.module !== parentModule ||
          parentRead.record.modulePath !== descriptor.parentPath
        ) {
          throw new Error('The parent record is unavailable.');
        }
      }
      return raw.create.run(data);
    },
  };
  return Object.assign(Object.create(Object.getPrototypeOf(raw)), raw, {
    create: runCreateWithParentCheck,
    patch: guardedPatch,
    delete: guardedDelete,
  });
}

const PARENT_BATCH_SIZE = 50;

function createMultiParentCollection<T>(
  context: any,
  moduleStore: ModuleStore<any>,
  moduleUri: string,
  path: string,
  descriptor: AppPathDescriptor,
  parentContextIds: readonly string[],
): ObservedCollectionStore<TypedMaterializedRecord<T>> {
  const validatedParents = [...new Set(parentContextIds.filter(Boolean).map(p => createParent(descriptor, p)!))].sort();
  const listeners = new Set<(snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void>();
  let snapshot: StoreCollectionState<TypedMaterializedRecord<T>> =
    validatedParents.length === 0
      ? Object.freeze({
          status: 'ready' as const,
          records: Object.freeze([]),
          hasMore: false as const,
          current: true as const,
          isLoadingMore: false as const,
        })
      : EMPTY_COLLECTION_STATE;
  let active = false;
  let seq = 0;
  let subCleanup: (() => void) | undefined;
  let closed = false;

  const publish = (next: StoreCollectionState<TypedMaterializedRecord<T>>) => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const load = async (silent = false): Promise<any> => {
    if (closed) return snapshot;
    if (validatedParents.length === 0) {
      publish({ status: 'ready', records: Object.freeze([]), hasMore: false, current: true, isLoadingMore: false });
      return snapshot;
    }
    const call = ++seq;
    if (!silent || snapshot.status === 'idle') {
      publish({
        status: 'loading',
        records: snapshot.records,
        hasMore: false,
        current: false,
        isLoadingMore: false,
      });
    }
    try {
      const typed = moduleStore.native();
      const allowedParents = new Set(validatedParents);
      const directParentIds = [...new Set(validatedParents.map(ctx => ctx.split('/').at(-1)!))];
      const collected: TypedMaterializedRecord<T>[] = [];
      for (let i = 0; i < directParentIds.length; i += PARENT_BATCH_SIZE) {
        const chunk = directParentIds.slice(i, i + PARENT_BATCH_SIZE);
        let cursor: any;
        do {
          const page = await typed.dwn.records.query({
            filter: { module: moduleUri, modulePath: path, parentId: chunk.length === 1 ? chunk[0] : chunk },
            pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
          });
          if (page.status.code !== 200) throw new Error('Could not query child records.');
          for (const rec of page.records) {
            const pCtx =
              rec.parentId && rec.contextId ? rec.contextId.slice(0, rec.contextId.lastIndexOf('/')) : undefined;
            if (!pCtx || !allowedParents.has(pCtx)) continue;
            const value = (await rec.data.json()) as T;
            collected.push({ record: rec as any, value });
          }
          cursor = page.cursor;
          if (collected.length > 5000) throw new Error('This collection is too large for the app. Narrow its scope.');
        } while (cursor);
      }
      if (call !== seq || closed) return snapshot;
      publish({
        status: 'ready',
        records: Object.freeze(collected),
        hasMore: false,
        current: true,
        isLoadingMore: false,
      });
      return snapshot;
    } catch (err) {
      if (call !== seq || closed) return snapshot;
      const error = err instanceof Error ? err : new Error(String(err ?? 'Could not load records.'));
      if (silent && snapshot.status === 'ready') return snapshot;
      publish({
        status: 'error',
        records: Object.freeze([]),
        hasMore: false,
        current: false,
        error,
        isLoadingMore: false,
      });
      return snapshot;
    }
  };

  const start = () => {
    if (active || closed) return;
    active = true;
    void load(false);
    try {
      const typed = moduleStore.native();
      const ac = new AbortController();
      Promise.resolve(
        (typed.records as any).subscribe(path, { signal: ac.signal }, () => {
          void load(true);
        }),
      )
        .then((sub: any) => {
          const closeSub = () => {
            ac.abort();
            if (typeof sub === 'function') sub();
            else if (typeof sub?.close === 'function') void Promise.resolve(sub.close()).catch(() => {});
          };
          if (!active || closed) closeSub();
          else subCleanup = closeSub;
        })
        .catch(() => {});
    } catch {
      /* optional subscription */
    }
  };

  const stop = () => {
    active = false;
    subCleanup?.();
    subCleanup = undefined;
  };

  context.onClose(() => {
    closed = true;
    stop();
    listeners.clear();
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: (snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    retain() {
      const unsub = this.subscribe(() => {});
      return unsub;
    },
    async ready() {
      if (snapshot.status === 'ready') return snapshot as any;
      return load(false);
    },
    async retry() {
      await load(false);
    },
    async refresh() {
      return load(false);
    },
    async loadMore() {
      /* already loads bounded parent batch */
    },
    async close() {
      closed = true;
      stop();
    },
  };
}

function createSingletonCollection<T>(
  context: any,
  moduleStore: ModuleStore<any>,
  binding: AppBinding,
  path: string,
  descriptor: AppPathDescriptor,
  within?: string,
): StoreCollection<T> {
  const listeners = new Set<(snapshot: StoreCollectionState<TypedMaterializedRecord<T>>) => void>();
  let snapshot: StoreCollectionState<TypedMaterializedRecord<T>> = EMPTY_COLLECTION_STATE;
  let active = false;
  let closed = false;
  let seq = 0;

  const publish = (next: StoreCollectionState<TypedMaterializedRecord<T>>) => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const load = async (silent = false): Promise<any> => {
    if (closed) return snapshot;
    const call = ++seq;
    if (!silent || snapshot.status === 'idle') {
      publish({ status: 'loading', records: snapshot.records, hasMore: false, current: false, isLoadingMore: false });
    }
    try {
      const typed = moduleStore.native();
      const page = await (typed.records as any).query(path, {
        ...(within ? { within } : {}),
        materialize: true,
        pagination: { limit: 1 },
      });
      if (call !== seq || closed) return snapshot;
      publish({
        status: 'ready',
        records: Object.freeze([...page.records]),
        hasMore: false,
        current: true,
        isLoadingMore: false,
      });
      return snapshot;
    } catch (err) {
      if (call !== seq || closed) return snapshot;
      const error = err instanceof Error ? err : new Error(String(err ?? 'Could not load record.'));
      if (silent && snapshot.status === 'ready') return snapshot;
      publish({
        status: 'error',
        records: Object.freeze([]),
        hasMore: false,
        current: false,
        error,
        isLoadingMore: false,
      });
      return snapshot;
    }
  };

  const create = context.command(async (data: T) => {
    if (!binding.permissions.includes('write')) {
      throw new Error('This app has not requested write permission for this collection.');
    }
    const typed = moduleStore.native();
    const record = await (typed.records as any).set(path, { data, ...(within ? { within } : {}) });
    await load(true);
    return record;
  });

  const patch = context.command(async ({ id, patch: patchInput }: Readonly<{ id: string; patch: any }>) => {
    if (!binding.permissions.includes('write')) {
      throw new Error('This app has not requested write permission for this collection.');
    }
    if (descriptor.immutable) throw new Error('This record cannot be edited.');
    const typed = moduleStore.native();
    const record = await (typed.records as any).patch(path, id, patchInput);
    await load(true);
    return record;
  });

  const del = context.command(async (id: string) => {
    if (!binding.permissions.includes('delete')) {
      throw new Error('This app has not requested delete permission for this collection.');
    }
    const typed = moduleStore.native();
    await (typed.records as any).delete(path, { recordId: id, ...(within ? { within } : {}) });
    await load(true);
  });

  context.onClose(() => {
    closed = true;
    active = false;
    listeners.clear();
  });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      if (!active && listeners.size === 1) {
        active = true;
        void load(false);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) active = false;
      };
    },
    retain() {
      return this.subscribe(() => {});
    },
    async ready() {
      return snapshot.status === 'ready' ? (snapshot as any) : load(false);
    },
    async retry() {
      await load(false);
    },
    async refresh() {
      return load(false);
    },
    async loadMore() {},
    async close() {
      closed = true;
      active = false;
    },
    create,
    patch,
    delete: del,
  };
}

function createSafeFilesApi(getEnbox: () => any, pool: BlobUrlPool, manifest: AppManifest): AppStoreApi['files'] {
  const hasFilesPermission = manifest.bindings.some(b => b.module === FILES_PROTOCOL_URI);
  return {
    async acquire(ref: FileMediaRef): Promise<AcquiredFileMedia | undefined> {
      if (!hasFilesPermission) {
        throw new Error('This app has not requested files permission.');
      }
      if (!ref?.recordId) return undefined;
      const enbox = getEnbox();
      if (!enbox) throw new Error('Connect your wallet to load files.');
      const fileRead = await enbox.dwn.records.read({
        filter: { module: FILES_PROTOCOL_URI, modulePath: 'file', recordId: ref.recordId },
      });
      if (fileRead.status.code !== 200 || !fileRead.record) return undefined;
      const meta = (await fileRead.record.data.json().catch(() => ({}))) as {
        name?: string;
        mediaType?: string;
        currentContent?: { recordId?: string };
      };
      let contentRecord: any;
      if (meta.currentContent?.recordId) {
        const res = await enbox.dwn.records.read({
          filter: { module: FILES_PROTOCOL_URI, modulePath: 'file/content', recordId: meta.currentContent.recordId },
        });
        if (res.status.code === 200 && res.record) contentRecord = res.record;
      }
      if (!contentRecord && fileRead.record.contextId) {
        const q = await enbox.dwn.records.query({
          filter: { module: FILES_PROTOCOL_URI, modulePath: 'file/content', contextId: fileRead.record.contextId },
          pagination: { limit: 1 },
        });
        if (q.status.code === 200 && q.records.length) contentRecord = q.records[0];
      }
      if (!contentRecord) return undefined;
      const rawBlob: Blob = await contentRecord.data.blob();
      const mimeType = (meta.mediaType || rawBlob.type || 'application/octet-stream')
        .split(';')[0]
        .trim()
        .toLowerCase();
      const filename = meta.name?.trim() || `file-${ref.recordId.slice(0, 10)}`;
      const isInlineImage = isSafeInlineImageMime(mimeType);
      // Non-raster files (PDF, SVG, HTML, scripts, etc.) are forced to application/octet-stream so they can only be downloaded.
      const safeBlob = isInlineImage
        ? new Blob([rawBlob], { type: mimeType })
        : new Blob([rawBlob], { type: 'application/octet-stream' });
      const lease = pool.acquire(safeBlob);
      return {
        url: lease.url,
        filename,
        mimeType,
        isInlineImage,
        release: () => lease.release(),
      };
    },
  };
}

function buildAppStoreDefinition(boot: AppBootData, typedModules: Map<string, TypedModule<any, any>>) {
  const storeModules: Record<string, TypedModule<any, any>> = {};
  const keyByUri = new Map<string, string>();
  let idx = 0;
  for (const binding of boot.manifest.bindings) {
    const typed = typedModules.get(binding.module);
    if (!typed) continue;
    const key = `m${idx++}`;
    storeModules[key] = typed;
    keyByUri.set(binding.module, key);
  }

  return defineStore({
    modules: storeModules,
    create(context): AppStoreApi {
      const blobUrlPool = createBlobUrlPool();
      context.onClose(() => blobUrlPool.dispose());

      const collectionCache = new Map<string, any>();
      const childrenCache = new Map<string, ObservedCollectionStore<TypedMaterializedRecord<any>>>();

      const getModuleStore = (moduleUri: string): ModuleStore<any> => {
        const key = keyByUri.get(moduleUri);
        if (!key) throw new Error('This app has not requested that data permission.');
        return context.modules[key];
      };

      return {
        manifest: boot.manifest,
        demo: false,
        module: getModuleStore,
        collection(moduleUri: string, path: string, options?: AppCollectionOptions): any {
          const { binding, bundle, descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
          const modStore = getModuleStore(moduleUri);
          const cacheKey = JSON.stringify([moduleUri, path, options ?? {}]);
          const existing = collectionCache.get(cacheKey);
          if (existing) return existing;

          if (isSingletonPath(bundle, path)) {
            if (descriptor.parentPath) {
              const families = new Map<string, StoreCollection<any>>();
              const family: StoreCollectionFamily<any> = Object.freeze({
                within: (parentContextId: string) => {
                  const valid = createParent(descriptor, parentContextId)!;
                  let col = families.get(valid);
                  if (!col) {
                    col = createSingletonCollection(context, modStore, binding, path, descriptor, valid);
                    families.set(valid, col);
                  }
                  return col;
                },
              });
              collectionCache.set(cacheKey, family);
              return family;
            }
            const col = createSingletonCollection(context, modStore, binding, path, descriptor);
            collectionCache.set(cacheKey, col);
            return col;
          }

          const raw = (modStore as any).collection(path, options);
          if (descriptor.parentPath) {
            const familyRaw = raw as StoreCollectionFamily<any>;
            const wrappedParents = new Map<string, StoreCollection<any>>();
            const wrappedFamily: StoreCollectionFamily<any> = Object.freeze({
              within: (parentContextId: string) => {
                const valid = createParent(descriptor, parentContextId)!;
                let col = wrappedParents.get(valid);
                if (!col) {
                  col = wrapCollectionWithPermissions(
                    familyRaw.within(valid),
                    binding,
                    descriptor,
                    () => context.enbox(),
                    moduleUri,
                    valid,
                  );
                  wrappedParents.set(valid, col);
                }
                return col;
              },
            });
            collectionCache.set(cacheKey, wrappedFamily);
            return wrappedFamily;
          }

          const wrapped = wrapCollectionWithPermissions(
            raw as StoreCollection<any>,
            binding,
            descriptor,
            () => context.enbox(),
            moduleUri,
          );
          collectionCache.set(cacheKey, wrapped);
          return wrapped;
        },
        children<T = Record<string, any>>(
          moduleUri: string,
          path: string,
          parentContextIds: readonly string[],
        ): ObservedCollectionStore<TypedMaterializedRecord<T>> {
          const { descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
          if (!descriptor.parentPath) throw new Error('This record does not have a parent.');
          const normalizedIds = [
            ...new Set(parentContextIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)),
          ].sort();
          const key = JSON.stringify([moduleUri, path, normalizedIds]);
          let cached = childrenCache.get(key);
          if (!cached) {
            cached = createMultiParentCollection<T>(
              context,
              getModuleStore(moduleUri),
              moduleUri,
              path,
              descriptor,
              normalizedIds,
            );
            childrenCache.set(key, cached);
          }
          return cached as ObservedCollectionStore<TypedMaterializedRecord<T>>;
        },
        files: createSafeFilesApi(() => context.enbox(), blobUrlPool, boot.manifest),
      };
    },
  });
}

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

  if (boot.manifest.cache) {
    const cacheMod = liveTypedModules.get(boot.manifest.cache.module);
    if (cacheMod && !explicitModules.some(m => m.module === cacheMod)) {
      explicitModules.push({ module: cacheMod, permissions: ['read'] });
    }
  }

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
    connectHandler: {
      requestAccess: request =>
        wallet.requestAccess({
          ...request,
          permissionRequests: request.permissionRequests.map(item =>
            item.moduleDefinition.module === boot.manifest.cache?.module
              ? {
                  ...item,
                  permissionScopes: item.permissionScopes.map(scope =>
                    scope.interface === 'Records' ? { ...scope, modulePath: 'cache' } : scope,
                  ),
                }
              : item,
          ),
        }),
    },
  });

  setActiveEnboxGetter(() => application.connection.getSnapshot().enbox);
  return application;
}

/**
 * Read a declared manifest data source using hybrid Option C routing:
 * - In demo mode (`?demo=1`), returns the source's sampleData.
 * - If `source.corsDirect === true`, performs a plain direct browser `fetch()` with zero Briand proxy.
 * - Otherwise routes through Briand's signed capability proxy (`manifest.services.dataSources`),
 *   falling back to the encrypted DWN cache if offline or unavailable.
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
    const demoResult: SourceResult<T> = {
      data: (source.sampleData ?? null) as T,
      fetchedAt: '2026-01-02T12:00:00Z',
      sourceUrl: source.url,
      demo: true,
    };
    recordSourceLinks(source.id, demoResult.data);
    return demoResult;
  }

  const currentEnbox = activeEnboxGetter?.();
  if (Object.keys(source.parameters ?? {}).length && !currentEnbox) {
    throw new Error('Connect your wallet before using record fields in external lookups.');
  }

  let cached: SourceResult<T> | undefined;
  if (currentEnbox && manifest.cache) {
    try {
      const sourceHash = await hexDigest(
        JSON.stringify(canonicalValue({ url: source.url, format: source.format, parameters: source.parameters ?? {} })),
      );
      const cacheKey = await hexDigest(
        `${manifest.appId}:${source.id}:${await hexDigest(JSON.stringify(canonicalValue(parameters)))}:${sourceHash}`,
      );
      const response = await currentEnbox.dwn.records.query({
        filter: { module: manifest.cache.module, modulePath: manifest.cache.path, tags: { key: cacheKey } },
        pagination: { limit: 2 },
      });
      if (response.status.code === 200 && response.records.length === 1) {
        const value = (await response.records[0].data.json()) as any;
        if (
          value.appId === manifest.appId &&
          value.sourceId === source.id &&
          typeof value.sourceUrl === 'string' &&
          typeof value.fetchedAt === 'string' &&
          Number.isFinite(Date.parse(value.fetchedAt))
        ) {
          cached = { data: value.data as T, fetchedAt: value.fetchedAt, sourceUrl: value.sourceUrl, stale: true };
        }
      }
    } catch {
      /* Live public data remains available if no cache grant exists. */
    }
  }

  let result: SourceResult<T>;
  try {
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
      result = {
        data: (source.format === 'json' ? JSON.parse(text) : text) as T,
        fetchedAt: new Date().toISOString(),
        sourceUrl: url,
      };
    } else {
      const response = await fetch(manifest.services.dataSources, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: manifest.services.sourceToken, sourceId: source.id, parameters }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = await response.json();
      if (!response.ok) throw new Error((json as any).error || 'External data is temporarily unavailable.');
      result = json as SourceResult<T>;
    }
  } catch (error) {
    if (!cached) throw error;
    result = cached;
  }

  recordSourceLinks(source.id, result.data);
  return result;
}

function recordSourceLinks(sourceId: string, data: unknown): void {
  const links = new Set<string>();
  const collect = (value: unknown, depth = 0) => {
    if (depth > 20) return;
    if (typeof value === 'string') {
      for (const match of value.matchAll(/https:\/\/[^\s"'<>]+/g)) {
        try {
          const link = new URL(match[0].replace(/&amp;/g, '&').replace(/[\]),.;]+$/, ''));
          if (!link.username && !link.password) links.add(link.href);
        } catch {
          /* ignore */
        }
      }
    } else if (value && typeof value === 'object') {
      for (const child of Object.values(value)) collect(child, depth + 1);
    }
  };
  collect(data);
  sourceLinks.set(sourceId, links);
}

/** Open a safe external link returned by a declared data source via the host link banner. */
export async function openSourceLink(sourceId: string, urlText: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new Error('Invalid source link.');
  }
  if (url.protocol !== 'https:' || !sourceLinks.get(String(sourceId))?.has(url.href)) {
    throw new Error('Only links returned by this data source can be opened.');
  }
  const slot = document.getElementById('runtime-news');
  if (!slot) return;
  const link = document.createElement('a');
  link.href = url.href;
  link.textContent = 'Open source link';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'news-dismiss';
  dismiss.setAttribute('aria-label', 'Dismiss source link');
  dismiss.textContent = '×';
  dismiss.onclick = () => slot.replaceChildren();
  slot.replaceChildren(link, dismiss);
}

/** React hook for reading a declared manifest data source reactively when connected. */
export function useDataSource<T = unknown>(id: string, parameters: Record<string, string | number> = {}) {
  const connection = useEnboxConnection();
  const key = JSON.stringify(parameters);
  const [result, setResult] = useState<SourceResult<T>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const refresh = useCallback(async () => {
    if (!connection.isConnected) {
      setResult(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      setResult(await fetchDataSource<T>(id, JSON.parse(key)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'External data is unavailable.');
    } finally {
      setLoading(false);
    }
  }, [id, key, connection.isConnected]);

  useEffect(() => {
    if (!connection.isConnected) {
      setResult(undefined);
      setError(undefined);
      setLoading(false);
      return;
    }
    void refresh();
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
