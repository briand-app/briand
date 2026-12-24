import type {
  ObservedStore,
  RecordViewState,
  StoreCollection,
  StoreCollectionFamily,
  StoreCollectionState,
  TypedMaterializedRecord,
} from '@enbox/browser';

export type PreviewRow = {
  id: string;
  data: Record<string, any>;
  dataCid: string;
  contextId?: string;
  parentContextId?: string;
  createdAt: string;
  updatedAt: string;
};
export type PreviewFixtures = Record<string, PreviewRow[]>;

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

export interface GuardedModuleStore {
  collection<Path extends string, T = Record<string, any>>(
    path: Path,
    options?: AppCollectionOptions,
  ): Path extends `${string}/${string}` ? StoreCollectionFamily<T> : StoreCollection<T>;
}

export interface AppStoreApi {
  readonly manifest: AppManifest;
  readonly demo: boolean;
  /** Resolve a permission-guarded module handle exposing `.collection(path)` for a declared module URI. */
  module(moduleUri: string): GuardedModuleStore;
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

export function createParent(path: Pick<AppPathDescriptor, 'parentPath'>, value: unknown): string | undefined {
  if (!path.parentPath) {
    if (value !== undefined) throw new Error('This record does not have a parent.');
    return undefined;
  }
  if (typeof value !== 'string' || !value || value.length > 600 || value.split('/').some(part => !part)) {
    throw new Error('Choose a parent record for this item.');
  }
  return value;
}

export function isSingletonPath(bundle: AppModuleBundle, path: string): boolean {
  const segments = path.split('/');
  let node = bundle.definition?.structure;
  for (const seg of segments) {
    if (!node || typeof node !== 'object') return false;
    node = node[seg];
  }
  return Boolean(node && typeof node === 'object' && node.$recordLimit?.max === 1);
}
