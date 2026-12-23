import test from 'node:test';
import assert from 'node:assert/strict';
import { ConversationCrdtStore, type ConversationCrdtOptions } from '@briand/web/conversation-crdt';
import type { BrowserDataClient } from '@briand/web/enbox-client';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { SESSION_PROTOCOL_URI } from '@briand/shared/session-protocol';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

const owner = 'did:example:crdt-owner';
const conversation = {
  id: 'conversation-1',
  title: 'Legacy title',
  createdAt: '2026-11-05T10:00:00Z',
  updatedAt: '2026-11-05T10:00:00Z',
};
const message = {
  id: 'message-1',
  conversationId: conversation.id,
  role: 'user' as const,
  createdAt: '2026-11-05T10:01:00Z',
  content: 'The complete opening message.',
};
function fixture(
  prefix: string,
  remote = new Map<string, any>(),
  options: Pick<ConversationCrdtOptions, 'cacheMs' | 'now'> = { cacheMs: 0 },
) {
  const local = new Map<string, any>();
  const pending = new Map<string, any>();
  const dirty = new Set<string>();
  let current = owner,
    offline = false,
    failWrites = false,
    failJournal = false,
    count = 0,
    clock = 0;
  const queries: { path: string; remote: boolean; filtered: boolean }[] = [];
  const row = (id: string, protocol: string, path: string, data: any, tags?: any, parent?: string) => ({
    id,
    protocol,
    protocolPath: path,
    module: protocol,
    modulePath: path,
    tags,
    parentId: parent,
    contextId: parent ? parent + '/' + id : id,
    timestamp: String(++clock).padStart(10, '0'),
    dataCid: 'cid-' + prefix + '-' + clock,
    squash: false,
    value: async () => (data instanceof Uint8Array ? data.slice() : structuredClone(data)),
  });
  const core = row(conversation.id, BriandProtocol.definition.module, 'conversation', conversation);
  local.set(core.id, core);
  if (!remote.has(core.id)) remote.set(core.id, core);
  const api: any = {
    connectedDid: owner,
    using: (protocol: any) => ({
      records: {
        read: async (path: string, input: any) => {
          const from = typeof input === 'string' ? undefined : input.from;
          if (from && offline) throw new TypeError('offline');
          const found = (from ? remote : local).get(typeof input === 'string' ? input : input.filter.recordId);
          return found?.module === protocol.definition.module && found.modulePath === path ? found : undefined;
        },
        query: async (path: string, input: any = {}) => {
          queries.push({ path, remote: !!input.from, filtered: !!input.filter });
          if (input.from && offline) throw new TypeError('offline');
          const rows = [...(input.from ? remote : local).values()].filter(
            value =>
              value.module === protocol.definition.module &&
              value.modulePath === path &&
              (!input.within || value.parentId === input.within) &&
              (!input.filter?.tags?.conversationKey ||
                value.tags?.conversationKey === input.filter.tags.conversationKey),
          );
          return {
            records: rows,
            next: async () => undefined,
            async *[Symbol.asyncIterator]() {
              yield* rows;
            },
          };
        },
        create: async (path: string, input: any) => {
          assert.equal(input.from, undefined);
          if (path === 'session/delta' && failWrites) throw new Error('native write failed');
          const record = row(
            prefix + '-' + ++count,
            protocol.definition.module,
            path,
            input.data,
            input.tags,
            input.parentContextId,
          );
          local.set(record.id, record);
          return record;
        },
      },
    }),
  };
  const check = async (expected: string) => {
    if (expected !== current) throw new Error('The connected wallet changed.');
    return api;
  };
  const data: any = {
    registerConversationCrdt() {},
    localAccess: check,
    access: async (expected: string) => {
      await check(expected);
      if (offline) throw new TypeError('offline');
      return api;
    },
    sessionsAuthorized: async (expected: string) => expected === current,
    setConversationPending: (_owner: string, key: string, value: boolean) => {
      if (value) dirty.add(key);
      else dirty.delete(key);
    },
    coreRecordIsPending: async () => false,
    rememberPendingSession: async (_owner: string, type: string, record: any) =>
      data.rememberPendingSessionRecords(_owner, [
        { type, id: record.id, timestamp: record.timestamp, dataCid: record.dataCid },
      ]),
    rememberPendingSessionRecords: async (_owner: string, records: any[]) => {
      await check(_owner);
      if (failJournal && records.some(record => record.type === 'session/delta')) {
        failJournal = false;
        throw new Error('journal write interrupted');
      }
      for (const record of records) pending.set(record.id, record);
    },
  };
  const store = new ConversationCrdtStore(data as BrowserDataClient, { persistence: false, ...options });
  return {
    store,
    local,
    remote,
    pending,
    dirty,
    data,
    queries,
    async sync() {
      await store.drainOwner(owner);
      if (offline) throw new TypeError('offline');
      for (const [id, record] of local) remote.set(id, record);
      pending.clear();
    },
    set offline(value: boolean) {
      offline = value;
    },
    set failWrites(value: boolean) {
      failWrites = value;
    },
    set failJournal(value: boolean) {
      failJournal = value;
    },
    set current(value: string) {
      current = value;
    },
  };
}

