import type {
  ModuleStore,
  StoreCollection,
  StoreCollectionState,
  StoreCommand,
  TypedMaterializedRecord,
} from '@enbox/browser';
import { createParent } from './preview-records';
import {
  EMPTY_COLLECTION_STATE,
  type AppBinding,
  type AppPathDescriptor,
  type ObservedCollectionStore,
} from './runtime-types';

function wrapCommandGuard<Input, Output>(
  command: StoreCommand<Input, Output>,
  guard: (input: Input) => void | Promise<void>,
): StoreCommand<Input, Output> {
  return {
    getSnapshot: () => command.getSnapshot(),
    subscribe: listener => command.subscribe(listener),
    reset: () => command.reset(),
    isCurrent: () => command.isCurrent(),
    run: async (input: Input) => {
      await guard(input);
      return command.run(input);
    },
  };
}

const parentOf = (ctx: unknown): string | undefined => {
  if (typeof ctx !== 'string') return undefined;
  const i = ctx.lastIndexOf('/');
  return i > 0 ? ctx.slice(0, i) : undefined;
};

async function assertParentRecordExists(
  descriptor: AppPathDescriptor,
  moduleUri: string,
  enboxGetter: () => any,
  within?: string,
): Promise<void> {
  if (!descriptor.parentPath) return;
  const validWithin = createParent(descriptor, within)!;
  const parentModule = descriptor.parentModule ?? moduleUri;
  const parentRead = await enboxGetter().dwn.records.read({
    filter: { module: parentModule, modulePath: descriptor.parentPath, recordId: validWithin.split('/').at(-1) },
  });
  if (
    parentRead.status.code !== 200 ||
    parentRead.record?.contextId !== validWithin ||
    parentRead.record.module !== parentModule ||
    parentRead.record.modulePath !== descriptor.parentPath
  ) {
    throw new Error('The parent record is unavailable.');
  }
}

function subscribePathUpdates(
  moduleStore: ModuleStore<any>,
  path: string,
  reload: (silent?: boolean) => Promise<any>,
  within?: string,
): () => void {
  let stopped = false;
  let subCleanup: (() => void) | undefined;
  const ac = new AbortController();
  try {
    Promise.resolve(
      (moduleStore.native().records as any).subscribe(
        path,
        { signal: ac.signal },
        (e?: { record?: { contextId?: string } }) => {
          if (within && typeof e?.record?.contextId === 'string' && parentOf(e.record.contextId) !== within) return;
          void reload(true);
        },
      ),
    )
      .then((sub: any) => {
        const close = () => (typeof sub === 'function' ? sub() : void Promise.resolve(sub?.close?.()).catch(() => {}));
        stopped ? close() : (subCleanup = close);
      })
      .catch(() => {});
  } catch {
    /* optional subscription */
  }
  return () => {
    stopped = true;
    ac.abort();
    subCleanup?.();
    subCleanup = undefined;
  };
}

export function wrapCollectionWithPermissions<T>(
  raw: StoreCollection<T>,
  binding: AppBinding,
  descriptor: AppPathDescriptor,
  enboxGetter: () => any,
  moduleUri: string,
  within?: string,
): StoreCollection<T> {
  const canWrite = binding.permissions.includes('write');
  const canDelete = binding.permissions.includes('delete');
  const guardedCreate = wrapCommandGuard(raw.create, async () => {
    if (!canWrite) throw new Error('This app has not requested write permission for this collection.');
    await assertParentRecordExists(descriptor, moduleUri, enboxGetter, within);
  });
  const guardedPatch = wrapCommandGuard(raw.patch, () => {
    if (!canWrite) throw new Error('This app has not requested write permission for this collection.');
    if (descriptor.immutable) throw new Error('This record cannot be edited.');
  });
  const guardedDelete = wrapCommandGuard(raw.delete, () => {
    if (!canDelete) throw new Error('This app has not requested delete permission for this collection.');
  });
  return Object.assign(Object.create(Object.getPrototypeOf(raw)), raw, {
    create: guardedCreate,
    patch: guardedPatch,
    delete: guardedDelete,
  });
}

