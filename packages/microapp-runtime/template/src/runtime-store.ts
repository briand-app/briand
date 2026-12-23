import {
  createBlobUrlPool,
  defineStore,
  type BlobUrlPool,
  type ModuleStore,
  type StoreCollection,
  type StoreCollectionFamily,
  type TypedMaterializedRecord,
  type TypedModule,
} from '@enbox/browser';
import { createParent } from './preview-records';
import {
  createMultiParentCollection,
  createSingletonCollection,
  wrapCollectionWithPermissions,
} from './runtime-collections';
import { clearDecodedSnapshots, disposeValidatorWorker } from './runtime-modules';
import {
  FILES_PROTOCOL_URI,
  isSafeInlineImageMime,
  isSingletonPath,
  resolveDeclaredBinding,
  type AcquiredFileMedia,
  type AppBootData,
  type AppCollectionOptions,
  type AppManifest,
  type AppStoreApi,
  type FileMediaRef,
  type ObservedCollectionStore,
} from './runtime-types';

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
      const blobUrlPool = createBlobUrlPool();
      const collectionCache = new Map<string, any>();
      const childrenCache = new Map<string, ObservedCollectionStore<TypedMaterializedRecord<any>>>();
      context.onClose(() => {
        blobUrlPool.dispose();
        clearDecodedSnapshots();
        disposeValidatorWorker();
        collectionCache.clear();
        childrenCache.clear();
      });

      const getModuleStore = (moduleUri: string): ModuleStore<any> => {
        const key = keyByUri.get(moduleUri);
        if (!key) throw new Error('This app has not requested that data permission.');
        return context.modules[key];
      };

      const api: AppStoreApi = {
        manifest: boot.manifest,
        demo: false,
        module(moduleUri: string) {
          if (!keyByUri.has(moduleUri)) {
            throw new Error('This app has not requested that data permission.');
          }
          return Object.freeze({
            collection: (path: string, options?: AppCollectionOptions) =>
              api.collection(moduleUri, path, options) as any,
          });
        },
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
            let entry: ObservedCollectionStore<TypedMaterializedRecord<T>>;
            entry = createMultiParentCollection<T>(
              context,
              getModuleStore(moduleUri),
              moduleUri,
              path,
              descriptor,
              normalizedIds,
              () => {
                if (childrenCache.get(key) === entry) childrenCache.delete(key);
              },
            );
            childrenCache.set(key, entry);
            cached = entry;
          }
          return cached as ObservedCollectionStore<TypedMaterializedRecord<T>>;
        },
        files: createSafeFilesApi(() => context.enbox(), blobUrlPool, boot.manifest),
      };
      return api;
    },
  });
}
