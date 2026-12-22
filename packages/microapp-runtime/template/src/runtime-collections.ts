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
    if (descriptor.parentPath) {
      const validWithin = createParent(descriptor, within)!;
      const parentModule = descriptor.parentModule ?? moduleUri;
      const current = enboxGetter();
      const parentId = validWithin.split('/').at(-1);
      const parentRead = await current.dwn.records.read({
        filter: { module: parentModule, modulePath: descriptor.parentPath, recordId: parentId },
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
  fetchRecords?: () => Promise<readonly Item[]>;
  onStart?: (reload: (silent?: boolean) => Promise<StoreCollectionState<Item>>) => (() => void) | void;
  watch?: (republish: () => void) => () => void;
  onLoadMore?: (republish: () => void) => void | Promise<void>;
  onContextClose?: (cleanup: () => void) => void;
  commands?: (reload: (silent?: boolean) => Promise<StoreCollectionState<Item>>) => Extra;
}): ObservedCollectionStore<Item> & Extra {
  const listeners = new Set<(snapshot: StoreCollectionState<Item>) => void>();
  let snapshot: StoreCollectionState<Item> = config.computeSnapshot
    ? config.computeSnapshot()
    : (config.initialSnapshot ?? EMPTY_COLLECTION_STATE);
  let active = false;
  let closed = false;
  let seq = 0;
  let stopCleanup: (() => void) | undefined;

  const publish = (next: StoreCollectionState<Item>) => {
    snapshot = Object.freeze(next);
    for (const listener of [...listeners]) listener(snapshot);
  };

  const republish = (): StoreCollectionState<Item> => {
    if (closed || !config.computeSnapshot) return snapshot;
    publish(config.computeSnapshot());
    return snapshot;
  };

  const load = async (silent = false): Promise<StoreCollectionState<Item>> => {
    if (closed) return snapshot;
    if (config.computeSnapshot) return republish();
    if (!config.fetchRecords) return snapshot;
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

  const watchCleanup = config.watch?.(republish);

  const stop = () => {
    active = false;
    stopCleanup?.();
    stopCleanup = undefined;
  };

  const closeAll = () => {
    if (closed) return;
    closed = true;
    stop();
    watchCleanup?.();
    listeners.clear();
  };

  config.onContextClose?.(closeAll);

  const base: ObservedCollectionStore<Item> = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      if (config.fetchRecords && !active && !closed && listeners.size === 1) {
        active = true;
        void load(false);
        stopCleanup = config.onStart?.(load) || undefined;
      }
      return () => {
        listeners.delete(listener);
        if (config.fetchRecords && listeners.size === 0) stop();
      };
    },
    retain() {
      return config.fetchRecords ? this.subscribe(() => {}) : () => {};
    },
    async ready() {
      return snapshot.status === 'ready' || config.computeSnapshot ? (snapshot as any) : load(false);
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
      return collected;
    },
    onStart(reload) {
      if (validatedParents.length === 0) return;
      let stopped = false;
      let subCleanup: (() => void) | undefined;
      try {
        const typed = moduleStore.native();
        const ac = new AbortController();
        Promise.resolve(
          (typed.records as any).subscribe(path, { signal: ac.signal }, () => {
            void reload(true);
          }),
        )
          .then((sub: any) => {
            const closeSub = () => {
              ac.abort();
              if (typeof sub === 'function') sub();
              else if (typeof sub?.close === 'function') void Promise.resolve(sub.close()).catch(() => {});
            };
            if (stopped) closeSub();
            else subCleanup = closeSub;
          })
          .catch(() => {});
      } catch {
        /* optional subscription */
      }
      return () => {
        stopped = true;
        subCleanup?.();
        subCleanup = undefined;
      };
    },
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
  return createObservedCollection<TypedMaterializedRecord<T>, Pick<StoreCollection<T>, 'create' | 'patch' | 'delete'>>({
    async fetchRecords() {
      const typed = moduleStore.native();
      const page = await (typed.records as any).query(path, {
        ...(within ? { within } : {}),
        materialize: true,
        pagination: { limit: 1 },
      });
      return [...page.records];
    },
    onContextClose: fn => context.onClose(fn),
    commands: reload => ({
      create: context.command(async (data: T) => {
        if (!binding.permissions.includes('write')) {
          throw new Error('This app has not requested write permission for this collection.');
        }
        const typed = moduleStore.native();
        const record = await (typed.records as any).set(path, { data, ...(within ? { within } : {}) });
        await reload(true);
        return record;
      }),
      patch: context.command(async ({ id, patch: patchInput }: Readonly<{ id: string; patch: any }>) => {
        if (!binding.permissions.includes('write')) {
          throw new Error('This app has not requested write permission for this collection.');
        }
        if (descriptor.immutable) throw new Error('This record cannot be edited.');
        const typed = moduleStore.native();
        const record = await (typed.records as any).patch(path, id, patchInput);
        await reload(true);
        return record;
      }),
      delete: context.command(async (id: string) => {
        if (!binding.permissions.includes('delete')) {
          throw new Error('This app has not requested delete permission for this collection.');
        }
        const typed = moduleStore.native();
        await (typed.records as any).delete(path, { recordId: id, ...(within ? { within } : {}) });
        await reload(true);
      }),
    }),
  });
}