const PARENT_BATCH_SIZE = 50;

/**
 * Shared ObservedCollectionStore factory used by both live DWN collections (multi-parent
 * queries, singletons) and fixture-backed demo collections.
 */
export function createObservedCollection<Item, Extra extends Record<string, unknown> = Record<string, never>>(config: {
  initialSnapshot?: StoreCollectionState<Item>;
  computeSnapshot?: () => StoreCollectionState<Item>;
  getVersion?: () => number;
  fetchRecords?: () => Promise<readonly Item[]>;
  onStart?: (reload: (silent?: boolean) => Promise<StoreCollectionState<Item>>) => (() => void) | void;
  watch?: (republish: () => void) => () => void;
  onIdle?: () => void;
  onLoadMore?: (republish: () => void) => void | Promise<void>;
  onContextClose?: (cleanup: () => void) => void;
  commands?: (reload: (silent?: boolean) => Promise<StoreCollectionState<Item>>) => Extra;
}): ObservedCollectionStore<Item> & Extra {
  const listeners = new Set<(snapshot: StoreCollectionState<Item>) => void>();
  let lastVersion = config.getVersion?.();
  let snapshot: StoreCollectionState<Item> = config.computeSnapshot
    ? Object.freeze(config.computeSnapshot())
    : (config.initialSnapshot ?? EMPTY_COLLECTION_STATE);
  let active = false;
  let closed = false;
  let stale = false;
  let seq = 0;
  let stopCleanup: (() => void) | undefined;
  let watchCleanup: (() => void) | undefined;

  const publish = (next: StoreCollectionState<Item>) => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const syncComputed = () => {
    if (!config.computeSnapshot || closed) return snapshot;
    const v = config.getVersion?.();
    if (!watchCleanup && (stale || (v !== undefined && v !== lastVersion))) {
      lastVersion = v;
      stale = false;
      snapshot = Object.freeze(config.computeSnapshot());
    }
    return snapshot;
  };

  const republish = (): StoreCollectionState<Item> => {
    if (closed || !config.computeSnapshot) return snapshot;
    lastVersion = config.getVersion?.();
    stale = false;
    publish(config.computeSnapshot());
    return snapshot;
  };

  const load = async (silent = false): Promise<StoreCollectionState<Item>> => {
    if (closed) return snapshot;
    if (config.computeSnapshot) return republish();
    if (!config.fetchRecords) return snapshot;
    const call = ++seq;
    if (!silent || snapshot.status === 'idle') {
      publish({ status: 'loading', records: snapshot.records, hasMore: false, current: false, isLoadingMore: false });
    }
    try {
      const records = await config.fetchRecords();
      if (call !== seq || closed) return snapshot;
      publish({
        status: 'ready',
        records: Object.freeze([...records]),
        hasMore: false,
        current: true,
        isLoadingMore: false,
      });
      return snapshot;
    } catch (err) {
      if (call !== seq || closed) return snapshot;
      if (silent && snapshot.status === 'ready') return snapshot;
      const error = err instanceof Error ? err : new Error(String(err ?? 'Could not load records.'));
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

  const stop = () => {
    active = false;
    stopCleanup?.();
    stopCleanup = undefined;
    if (watchCleanup) {
      watchCleanup();
      watchCleanup = undefined;
      stale = true;
    }
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    stop();
    listeners.clear();
  };

  config.onContextClose?.(closeAll);

  const base: ObservedCollectionStore<Item> = {
    getSnapshot: syncComputed,
    subscribe(listener) {
      listeners.add(listener);
      if (!closed && listeners.size === 1) {
        syncComputed();
        if (config.watch && !watchCleanup) watchCleanup = config.watch(republish);
        if (config.fetchRecords && !active) {
          active = true;
          void load(false);
          stopCleanup = config.onStart?.(load) || undefined;
        }
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stop();
          config.onIdle?.();
        }
      };
    },
    retain() {
      return config.fetchRecords || config.watch ? this.subscribe(() => {}) : () => {};
    },
    async ready() {
      return config.computeSnapshot
        ? (syncComputed() as any)
        : snapshot.status === 'ready'
          ? (snapshot as any)
          : load(false);
    },
    async retry() {
      await load(false);
    },
    async refresh() {
      return load(false);
    },
    async loadMore() {
      await config.onLoadMore?.(republish);
    },
    async close() {
      closeAll();
    },
  };

  return (config.commands ? Object.assign(base, config.commands(load)) : base) as ObservedCollectionStore<Item> & Extra;
}

export function createMultiParentCollection<T>(
  context: any,
  moduleStore: ModuleStore<any>,
  moduleUri: string,
  path: string,
  descriptor: AppPathDescriptor,
  parentContextIds: readonly string[],
  onIdle?: () => void,
): ObservedCollectionStore<TypedMaterializedRecord<T>> {
  const validatedParents = [...new Set(parentContextIds.filter(Boolean).map(p => createParent(descriptor, p)!))].sort();
  return createObservedCollection<TypedMaterializedRecord<T>>({
    initialSnapshot:
      validatedParents.length === 0
        ? Object.freeze({
            status: 'ready' as const,
            records: Object.freeze([]),
            hasMore: false as const,
            current: true as const,
            isLoadingMore: false as const,
          })
        : EMPTY_COLLECTION_STATE,
    async fetchRecords() {
      if (validatedParents.length === 0) return [];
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
            const pCtx = rec.parentId ? parentOf(rec.contextId) : undefined;
            if (!pCtx || !allowedParents.has(pCtx)) continue;
            const value = (await rec.data.json()) as T;
            collected.push({ record: rec as any, value });
          }
          cursor = page.cursor;
          if (collected.length > 5000) throw new Error('This collection is too large for the app. Narrow its scope.');
        } while (cursor);
      }
      return collected;
    },
    onStart: reload => (validatedParents.length ? subscribePathUpdates(moduleStore, path, reload) : undefined),
    onIdle,
    onContextClose: fn => context.onClose(fn),
  });
}

