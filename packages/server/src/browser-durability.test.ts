import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { ApiError } from '@briand/web/api';
import { BrowserDataClient, browserData } from '@briand/web/enbox-client';
import {
  errorCodeOf,
  errorText,
  isEntitlementErrorCode,
  isRenewalRequiredError,
  isTenantInactiveError,
  isTransientWorkspaceConnectError,
} from '@briand/web/error-text';
import { ChangeStream } from '@briand/web/change-stream';
import {
  importExternalConversationsBatch,
  inflateRawBytes,
  upsertExternalConversationToDwn,
} from '@briand/web/conversation-importer';
import { sanitizeProfileJson } from '@briand/web/profile-service';
import { executeCleanForget } from '@briand/web/purge-service';
import { buildConversationBundle } from '@briand/web/trace-bundle';
import {
  clearConversationDeletedReplyIds,
  DELETED_REPLY_MAX_AGE_MS,
  DELETED_REPLY_PRUNE_GRACE_MS,
  deletedRepliesStorageKey,
  MAX_DELETED_REPLY_ENTRIES_PER_OWNER,
  pruneDeletedReplyIdsForJobs,
  readDeletedReplyIds,
  recordDeletedReplyIds,
  type DeletedRepliesStorage,
} from '../../../apps/web/src/chat/deleted-messages.js';
import { hydrateNotebookText, planNotebookEdit } from '@briand/shared/notebook-crdt';