test('read-only projection creates no records and independent bootstrap anchors merge on both devices', async () => {
  const remote = new Map<string, any>();
  const a = fixture('a', remote),
    b = fixture('b', remote);
  try {
    assert.equal((await a.store.project(owner, conversation, [message])).messages.length, 1);
    assert.equal(a.local.size, 1);
    a.offline = true;
    b.offline = true;
    await Promise.all([a.store.adopt(owner, conversation, [message]), b.store.adopt(owner, conversation, [message])]);
    assert.equal([...a.local.values()].filter(row => row.protocolPath === 'session').length, 1);
    assert.equal([...b.local.values()].filter(row => row.protocolPath === 'session').length, 1);
    a.offline = false;
    b.offline = false;
    await a.sync();
    await b.sync();
    for (const client of [a, b]) {
      const view = await client.store.project(owner, conversation, [message]);
      assert.equal(view.messages.length, 1);
      assert.equal(view.messages[0].id, message.id);
    }
    await a.store.rename(owner, conversation, 'Explicit shared title');
    await a.sync();
    assert.equal((await b.store.project(owner, conversation, [message])).conversation.title, 'Explicit shared title');
  } finally {
    await a.store.closeOwner(owner);
    await b.store.closeOwner(owner);
  }
});

test('failed native CRDT writes retain local operations and block close until retry drains them', async () => {
  const f = fixture('retained');
  try {
    f.failWrites = true;
    await assert.rejects(f.store.adopt(owner, conversation, [message]), /native write failed/);
    assert.ok(f.dirty.has(conversation.id));
    await assert.rejects(f.store.closeOwner(owner), /native write failed/);
    f.failWrites = false;
    await f.store.drainOwner(owner);
    assert.equal(f.dirty.size, 0);
    assert.ok([...f.pending.values()].some(row => row.type === 'session/delta'));
    f.offline = true;
    await assert.rejects(f.sync(), /offline/);
    assert.ok(f.pending.size > 0);
    f.offline = false;
    await f.sync();
    assert.equal(f.pending.size, 0);
    assert.deepEqual(
      (await f.store.project(owner, conversation, [message])).messages.map(row => row.id),
      [message.id],
    );
  } finally {
    f.failWrites = false;
    f.offline = false;
    await f.store.closeOwner(owner);
  }
});

test('a committed local delta whose journal write failed is recovered without creating another logical update', async () => {
  const f = fixture('recovery');
  try {
    f.failJournal = true;
    await assert.rejects(f.store.adopt(owner, conversation, [message]), /journal write interrupted/);
    const initial = [...f.local.values()].filter(row => row.protocolPath === 'session/delta');
    assert.equal(initial.length, 1);
    assert.equal(f.pending.has(initial[0].id), false);
    await f.store.adopt(owner, conversation, [message]);
    assert.equal([...f.local.values()].filter(row => row.protocolPath === 'session/delta').length, 1);
    assert.equal(f.pending.has(initial[0].id), true);
    assert.equal((await f.store.project(owner, conversation, [message])).messages.length, 1);
  } finally {
    await f.store.closeOwner(owner);
  }
});

