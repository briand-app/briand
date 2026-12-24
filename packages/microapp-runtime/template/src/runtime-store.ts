import {
  createBlobUrlPool,
  defineStore,
  type ModuleStore,
  type StoreCollection,
  type StoreCollectionFamily,
  type TypedMaterializedRecord,
  type TypedModule,
} from '@enbox/browser';
import {
  assertParentRecordExists,
  createMultiParentCollection,
  createSingletonCollection,
  wrapCollectionWithPermissions,
} from './runtime-collections';
import {
  createParent,
  FILES_PROTOCOL_URI,
  isSafeInlineImageMime,
  isSingletonPath,
  resolveDeclaredBinding,
  type AcquiredFileMedia,
  type AppBinding,
  type AppBootData,
  type AppCollectionOptions,
  type AppModuleBundle,
  type AppPathDescriptor,
  type AppStoreApi,
  type FileMediaRef,
  type ObservedCollectionStore,
} from './runtime-types';

export interface AppStoreAdapter {
  demo: boolean;
  hasModule?: (moduleUri: string) => boolean;
  createCollectionFactory(args: {
    moduleUri: string;
    path: string;
    binding: AppBinding;
    bundle: AppModuleBundle;
    descriptor: AppPathDescriptor;
    options?: AppCollectionOptions;
  }): (within?: string) => StoreCollection<any>;
  assertParentExists?: (moduleUri: string, descriptor: AppPathDescriptor, within?: string) => void | Promise<void>;
  createChildren(
    moduleUri: string,
    path: string,
    descriptor: AppPathDescriptor,
    parentContextIds: readonly string[],
    onIdle: () => void,
  ): ObservedCollectionStore<TypedMaterializedRecord<any>>;
  loadFile(ref: FileMediaRef): Promise<{ blob: Blob; filename: string; mimeType: string } | undefined>;
  onDispose?: (cleanup: () => void) => void;
}

export function createAppStoreApi(boot: AppBootData, adapter: AppStoreAdapter): AppStoreApi {
  const blobUrlPool = createBlobUrlPool();
  const collectionCache = new Map<string, any>();
  const childrenCache = new Map<string, ObservedCollectionStore<TypedMaterializedRecord<any>>>();
  const hasFilesPermission = boot.manifest.bindings.some(b => b.module === FILES_PROTOCOL_URI);

  adapter.onDispose?.(() => {
    blobUrlPool.dispose();
    collectionCache.clear();
    childrenCache.clear();
  });

  const api: AppStoreApi = {
    manifest: boot.manifest,
    demo: adapter.demo,
    module(moduleUri) {
      const allowed = adapter.hasModule
        ? adapter.hasModule(moduleUri)
        : boot.manifest.bindings.some(b => b.module === moduleUri);
      if (!allowed) throw new Error('This app has not requested that data permission.');
      return Object.freeze({
        collection: (path: string, opts?: AppCollectionOptions) => api.collection(moduleUri, path, opts) as any,
      });
    },
    collection(moduleUri, path, options): any {
      const { binding, bundle, descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
      const cacheKey = JSON.stringify([moduleUri, path, options ?? {}]);
      const existing = collectionCache.get(cacheKey);
      if (existing) return existing;

      const makeRaw = adapter.createCollectionFactory({ moduleUri, path, binding, bundle, descriptor, options });
      const makeGuarded = (within?: string) =>
        wrapCollectionWithPermissions(
          makeRaw(within),
          binding,
          descriptor,
          adapter.assertParentExists ? () => adapter.assertParentExists!(moduleUri, descriptor, within) : undefined,
        );

      if (descriptor.parentPath) {
        const parents = new Map<string, StoreCollection<any>>();
        const family: StoreCollectionFamily<any> = Object.freeze({
          within(parentContextId: string) {
            const valid = createParent(descriptor, parentContextId)!;
            let col = parents.get(valid);
            if (!col) parents.set(valid, (col = makeGuarded(valid)));
            return col;
          },
        });
        collectionCache.set(cacheKey, family);
        return family;
      }

      const col = makeGuarded();
      collectionCache.set(cacheKey, col);
      return col;
    },
    children<T = Record<string, any>>(moduleUri: string, path: string, parentContextIds: readonly string[]) {
      const { descriptor } = resolveDeclaredBinding(boot, moduleUri, path, 'read');
      if (!descriptor.parentPath) throw new Error('This record does not have a parent.');
      const normalized = [
        ...new Set(parentContextIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)),
      ].sort();
      const key = JSON.stringify([moduleUri, path, normalized]);
      let cached = childrenCache.get(key);
      if (!cached) {
        const entry = adapter.createChildren(moduleUri, path, descriptor, normalized, () => {
          if (childrenCache.get(key) === entry) childrenCache.delete(key);
        });
        childrenCache.set(key, (cached = entry));
      }
      return cached as ObservedCollectionStore<TypedMaterializedRecord<T>>;
    },
    files: {
      async acquire(ref: FileMediaRef): Promise<AcquiredFileMedia | undefined> {
        if (!hasFilesPermission) throw new Error('This app has not requested files permission.');
        if (!ref?.recordId) return undefined;
        const loaded = await adapter.loadFile(ref);
        if (!loaded) return undefined;
        const mimeType = (loaded.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const isInlineImage = isSafeInlineImageMime(mimeType);
        // Non-raster files (PDF, SVG, HTML, scripts, etc.) are forced to application/octet-stream so they can only be downloaded.
        const safeBlob = new Blob([loaded.blob], { type: isInlineImage ? mimeType : 'application/octet-stream' });
        const lease = blobUrlPool.acquire(safeBlob);
        return { url: lease.url, filename: loaded.filename, mimeType, isInlineImage, release: () => lease.release() };
      },
    },
  };

  return api;
}

export function buildAppStoreDefinition(boot: AppBootData, typedModules: Map<string, TypedModule<any, any>>) {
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
      const getModuleStore = (moduleUri: string): ModuleStore<any> => {
        const key = keyByUri.get(moduleUri);
        if (!key) throw new Error('This app has not requested that data permission.');
        return context.modules[key];
      };

      return createAppStoreApi(boot, {
        demo: false,
        hasModule: uri => keyByUri.has(uri),
        onDispose: fn => context.onClose(fn),
        createCollectionFactory({ moduleUri, path, binding, bundle, descriptor, options }) {
          const modStore = getModuleStore(moduleUri);
          if (isSingletonPath(bundle, path)) {
            return within => createSingletonCollection(context, modStore, binding, path, descriptor, within);
          }
          const raw = (modStore as any).collection(path, options);
          return within =>
            within ? (raw as StoreCollectionFamily<any>).within(within) : (raw as StoreCollection<any>);
        },
        assertParentExists: (moduleUri, descriptor, within) =>
          assertParentRecordExists(descriptor, moduleUri, () => context.enbox(), within),
        createChildren: (moduleUri, path, descriptor, parentContextIds, onIdle) =>
          createMultiParentCollection(
            context,
            getModuleStore(moduleUri),
            moduleUri,
            path,
            descriptor,
            parentContextIds,
            onIdle,
          ),
        async loadFile(ref) {
          const enbox = context.enbox();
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
              filter: {
                module: FILES_PROTOCOL_URI,
                modulePath: 'file/content',
                recordId: meta.currentContent.recordId,
              },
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
          const blob: Blob = await contentRecord.data.blob();
          return {
            blob,
            filename: meta.name?.trim() || `file-${ref.recordId.slice(0, 10)}`,
            mimeType: meta.mediaType || blob.type || 'application/octet-stream',
          };
        },
      });
    },
  });
}
