import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserDataClient } from '@briand/web/enbox-client';

function fixture() {
  const owner = 'did:example:alice';
  const secrets = new Map<string, Uint8Array>();
  const local = new Map<string, any>();
  const remote = new Map<string, any>();
  let creates = 0,
    loss = false,
    deleteLoss = false,
    offline = false,
    clock = 0;
  const make = (id: string, data: any) => ({
    id,
    timestamp: String(++clock).padStart(8, '0'),
    dataCid: JSON.stringify(data),
    value: async () => structuredClone(data),
    update: async function (input: any) {
      data = structuredClone(input.data);
      this.timestamp = String(++clock).padStart(8, '0');
      this.dataCid = JSON.stringify(data);
    },
  });
  const clone = (record: any) => ({ ...record, value: async () => structuredClone(await record.value()) });
  const api: any = {
    connectedDid: owner,
    delegateDid: 'did:jwk:alice',
    agent: {
      secrets: {
        get: async (key: string) => secrets.get(key),
        put: async (key: string, value: Uint8Array) => {
          secrets.set(key, value);
        },
      },
      sync: {
        sync: async (_direction: string, options: any) => {
          assert.equal(options.did, owner);
          if (offline) throw new Error('offline');
          for (const [id, record] of local) remote.set(id, clone(record));
          if (loss) {
            loss = false;
            throw new Error('accepted, reply lost');
          }
        },
      },
    },
    using: () => ({
      records: {
        create: async (_type: string, input: any) => {
          assert.equal(input.from, undefined);
          const record = make('record-' + ++creates, input.data);
          local.set(record.id, record);
          return record;
        },
        read: async (_type: string, input: any) => {
          if (typeof input === 'string') return local.get(input);
          if (offline) throw new Error('offline');
          assert.equal(input.from, owner);
          return remote.get(input.filter.recordId);
        },
        query: async (_type: string, input: any) => {
          assert.equal(input.from, owner);
          if (offline) throw new Error('offline');
          return { records: [...remote.values()], next: async () => undefined };
        },
        delete: async (_type: string, input: any) => {
          if (input.from) {
            assert.equal(input.from, owner);
            if (offline) throw new Error('offline');
            remote.delete(input.recordId);
            if (deleteLoss) {
              deleteLoss = false;
              throw new Error('delete accepted, reply lost');
            }
          } else local.delete(input.recordId);
        },
      },
    }),
  };
  const reopen = () => {
    const client = new BrowserDataClient();
    const internal = client as any;
    internal.enbox = api;
    internal.snapshot = { phase: 'connected', did: owner, connection: 'active' };
    internal.initialized = Promise.resolve(internal.snapshot);
    internal.manager = Promise.resolve({
      session: { did: owner },
      getConnectionStatus: async () => ({ state: 'active' }),
    });
    return client;
  };
  return {
    owner,
    reopen,
    local,
    remote,
    get creates() {
      return creates;
    },
    set loss(value: boolean) {
      loss = value;
    },
    set deleteLoss(value: boolean) {
      deleteLoss = value;
    },
    set offline(value: boolean) {
      offline = value;
    },
  };
}

test('accepted DWN publication with a lost reply reopens the same durable record without duplicate creates', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('message', { content: 'reply', role: 'assistant' }, f.owner);
  f.loss = true;
  await assert.rejects(client.flushPending(f.owner), /reply lost/);
  assert.equal(f.remote.size, 1);
  assert.equal(client.getSnapshot().pendingSync, 1);
  const restored = f.reopen();
  const records = await restored.list('message', f.owner);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, saved.id);
  assert.equal(f.creates, 1);
  assert.equal((await restored.flushPending(f.owner)).remaining, 0);
  assert.equal(restored.getSnapshot().pendingSync, 0);
});
test('offline local replies survive reopen and block destructive disconnect until sync confirms', async () => {
  const f = fixture();
  f.offline = true;
  const first = f.reopen();
  const saved = await first.createDurable<any>('message', { content: 'only local copy' }, f.owner);
  const restored = f.reopen();
  assert.equal((await restored.list('message', f.owner))[0].id, saved.id);
  assert.equal(restored.readCompleteness('message', f.owner), false);
  await assert.rejects(restored.disconnect(), /offline/);
  assert.equal(f.local.size, 1);
  assert.equal(f.creates, 1);
  f.offline = false;
  assert.equal((await restored.flushPending(f.owner)).remaining, 0);
  assert.equal(f.remote.size, 1);
});
test('owner changes prevent old-turn records from entering the new wallet', async () => {
  const f = fixture();
  const client = f.reopen();
  (client as any).enbox = { connectedDid: 'did:example:bob' };
  await assert.rejects(client.createDurable('message', { content: 'Alice context' }, f.owner), /wallet changed/);
  assert.equal(f.creates, 0);
});
test('a fresh pending version is retained when publication confirms an older version', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('trace', { status: 'running' }, f.owner);
  const original = (client as any).changePending.bind(client);
  let inject = true;
  (client as any).changePending = async (owner: string, change: any) => {
    if (inject) {
      inject = false;
      await client.updateDurable('trace', saved.id, { status: 'completed' }, owner);
    }
    return original(owner, change);
  };
  assert.equal((await client.flushPending(f.owner)).remaining, 1);
  assert.equal((await client.list('trace', f.owner))[0].status, 'completed');
  assert.equal((await client.flushPending(f.owner)).remaining, 0);
  assert.equal(f.creates, 1);
});

test('confirmed deletion clears the pending local copy instead of resurrecting it on reload or sync', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('memory', { content: 'Forget this pending memory.' }, f.owner);
  assert.equal(client.getSnapshot().pendingSync, 1);
  await client.remove('memory', saved.id, f.owner);
  assert.equal(f.local.size, 0);
  assert.equal(client.getSnapshot().pendingSync, 0);
  assert.deepEqual(await client.list('memory', f.owner), []);
  assert.equal((await client.flushPending(f.owner)).remaining, 0);
  assert.equal(f.remote.size, 0);
});

test('uncertain remote deletion retains local data until a successful retry confirms absence', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('message', { content: 'Pending reply.' }, f.owner);
  f.deleteLoss = true;
  await assert.rejects(client.remove('message', saved.id, f.owner), /reply lost/);
  assert.equal(f.local.size, 1);
  assert.equal(client.getSnapshot().pendingSync, 1);
  await client.remove('message', saved.id, f.owner);
  assert.equal(f.local.size, 0);
  assert.equal(client.getSnapshot().pendingSync, 0);
});