test('known deleted parents and switched owners cannot produce new session records', async () => {
  const f = fixture('guarded');
  try {
    await f.store.adopt(owner, conversation, [message]);
    await f.sync();
    const before = f.local.size;
    f.remote.delete(conversation.id);
    await assert.rejects(f.store.rename(owner, conversation, 'Must not resurrect'), /deleted/);
    assert.equal(f.local.size, before);
    f.current = 'did:example:bob';
    await assert.rejects(f.store.adopt(owner, conversation, [message]), /wallet changed/);
    assert.equal(f.local.size, before);
    assert.ok(
      [...f.local.values()]
        .filter(
          row =>
            row.protocol === SESSION_PROTOCOL_URI &&
            (row.protocolPath === 'session' || row.protocolPath === 'session/delta'),
        )
        .every(row => row.tags?.conversationKey || row.protocolPath === 'session/delta'),
    );
  } finally {
    f.current = owner;
    await f.store.closeOwner(owner);
  }
});

test('SDK IndexedDB recovery retains a failed metadata edit across document-owner replacement', async () => {
  const oldIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const oldKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, 'IDBKeyRange', { value: IDBKeyRange, configurable: true });
  const f = fixture('indexeddb');
  let first: ConversationCrdtStore | undefined, second: ConversationCrdtStore | undefined;
  try {
    first = new ConversationCrdtStore(f.data);
    f.failWrites = true;
    await assert.rejects(first.adopt(owner, conversation, [message]), /native write failed/);
    // Simulate a tab closing without a successful network/native drain. The
    // SDK persistence adapter detaches but retains its IndexedDB operations.
    const runtime = (first as any).owners.get(owner);
    await runtime.sessions.dispose();
    (first as any).owners.delete(owner);
    f.failWrites = false;
    second = new ConversationCrdtStore(f.data);
    await second.adopt(owner, conversation, []);
    assert.equal((await second.project(owner, conversation, [message])).messages.length, 1);
    const frames = [...f.local.values()].filter(row => row.protocolPath === 'session/delta');
    assert.equal(frames.length, 1);
    assert.equal(f.pending.has(frames[0].id), true);
  } finally {
    f.failWrites = false;
    if (first) await first.closeOwner(owner);
    if (second) await second.closeOwner(owner, { clearPersistence: true });
    await f.store.closeOwner(owner);
    if (oldIndexedDB) Object.defineProperty(globalThis, 'indexedDB', oldIndexedDB);
    else delete (globalThis as any).indexedDB;
    if (oldKeyRange) Object.defineProperty(globalThis, 'IDBKeyRange', oldKeyRange);
    else delete (globalThis as any).IDBKeyRange;
  }
});

test('sidebar and index projections share one bounded owner-wide anchor inventory for legacy chats', async () => {
  const f = fixture('inventory', new Map(), { cacheMs: 15_000 });
  const chats = Array.from({ length: 19 }, (_, index) => ({ ...conversation, id: 'legacy-' + index }));
  try {
    await Promise.all(chats.map(chat => f.store.project(owner, chat, [])));
    for (const chat of chats) await f.store.project(owner, chat, []);
    assert.deepEqual(f.queries, [
      { path: 'session', remote: false, filtered: false },
      { path: 'session', remote: true, filtered: false },
    ]);
    assert.equal(f.local.size, 1, 'Read-only legacy projection must not create synchronization records.');
  } finally {
    await f.store.closeOwner(owner);
  }
});