function fixture() {
  const owner = 'did:example:alice';
  const secrets = new Map<string, Uint8Array>();
  const local = new Map<string, any>();
  const remote = new Map<string, any>();
  let creates = 0,
    loss = false,
    deleteLoss = false,
    offline = false,
    authDisconnected = false,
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
    close: () => {},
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
          if (!input.from) return { records: [...local.values()], next: async () => undefined };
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
      agent: api.agent,
      getConnectionStatus: async () => ({ state: 'active' }),
      disconnect: async () => {
        authDisconnected = true;
      },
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
    get authDisconnected() {
      return authDisconnected;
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

test('offline read returns an already synchronized record with no pending writes', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('memory', { content: 'Already synced', category: 'fact' }, f.owner);
  assert.equal((await client.flushPending(f.owner)).remaining, 0);
  assert.equal(f.remote.has(saved.id), true);
  f.offline = true;
  const reopened = f.reopen();
  const rows = await reopened.list<any>('memory', f.owner);
  assert.deepEqual(
    rows.map(r => [r.id, r.content]),
    [[saved.id, 'Already synced']],
  );
  assert.equal(reopened.readCompleteness('memory', f.owner), false);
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
  assert.equal(f.authDisconnected, false);
  assert.equal(f.local.size, 1);
  assert.equal(f.creates, 1);
  f.offline = false;
  assert.equal((await restored.flushPending(f.owner)).remaining, 0);
  assert.equal(f.remote.size, 1);

  // Force disconnect succeeds even with pending local records while offline.
  f.offline = true;
  await restored.createDurable<any>('memory', { content: 'Unsynced note', category: 'fact' }, f.owner);
  await assert.rejects(restored.disconnect(), /offline/);
  assert.equal(f.authDisconnected, false);
  await restored.disconnect({ force: true });
  assert.equal(f.authDisconnected, true);
  assert.equal(restored.getSnapshot().phase, 'disconnected');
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

test('deleteMessages propagates complete and partial remote deletion failures, emits only confirmed deletions, and confirms 404 absence', async () => {
  const f = fixture();
  const client = f.reopen();
  const m1 = await client.createDurable<any>(
    'message',
    { conversationId: 'conv-1', role: 'user', content: 'Q' },
    f.owner,
  );
  const m2 = await client.createDurable<any>(
    'message',
    { conversationId: 'conv-1', role: 'assistant', content: 'A' },
    f.owner,
  );
  await client.flushPending(f.owner);
  assert.equal(f.remote.size, 2);

  const deletedEvents: string[] = [];
  const unsub = client.subscribeRecords(event => {
    if (event.deleted) deletedEvents.push(event.id);
  });

  try {
    // 1. Complete offline failure -> rejects, 0 deletion events, both rows retained.
    f.offline = true;
    await assert.rejects(client.deleteMessages('conv-1', [{ id: m2.id }, { id: m1.id }], f.owner), /offline/);
    assert.deepEqual(deletedEvents, []);
    assert.equal(f.remote.size, 2);
    assert.equal(f.local.size, 2);
    f.offline = false;

    // 2. Partial failure (newest m2 succeeds, older m1 fails) -> rejects, exactly 1 confirmed deletion event, m1 retained.
    const api = (client as any).enbox;
    const origUsing = api.using.bind(api);
    let failId: string | null = m1.id;
    let throw404ForId: string | null = null;
    api.using = () => {
      const inner = origUsing();
      return {
        records: {
          ...inner.records,
          delete: async (type: string, input: any) => {
            if (input.from && input.recordId === failId) throw new Error('simulated remote delete error');
            if (input.from && input.recordId === throw404ForId) {
              throw Object.assign(new Error('Not Found'), { status: { code: 404, detail: 'Not Found' } });
            }
            return inner.records.delete(type, input);
          },
        },
      };
    };

    await assert.rejects(
      client.deleteMessages('conv-1', [{ id: m2.id }, { id: m1.id }], f.owner),
      /simulated remote delete error/,
    );
    assert.deepEqual(deletedEvents, [m2.id]);
    assert.equal(f.remote.has(m2.id), false);
    assert.equal(f.remote.has(m1.id), true);
    assert.equal(f.local.has(m1.id), true);

    // 3. 404 from delete when row is STILL present remotely -> rejects with 0 extra deletion events.
    failId = null;
    throw404ForId = m1.id;
    await assert.rejects(client.deleteMessages('conv-1', [{ id: m1.id }], f.owner), /Not Found/);
    assert.deepEqual(deletedEvents, [m2.id]);
    assert.equal(f.local.has(m1.id), true);

    // 4. Already-absent remote row where delete throws 404 and remote read confirms absence -> succeeds once.
    f.remote.delete(m1.id);
    await client.deleteMessages('conv-1', [{ id: m1.id }], f.owner);
    assert.deepEqual(deletedEvents, [m2.id, m1.id]);
    assert.equal(f.local.size, 0);
    assert.equal(f.remote.size, 0);
  } finally {
    unsub();
  }
});

test('sanitizeProfileJson drops unsafe website schemes on read while keeping http/https URLs', () => {
  assert.equal(sanitizeProfileJson({ displayName: 'Alice', website: 'javascript:alert(1)' }).website, undefined);
  assert.equal(sanitizeProfileJson({ displayName: 'Alice', website: '  JAVASCRIPT:alert(1) ' }).website, undefined);
  assert.equal(
    sanitizeProfileJson({ displayName: 'Alice', website: 'data:text/html,<script>alert(1)</script>' }).website,
    undefined,
  );
  assert.equal(sanitizeProfileJson({ displayName: 'Alice', website: 'vbscript:msgbox(1)' }).website, undefined);
  assert.equal(sanitizeProfileJson({ displayName: 'Alice', website: 'not-a-valid-url' }).website, undefined);
  assert.equal(
    sanitizeProfileJson({ displayName: 'Alice', website: 'https://alice.example.com/bio' }).website,
    'https://alice.example.com/bio',
  );
  assert.equal(
    sanitizeProfileJson({ displayName: 'Alice', website: 'http://alice.example.com' }).website,
    'http://alice.example.com',
  );
});

test('ChangeStream clears pending debounce timers and gathered events in end() so Account A events never fire into Account B', async () => {
  const controllers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const stream = new ChangeStream({
    debounceMs: 40,
    openStream: async (owner, signal) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controllers.set(owner, controller);
          signal.addEventListener(
            'abort',
            () => {
              try {
                controller.close();
              } catch {}
            },
            { once: true },
          );
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });

  const receivedA: unknown[] = [];
  const receivedB: unknown[] = [];
  const encoder = new TextEncoder();

  const unsubA = stream.watch('did:dht:alice', 'reviews', detail => receivedA.push(detail));
  await new Promise(resolve => setTimeout(resolve, 10));

  // Push a debounced Account A event (buffered for 40ms)
  controllers
    .get('did:dht:alice')
    ?.enqueue(encoder.encode('event: change\ndata: {"topic":"reviews","reviews":[{"id":"alice-secret-review"}]}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 10));

  // Immediately switch to Account B before Account A's 40ms debounce timer fires!
  unsubA();
  const unsubB = stream.watch('did:dht:bob', 'reviews', detail => receivedB.push(detail));

  // Wait past debounce window — Account B MUST NEVER receive Account A's buffered review!
  await new Promise(resolve => setTimeout(resolve, 80));
  unsubB();

  assert.deepEqual(receivedA, []);
  assert.deepEqual(receivedB, [], 'Account A buffered SSE event must never fire into Account B');
});

test('forgetMemory and executeCleanForget pin expectedOwner so a mid-forget wallet switch cannot delete records from another account', async () => {
  const f = fixture();
  const client = f.reopen();
  const saved = await client.createDurable<any>('memory', { content: 'Alice memory' }, f.owner);
  // Switch active wallet to Bob
  (client as any).enbox = { connectedDid: 'did:example:bob' };
  await assert.rejects(client.forgetMemory(saved.id, f.owner), /wallet changed/);
  assert.equal(f.local.size, 1, 'Switched wallet must not delete record');

  // Verify executeCleanForget passes owner to forgetMemory and refuses when wallet switches mid-forget
  const origGetSnapshot = browserData.getSnapshot;
  const origRecordTombstone = browserData.recordPurgeTombstone;
  const origForgetMemory = browserData.forgetMemory;
  const origLocalAccess = browserData.localAccess;
  const forgetCalls: Array<{ id: string; owner?: string }> = [];
  let activeDid = 'did:dht:alice-purge';
  try {
    (browserData as any).getSnapshot = () => ({ phase: 'connected', did: activeDid, connection: 'active' });
    (browserData as any).recordPurgeTombstone = async () => {
      // Wallet switches to Bob right after tombstone write, before /background/forget and forgetMemory!
      activeDid = 'did:dht:bob-purge';
      return {
        schemaVersion: 1,
        purgeId: 'purge-1',
        targetType: 'memory',
        targetDigest: '0'.repeat(64),
        cascadedDigests: [],
        createdAt: new Date().toISOString(),
        actorSpiffeId: 'spiffe://enbox.id/owner/0123456789abcdef/coordinator/browser-workspace',
      };
    };
    (browserData as any).localAccess = async (expected?: string) => {
      if (expected && expected !== activeDid) throw new Error('The connected wallet changed.');
      throw new Error('Should not reach gateway for switched wallet');
    };
    (browserData as any).forgetMemory = async (id: string, expectedOwner?: string) => {
      forgetCalls.push({ id, owner: expectedOwner });
      if (expectedOwner && expectedOwner !== activeDid) throw new Error('The connected wallet changed.');
    };

    await assert.rejects(
      () =>
        executeCleanForget(
          {
            algorithm: 'inverse-dependency/v1',
            target: { type: 'memory', id: 'mem-1' },
            primaryMemoryIds: ['mem-1'],
            derivedMemoryIds: ['mem-derived-1'],
            allMemoryIds: ['mem-1', 'mem-derived-1'],
            messageIds: [],
            indexSourceIds: ['mem-1', 'mem-derived-1'],
            estimatedIndexPassages: 0,
            summaryText: 'Test',
          },
          'did:dht:alice-purge',
        ),
      /wallet changed/,
    );
    assert.deepEqual(forgetCalls, [
      { id: 'mem-derived-1', owner: 'did:dht:alice-purge' },
      { id: 'mem-1', owner: 'did:dht:alice-purge' },
    ]);
  } finally {
    (browserData as any).getSnapshot = origGetSnapshot;
    (browserData as any).recordPurgeTombstone = origRecordTombstone;
    (browserData as any).forgetMemory = origForgetMemory;
    (browserData as any).localAccess = origLocalAccess;
  }
});

test('conversation importer stops cleanly on abort or owner switch and inflateRawBytes enforces decompression size cap', async () => {
  // 1. Decompression bomb cap in inflateRawBytes
  const uncompressed = new Uint8Array(2 * 1024 * 1024); // 2 MiB of zeroes compresses tiny
  const deflated = new Uint8Array(deflateRawSync(uncompressed));
  assert.ok(deflated.byteLength < 10_000, 'Compressed fixture should be highly compressible');
  await assert.rejects(() => inflateRawBytes(deflated, 256 * 1024), /decompression safety limit/i);
  // Under cap succeeds cleanly
  const okSmall = await inflateRawBytes(new Uint8Array(deflateRawSync(new TextEncoder().encode('hello world'))), 1024);
  assert.equal(new TextDecoder().decode(okSmall), 'hello world');

  // 2. Abort & owner switch stop importing into Account B's DWN
  const origGetSnapshot = browserData.getSnapshot;
  const origReadLocalState = browserData.readLocalState;
  const origList = browserData.list;
  const origCreateDurable = browserData.createDurable;
  const origWriteLocalState = browserData.writeLocalState;
  const origFlushPending = browserData.flushPending;
  const createdForOwners: string[] = [];
  let activeDid = 'did:dht:alice-import';

  try {
    (browserData as any).getSnapshot = () => ({ phase: 'connected', did: activeDid, connection: 'active' });
    (browserData as any).readLocalState = async () => ({});
    (browserData as any).list = async () => [];
    (browserData as any).writeLocalState = async () => {};
    (browserData as any).flushPending = async () => ({ remaining: 0 });
    (browserData as any).createDurable = async (_type: string, data: any, owner: string) => {
      createdForOwners.push(owner);
      // Simulate account switch right after first conversation starts
      if (createdForOwners.length === 1) {
        activeDid = 'did:dht:bob-import';
      }
      return { id: `rec-${createdForOwners.length}`, ...data };
    };

    const resSwitched = await importExternalConversationsBatch(
      [
        {
          externalId: 'c1',
          title: 'Conv 1',
          source: 'claude',
          messages: [{ role: 'user', content: 'Hello from Alice' }],
        },
        {
          externalId: 'c2',
          title: 'Conv 2',
          source: 'claude',
          messages: [{ role: 'user', content: 'Must not go to Bob' }],
        },
      ],
      undefined,
      { expectedOwner: 'did:dht:alice-import' },
    );
    assert.equal(resSwitched.aborted, true);
    assert.equal(createdForOwners.includes('did:dht:bob-import'), false, 'Must never write into Account B');

    // Aborted signal stops immediately with zero writes
    activeDid = 'did:dht:alice-import';
    createdForOwners.length = 0;
    const ac = new AbortController();
    ac.abort();
    const resAborted = await upsertExternalConversationToDwn(
      {
        externalId: 'c3',
        title: 'Aborted',
        source: 'chatgpt',
        messages: [{ role: 'user', content: 'Should not write' }],
      },
      { signal: ac.signal, expectedOwner: 'did:dht:alice-import' },
    );
    assert.equal(resAborted, null);
    assert.equal(createdForOwners.length, 0);
  } finally {
    (browserData as any).getSnapshot = origGetSnapshot;
    (browserData as any).readLocalState = origReadLocalState;
    (browserData as any).list = origList;
    (browserData as any).createDurable = origCreateDurable;
    (browserData as any).writeLocalState = origWriteLocalState;
    (browserData as any).flushPending = origFlushPending;
  }
});

test('hydrateNotebookText and planNotebookEdit throw on corrupt/non-envelope deltas instead of silently dropping content', () => {
  const corruptDelta = { recordId: 'delta-bad-1', bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) };
  assert.throws(() => hydrateNotebookText([corruptDelta]), /Failed to apply notebook delta delta-bad-1/);
  assert.throws(
    () => planNotebookEdit([corruptDelta], { mode: 'append', text: 'More notes' }),
    /Failed to apply notebook delta delta-bad-1/,
  );

  // Valid round-trip still works cleanly
  const created = planNotebookEdit([], { mode: 'create', text: 'Initial note' });
  try {
    assert.ok(created.delta);
    assert.equal(hydrateNotebookText([{ recordId: 'delta-1', bytes: created.delta }]), 'Initial note');
  } finally {
    created.destroy();
  }
});

test('buildConversationBundle redacts API keys, Bearer tokens, secret keys, and JWK private fields across messages, traces, and memories', () => {
  const secretSk = 'sk-proj-abc1234567890SECRETKEYXYZ';
  const secretGh = 'ghp_1234567890abcdefghijklmnop';
  const secretAws = 'AKIAIOSFODNN7EXAMPLE';
  const secretBearer = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureSecret123';
  const secretPassword = 'super-secret-password-99';
  const secretToken = 'opaque-session-token-xyz';
  const secretJwkD = 'private-jwk-d-material-1234567890';
  const secretJwkK = 'symmetric-jwk-k-material-1234567890';

  const result = buildConversationBundle(
    {
      owner: 'did:example:alice',
      conversation: {
        id: 'conv-1',
        title: `Debug ${secretSk}`,
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      safeMessages: [
        {
          id: 'm1',
          role: 'user',
          content: `Keys: ${secretSk}, ${secretGh}, ${secretAws}, Authorization: Bearer ${secretBearer}`,
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
      traces: [
        {
          schemaVersion: 1,
          traceId: 'trace-1',
          kind: 'assistant.turn',
          conversationId: 'conv-1',
          status: 'completed',
          usage: { promptTokens: 120, completionTokens: 45, totalTokens: 165 },
          createdAt: '2026-12-20T00:00:00Z',
          extra: {
            password: secretPassword,
            token: secretToken,
            oauthToken: secretToken,
            jwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-x-value', d: secretJwkD },
            symKey: { kty: 'oct', k: secretJwkK },
          },
        } as any,
      ],
      linkedJobs: [],
      linkedApps: [],
      linkedAppVersions: [],
      linkedMemories: [
        {
          id: 'mem-1',
          category: 'fact',
          content: `GitHub token ${secretGh} and Bearer ${secretBearer}`,
          updatedAt: '2026-12-20T00:00:00Z',
        },
      ],
      linkedReviews: [],
      linkedReceipts: [],
    },
    {
      rating: 'down',
      note: `Failed with key ${secretAws}`,
      includeDiagnostics: true,
      feedbackId: 'fb-redact-test',
      submittedAt: '2026-12-20T00:00:00Z',
    },
  );

  for (const leak of [
    secretSk,
    secretGh,
    secretAws,
    secretBearer,
    secretPassword,
    secretToken,
    secretJwkD,
    secretJwkK,
  ]) {
    assert.equal(result.json.includes(leak), false, `serialized JSON must not leak ${leak}`);
    assert.equal(JSON.stringify(result.bundle).includes(leak), false, `bundle object must not leak ${leak}`);
  }

  const trace = result.bundle.traces?.[0] as any;
  assert.deepEqual(trace.usage, { promptTokens: 120, completionTokens: 45, totalTokens: 165 });
  assert.equal(trace.extra.password, '[redacted]');
  assert.equal(trace.extra.token, '[redacted]');
  assert.equal(trace.extra.oauthToken, '[redacted]');
  assert.equal(trace.extra.jwk.x, 'public-x-value');
  assert.equal(trace.extra.jwk.d, '[redacted]');
  assert.equal(trace.extra.symKey.k, '[redacted]');
  assert.ok(String((result.bundle.messages?.[0] as any).content).includes('Bearer [redacted]'));
});

test('buildConversationBundle redacts JSON-encoded tool arguments, URL credentials/query secrets, Basic auth, stringified RSA JWKs, and preserves inline error context', () => {
  const secrets = [
    'custom_secret_987654321',
    'hunter2secret',
    'tok_999888777',
    'opaque_tok_12345',
    'my_secret_value_123',
    'my_top_secret',
    'secret_tok_123',
    'my_key_999',
    'abc123456',
    'oauth_code_123',
    'supersecretpass',
    'YWxpY2U6cGFzcw==',
    'dXNlcjpwYXNz',
    'rsa-priv-d-secret',
    'rsa-priv-p-secret',
    'rsa-priv-q-secret',
    'rsa-priv-dp-secret',
    'rsa-priv-dq-secret',
    'rsa-priv-qi-secret',
    'mysecret123456',
    'at_123456789',
  ];

  const rsaJwkJson = JSON.stringify({
    kty: 'RSA',
    n: 'rsa-pub-modulus',
    e: 'AQAB',
    d: 'rsa-priv-d-secret',
    p: 'rsa-priv-p-secret',
    q: 'rsa-priv-q-secret',
    dp: 'rsa-priv-dp-secret',
    dq: 'rsa-priv-dq-secret',
    qi: 'rsa-priv-qi-secret',
  });

  const result = buildConversationBundle(
    {
      owner: 'did:example:alice',
      conversation: {
        id: 'conv-redact-2',
        title: 'API debugging',
        createdAt: '2026-12-20T00:00:00Z',
        updatedAt: '2026-12-20T00:00:00Z',
      },
      safeMessages: [
        {
          id: 'm-url',
          role: 'user',
          content:
            'GET https://api.example.com/v1/items?token=secret_tok_123&key=my_key_999&apikey=abc123456&code=oauth_code_123&page=2',
          createdAt: '2026-12-20T00:00:00Z',
        },
        {
          id: 'm-auth',
          role: 'user',
          content:
            'Connect https://alice:supersecretpass@host/v1 with Authorization: Basic YWxpY2U6cGFzcw== or Basic dXNlcjpwYXNz (Basic authentication docs)',
          createdAt: '2026-12-20T00:00:00Z',
        },
        {
          id: 'm-assign',
          role: 'assistant',
          content: 'Error loading config: API_KEY=mysecret123456 on line 42',
          createdAt: '2026-12-20T00:00:00Z',
        },
        {
          id: 'm-query-assign',
          role: 'assistant',
          content: 'Failed GET https://api.example.com/v1?access_token=at_123456789&page=2',
          createdAt: '2026-12-20T00:00:00Z',
        },
        {
          id: 'm-embedded-rsa',
          role: 'assistant',
          content: `Truncated key dump: ${rsaJwkJson.slice(0, -1)}`,
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
      traces: [
        {
          schemaVersion: 1,
          traceId: 'trace-redact-2',
          kind: 'assistant.turn',
          conversationId: 'conv-redact-2',
          status: 'completed',
          createdAt: '2026-12-20T00:00:00Z',
          rounds: [
            {
              toolCalls: [
                {
                  name: 'call_api',
                  arguments: JSON.stringify({
                    apiKey: 'custom_secret_987654321',
                    password: 'hunter2secret',
                    access_token: 'tok_999888777',
                    token: 'opaque_tok_12345',
                    api_key: 'my_secret_value_123',
                    secret: 'my_top_secret',
                    endpoint: 'https://api.example.com/v1?token=secret_tok_123&page=2',
                  }),
                },
              ],
              rawOutput: rsaJwkJson,
            },
          ],
        } as any,
      ],
      linkedJobs: [],
      linkedApps: [],
      linkedAppVersions: [],
      linkedMemories: [],
      linkedReviews: [],
      linkedReceipts: [],
    },
    {
      rating: 'down',
      note: 'Embedded JSON: {"apiKey":"custom_secret_987654321","password":"hunter2secret"}',
      includeDiagnostics: true,
      feedbackId: 'fb-redact-test-2',
      submittedAt: '2026-12-20T00:00:00Z',
    },
  );

  for (const leak of secrets) {
    assert.equal(result.json.includes(leak), false, `serialized JSON must not leak ${leak}`);
  }

  const msgs = result.bundle.messages as Array<{ id: string; content: string }>;
  assert.equal(
    msgs.find(m => m.id === 'm-url')?.content,
    'GET https://api.example.com/v1/items?token=[redacted]&key=[redacted]&apikey=[redacted]&code=[redacted]&page=2',
  );
  assert.equal(
    msgs.find(m => m.id === 'm-auth')?.content,
    'Connect https://[redacted]@host/v1 with Authorization: Basic [redacted] or Basic [redacted] (Basic authentication docs)',
  );
  assert.equal(msgs.find(m => m.id === 'm-assign')?.content, 'Error loading config: API_KEY=[redacted] on line 42');
  assert.equal(
    msgs.find(m => m.id === 'm-query-assign')?.content,
    'Failed GET https://api.example.com/v1?access_token=[redacted]&page=2',
  );
  const embeddedRsa = msgs.find(m => m.id === 'm-embedded-rsa')?.content ?? '';
  assert.ok(embeddedRsa.includes('"n":"rsa-pub-modulus"'));
  assert.ok(embeddedRsa.includes('"p":"[redacted]"'));
  assert.ok(embeddedRsa.includes('"qi":"[redacted]"'));

  const round = (result.bundle.traces?.[0] as any).rounds[0];
  const parsedArgs = JSON.parse(round.toolCalls[0].arguments);
  assert.deepEqual(parsedArgs, {
    apiKey: '[redacted]',
    password: '[redacted]',
    access_token: '[redacted]',
    token: '[redacted]',
    api_key: '[redacted]',
    secret: '[redacted]',
    endpoint: 'https://api.example.com/v1?token=[redacted]&page=2',
  });
  const parsedRsa = JSON.parse(round.rawOutput);
  assert.deepEqual(parsedRsa, {
    kty: 'RSA',
    n: 'rsa-pub-modulus',
    e: 'AQAB',
    d: '[redacted]',
    p: '[redacted]',
    q: '[redacted]',
    dp: '[redacted]',
    dq: '[redacted]',
    qi: '[redacted]',
  });
});

test('error-text classifies ApiError, entitlement, transient connect, tenant-inactive, and renewal errors cleanly', () => {
  const llmApiErr = new ApiError('Plan ended', 402, [], 'LLM_CREDITS_REQUIRED');
  assert.equal(errorCodeOf(llmApiErr), 'LLM_CREDITS_REQUIRED');
  assert.equal(isEntitlementErrorCode(errorCodeOf(llmApiErr)), true);
  assert.match(errorText(llmApiErr), /Private AI plan has ended.*Plan & Usage/i);
  assert.doesNotMatch(errorText(llmApiErr), /\$\d|credits/i);

  const weeklyLimitErr = new ApiError('Weekly limit', 402, [], 'WEEKLY_LIMIT_REACHED', {
    bucket: 'private_ai',
    resetsAt: '2026-01-12T00:00:00.000Z',
  });
  assert.equal(errorCodeOf(weeklyLimitErr), 'WEEKLY_LIMIT_REACHED');
  assert.equal(isEntitlementErrorCode(errorCodeOf(weeklyLimitErr)), true);
  assert.match(errorText(weeklyLimitErr), /Private AI allowance/i);
  assert.doesNotMatch(errorText(weeklyLimitErr), /\$\d|credits/i);

  const vmPlainErr = Object.assign(new Error('Plan missing'), { code: 'VM_SEAT_REQUIRED' });
  assert.equal(errorCodeOf(vmPlainErr), 'VM_SEAT_REQUIRED');
  assert.equal(isEntitlementErrorCode(errorCodeOf(vmPlainErr)), true);
  assert.match(errorText(vmPlainErr), /active workspace plan.*Plan & Usage/i);
  assert.doesNotMatch(errorText(vmPlainErr), /\$\d|credits/i);

  assert.match(errorText(Object.assign(new Error('Quota'), { status: 507 })), /storage is full/i);
  assert.match(errorText(Object.assign(new Error('Too big'), { code: 'DWN_PAYLOAD_TOO_LARGE' })), /too large/i);
  assert.match(errorText(new ApiError('Container starting', 503, [], 'SERVICE_WAKING')), /waking up/i);
  assert.match(errorText(new ApiError('Too many requests', 429)), /wait a moment/i);
  assert.match(
    errorText(new Error('Could not redeem invite (400): Invite exhausted or invalid')),
    /invalid, already used, or expired/i,
  );

  for (const transient of [
    new ApiError('Bad gateway', 502),
    new ApiError('Service waking', 503, [], 'SERVICE_WAKING'),
    new ApiError('Gateway timeout', 504),
    new ApiError('Identity propagating', 503, [], 'WORKSPACE_IDENTITY_UNAVAILABLE'),
    new ApiError('DWN propagating', 503, [], 'WORKSPACE_DWN_UNAVAILABLE'),
    new ApiError('Auth unavailable', 503, [], 'WORKSPACE_AUTH_UNAVAILABLE'),
    new ApiError('Auth busy', 503, [], 'WORKSPACE_AUTH_BUSY'),
    new TypeError('Failed to fetch'),
    new Error('Briand could not be reached.', { cause: new TypeError('Failed to fetch') }),
    new Error('Worker container cf-wkr-1 failed internal health check after start.'),
    new Error('Container still starting'),
  ]) {
    assert.equal(isTransientWorkspaceConnectError(transient), true, String(transient));
  }

  const cancelled = Object.assign(new Error('User cancelled connect'), { name: 'ConnectDeniedError' });
  for (const permanent of [
    new ApiError('Plan missing', 402, [], 'VM_SEAT_REQUIRED'),
    new ApiError('Plan ended', 402, [], 'LLM_CREDITS_REQUIRED'),
    new ApiError('Weekly limit', 402, [], 'WEEKLY_LIMIT_REACHED'),
    new ApiError('Plan expired', 402, [], 'AI_PLAN_EXPIRED'),
    new ApiError('Unauthorized', 401),
    new ApiError('Forbidden', 403),
    new ApiError('Conflict', 409),
    new ApiError('Suspended', 403, [], 'ACCOUNT_SUSPENDED'),
    new ApiError('Inactive node', 403, [], 'WORKSPACE_TENANT_INACTIVE'),
    new Error('DID did:dht:abc is not an active tenant.'),
    new ApiError('Revoked', 401, [], 'WORKSPACE_MANAGEMENT_REVOKED'),
    cancelled,
  ]) {
    assert.equal(isTransientWorkspaceConnectError(permanent), false, String(permanent));
  }

  const inactiveErr = new Error('DID did:dht:abc is not an active tenant.');
  const suspendedErr = new Error('Tenant did:dht:abc is suspended.');
  const inactiveApiErr = new ApiError('Enbox Node inactive', 403, [], 'WORKSPACE_TENANT_INACTIVE');
  assert.equal(isTenantInactiveError(inactiveErr), true);
  assert.equal(isTenantInactiveError(suspendedErr), true);
  assert.equal(isTenantInactiveError(inactiveApiErr), true);
  assert.equal(isRenewalRequiredError(inactiveErr), false);
  assert.equal(isRenewalRequiredError(inactiveApiErr), false);
  assert.match(errorText(inactiveErr), /Enbox Node isn’t active.*Enbox Wallet/i);
  assert.doesNotMatch(errorText(inactiveErr), /\$\d|credits/i);
  assert.match(errorText(suspendedErr), /Enbox Node isn’t active/i);

  const renewErr = new Error('Renew your wallet access to enable workspace controls.');
  const revokedApiErr = new ApiError('Revoked', 401, [], 'WORKSPACE_MANAGEMENT_REVOKED');
  assert.equal(isRenewalRequiredError(renewErr), true);
  assert.equal(isRenewalRequiredError(revokedApiErr), true);
  assert.equal(isTenantInactiveError(renewErr), false);
  assert.match(errorText(revokedApiErr), /Renew wallet access/i);
});

test('deleted reply ID persistence scopes by owner/conversation, stores no message text, and prunes cleanly', () => {
  const backing = new Map<string, string>();
  const storage: DeletedRepliesStorage = {
    getItem: key => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value);
    },
    removeItem: key => {
      backing.delete(key);
    },
  };
  const ownerA = 'did:example:alice';
  const ownerB = 'did:example:bob';
  const t0 = 1_000_000;

  assert.equal(
    recordDeletedReplyIds(
      ownerA,
      'conv-1',
      [
        { id: 'msg-u1', logicalId: 'job-1-user', role: 'user' },
        { id: 'msg-a1', logicalId: 'job-1-assistant', role: 'assistant' },
      ],
      t0,
      storage,
    ),
    true,
  );
  assert.equal(
    recordDeletedReplyIds(ownerA, 'conv-1', [{ id: 'msg-u2', logicalId: 'job-2-user', role: 'user' }], t0, storage),
    false,
  );

  const raw = backing.get(deletedRepliesStorageKey(ownerA)) ?? '';
  assert.ok(raw.includes('msg-a1') && raw.includes('job-1-assistant'));
  assert.ok(!raw.includes('msg-u1') && !raw.includes('job-1-user'));
  assert.deepEqual(readDeletedReplyIds(ownerA, 'conv-1', t0, storage).sort(), ['job-1-assistant', 'msg-a1']);
  assert.deepEqual(readDeletedReplyIds(ownerA, 'conv-2', t0, storage), []);
  assert.deepEqual(readDeletedReplyIds(ownerB, 'conv-1', t0, storage), []);

  const jobWithReply = {
    status: 'succeeded',
    result: { assistantMessage: { id: 'msg-a1', logicalId: 'job-1-assistant', role: 'assistant', content: 'hidden' } },
  } as any;
  assert.equal(
    pruneDeletedReplyIdsForJobs(ownerA, [jobWithReply], t0 + DELETED_REPLY_PRUNE_GRACE_MS + 10_000, storage),
    false,
  );
  assert.deepEqual(readDeletedReplyIds(ownerA, 'conv-1', t0 + DELETED_REPLY_PRUNE_GRACE_MS + 10_000, storage).sort(), [
    'job-1-assistant',
    'msg-a1',
  ]);

  assert.equal(pruneDeletedReplyIdsForJobs(ownerA, [], t0 + DELETED_REPLY_PRUNE_GRACE_MS - 1, storage), false);
  assert.equal(pruneDeletedReplyIdsForJobs(ownerA, [], t0 + DELETED_REPLY_PRUNE_GRACE_MS + 1, storage), true);
  assert.equal(backing.has(deletedRepliesStorageKey(ownerA)), false);

  recordDeletedReplyIds(ownerA, 'conv-1', [{ id: 'msg-old', role: 'assistant' }], t0, storage);
  assert.deepEqual(readDeletedReplyIds(ownerA, 'conv-1', t0 + DELETED_REPLY_MAX_AGE_MS + 1, storage), []);
  assert.equal(pruneDeletedReplyIdsForJobs(ownerA, [jobWithReply], t0 + DELETED_REPLY_MAX_AGE_MS + 1, storage), true);
  assert.equal(backing.has(deletedRepliesStorageKey(ownerA)), false);

  for (let i = 0; i < MAX_DELETED_REPLY_ENTRIES_PER_OWNER + 15; i++) {
    recordDeletedReplyIds(ownerA, `conv-${i}`, [{ id: `msg-${i}`, role: 'assistant' }], t0 + i, storage);
  }
  const capped = JSON.parse(backing.get(deletedRepliesStorageKey(ownerA)) ?? '{}') as Record<
    string,
    Record<string, number>
  >;
  const totalStored = Object.values(capped).reduce((sum, bucket) => sum + Object.keys(bucket).length, 0);
  assert.equal(totalStored, MAX_DELETED_REPLY_ENTRIES_PER_OWNER);
  assert.deepEqual(readDeletedReplyIds(ownerA, 'conv-0', t0 + 200, storage), []);
  assert.deepEqual(readDeletedReplyIds(ownerA, `conv-${MAX_DELETED_REPLY_ENTRIES_PER_OWNER + 14}`, t0 + 200, storage), [
    `msg-${MAX_DELETED_REPLY_ENTRIES_PER_OWNER + 14}`,
  ]);

  clearConversationDeletedReplyIds(ownerA, `conv-${MAX_DELETED_REPLY_ENTRIES_PER_OWNER + 14}`, storage);
  assert.deepEqual(
    readDeletedReplyIds(ownerA, `conv-${MAX_DELETED_REPLY_ENTRIES_PER_OWNER + 14}`, t0 + 200, storage),
    [],
  );
});