export function createSingletonCollection<T>(
  context: any,
  moduleStore: ModuleStore<any>,
  binding: AppBinding,
  path: string,
  descriptor: AppPathDescriptor,
  within?: string,
): StoreCollection<T> {
  const requirePerm = (perm: 'write' | 'delete') => {
    if (!binding.permissions.includes(perm)) {
      throw new Error(`This app has not requested ${perm} permission for this collection.`);
    }
  };
  const records = () => moduleStore.native().records as any;
  return createObservedCollection<TypedMaterializedRecord<T>, Pick<StoreCollection<T>, 'create' | 'patch' | 'delete'>>({
    async fetchRecords() {
      const page = await records().query(path, {
        ...(within ? { within } : {}),
        materialize: true,
        pagination: { limit: 1 },
      });
      return [...page.records];
    },
    onStart: reload => subscribePathUpdates(moduleStore, path, reload, within),
    onContextClose: fn => context.onClose(fn),
    commands: reload => ({
      create: context.command(async (data: T) => {
        requirePerm('write');
        await assertParentRecordExists(
          descriptor,
          binding.module,
          () => (typeof context.enbox === 'function' ? context.enbox() : moduleStore.native()),
          within,
        );
        const record = await records().set(path, { data, ...(within ? { within } : {}) });
        await reload(true);
        return record;
      }),
      patch: context.command(async ({ id, patch: patchInput }: Readonly<{ id: string; patch: any }>) => {
        requirePerm('write');
        if (descriptor.immutable) throw new Error('This record cannot be edited.');
        if (within !== undefined) {
          const existing = await records().read(path, id);
          if (existing && parentOf(existing.contextId) !== within) {
            throw new Error(`Store collection: record '${id}' belongs to another parent context.`);
          }
        }
        const record = await records().patch(path, id, patchInput);
        await reload(true);
        return record;
      }),
      delete: context.command(async (id: string) => {
        requirePerm('delete');
        await records().delete(path, { recordId: id, ...(within ? { within } : {}) });
        await reload(true);
      }),
    }),
  });
}