test('a failed remote inventory expires promptly and discovers later remote titles without writing metadata', async () => {
  const remote = new Map<string, any>();
  let now = 0;
  const a = fixture('cached', remote, { cacheMs: 15_000, now: () => now }),
    b = fixture('writer', remote);
  try {
    a.offline = true;
    await a.store.project(owner, conversation, [message]);
    a.offline = false;
    await b.store.adopt(owner, conversation, [message]);
    await b.store.rename(owner, conversation, 'Fresh remote title');
    await b.sync();
    now = 500;
    assert.equal((await a.store.project(owner, conversation, [message])).conversation.title, 'Legacy title');
    now = 1500;
    assert.equal((await a.store.project(owner, conversation, [message])).conversation.title, 'Fresh remote title');
    assert.equal(a.queries.filter(query => query.path === 'session' && query.remote).length, 1);
    assert.equal(a.local.size, 1);
  } finally {
    await a.store.closeOwner(owner);
    await b.store.closeOwner(owner);
  }
});

test('own anchor creation and capability changes invalidate the inventory rather than caching an empty directory', async () => {
  const f = fixture('invalidate', new Map(), { cacheMs: 15_000 });
  const scans = () => f.queries.filter(query => query.path === 'session' && !query.filtered).length;
  try {
    await f.store.project(owner, conversation, []);
    assert.equal(scans(), 2);
    await f.store.adopt(owner, conversation, [message]);
    await f.store.project(owner, conversation, [message]);
    assert.equal(scans(), 4);
    f.data.sessionsAuthorized = async () => false;
    assert.equal((await f.store.project(owner, conversation, [message])).crdtEnabled, false);
    f.data.sessionsAuthorized = async () => true;
    await f.store.project(owner, conversation, [message]);
    assert.equal(scans(), 6);
  } finally {
    await f.store.closeOwner(owner);
  }
});

test('closeOwner with force: true always detaches, clears persistence, disposes, and deletes owner even when writes fail or wallet switched', async () => {
  const oldIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const oldKeyRange = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true });
  Object.defineProperty(globalThis, 'IDBKeyRange', { value: IDBKeyRange, configurable: true });
  const f = fixture('force-close');
  let store1: ConversationCrdtStore | undefined;
  let store2: ConversationCrdtStore | undefined;
  try {
    store1 = new ConversationCrdtStore(f.data);
    f.failWrites = true;
    await assert.rejects(store1.adopt(owner, conversation, [message]), /native write failed/);
    assert.equal((store1 as any).owners.has(owner), true);

    // Normal closeOwner still blocks on failed drain
    await assert.rejects(store1.closeOwner(owner, { clearPersistence: true }), /native write failed/);
    assert.equal((store1 as any).owners.has(owner), true);

    // Simulate wallet switching away to Bob while Alice's writes fail; force close must still clean up completely
    f.current = 'did:example:bob';
    await store1.closeOwner(owner, { clearPersistence: true, force: true });
    assert.equal((store1 as any).owners.has(owner), false, 'force closeOwner must delete owner runtime');

    // Reopening Alice later on a fresh store must NOT resurrect discarded IndexedDB state
    f.current = owner;
    f.failWrites = false;
    store2 = new ConversationCrdtStore(f.data);
    await store2.adopt(owner, conversation, []);
    const view = await store2.project(owner, conversation, [message]);
    assert.equal(view.messages.length, 1);
    assert.equal([...f.local.values()].filter(row => row.protocolPath === 'session/delta').length, 1);
  } finally {
    f.current = owner;
    f.failWrites = false;
    if (store1) await store1.closeOwner(owner, { clearPersistence: true, force: true });
    if (store2) await store2.closeOwner(owner, { clearPersistence: true, force: true });
    await f.store.closeOwner(owner, { force: true });
    if (oldIndexedDB) Object.defineProperty(globalThis, 'indexedDB', oldIndexedDB);
    else delete (globalThis as any).indexedDB;
    if (oldKeyRange) Object.defineProperty(globalThis, 'IDBKeyRange', oldKeyRange);
    else delete (globalThis as any).IDBKeyRange;
  }
});
