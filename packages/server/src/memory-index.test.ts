import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { LocalMemoryIndex, extractIndexFacets, chunkIndexText, type IndexSource } from '@briand/web/memory-index';
import { applyBrowserIndexEvent, refreshBrowserIndex, type IndexDataDependencies } from '@briand/web/index-data';
const protocol = 'https://example.test/protocols/contacts';
const messageProtocol = 'https://briand.app/modules/briand/v1';
const source = (recordId: string, text: string, extra: Partial<IndexSource> = {}): IndexSource => ({
  recordId,
  protocol,
  path: 'record',
  kind: 'record',
  trust: 'user',
  text,
  updatedAt: '2026-11-05T12:00:00Z',
  ...extra,
});
const open = (factory: IDBFactory, owner = 'did:jwk:alice') =>
  LocalMemoryIndex.open(owner, { indexedDB: factory, databaseName: 'test-memory-index' });

test('local index persists chunks, ranks relevant user facts, and isolates wallet profiles', async () => {
  const db = new IDBFactory();
  let alice = await open(db);
  const bob = await open(db, 'did:jwk:bob');
  try {
    await alice.setAuthorizedProtocols([protocol, messageProtocol]);
    await bob.setAuthorizedProtocols([protocol]);
    await alice.reconcileScope(
      'records',
      [
        source('garden', 'Building a garden shed with cedar timber.'),
        source('travel', 'Planning a trip to Japan.'),
        source('assistant', 'Building a garden shed with cedar timber.', { trust: 'assistant', kind: 'message' }),
      ],
      { complete: true },
    );
    await bob.reconcileScope('records', [source('garden', 'Bob is planning a different garden project.')], {
      complete: true,
    });
    const result = await alice.search('garden shed');
    assert.equal(result.hits[0].recordId, 'garden');
    assert.equal(result.hits[0].trust, 'user');
    assert.equal(result.coverage.complete, true);
    assert.ok(result.hits.every(hit => !hit.text.includes('Bob')));
    assert.ok((await bob.search('Japan')).hits.length === 0);
    alice.close();
    alice = await open(db);
    assert.equal((await alice.search('cedar')).hits[0].recordId, 'garden');
  } finally {
    alice.close();
    bob.close();
  }
});

test('updates replace stale chunks, complete reconciliation removes deleted sources, partial scopes stay honest', async () => {
  const db = new IDBFactory();
  const index = await open(db);
  try {
    await index.setAuthorizedProtocols([protocol]);
    await index.reconcileScope(
      'contacts',
      [source('alex', 'Alex prefers tea.'), source('sam', 'Sam prefers coffee.')],
      { complete: true },
    );
    await index.upsertSources([source('alex', 'Alex now prefers sparkling water.', { version: 'new-cid' })], {
      scope: 'contacts',
    });
    assert.equal((await index.search('tea')).hits.length, 0);
    assert.equal((await index.search('sparkling')).hits[0].version, 'new-cid');
    assert.equal((await index.search('coffee')).hits.length, 1);
    assert.equal((await index.search('')).coverage.complete, false);
    await index.reconcileScope('contacts', [source('alex', 'Alex now prefers sparkling water.')], { complete: true });
    assert.equal((await index.search('coffee')).hits.length, 0);
    await index.removeSource(protocol, 'alex');
    assert.equal((await index.search('sparkling')).hits.length, 0);
  } finally {
    index.close();
  }
});

test('structured fields, normalized entities, dates and provenance support bounded local recall', async () => {
  const db = new IDBFactory();
  const index = await open(db);
  try {
    await index.setAuthorizedProtocols([protocol]);
    await index.reconcileScope(
      'contacts',
      [
        source('alex', '', {
          title: 'Contact',
          data: {
            name: 'Alex Chen',
            emails: ['Alex@Example.COM'],
            phone: '+1 (415) 555-0100',
            appointment: '2026-11-10T09:00:00Z',
            password: 'do-not-index-this',
          },
          conversationId: 'origin-chat',
        }),
        source('old', '', { data: { name: 'Old Contact', appointment: '2020-01-01' } }),
      ],
      { complete: true },
    );
    const email = await index.search('alex@example.com');
    assert.equal(email.hits[0].recordId, 'alex');
    assert.equal(email.hits[0].conversationId, 'origin-chat');
    assert.deepEqual(email.hits[0].entities.emails, ['alex@example.com']);
    assert.ok(email.hits[0].entities.phones.includes('+14155550100'));
    assert.equal((await index.search('+1 415 555 0100')).hits[0].recordId, 'alex');
    assert.deepEqual(
      (await index.search('', { after: '2026-11-01', before: '2026-12-01' })).hits.map(hit => hit.recordId),
      ['alex'],
    );
    assert.deepEqual(
      (await index.search('', { field: { path: 'name', value: 'alex chen' } })).hits.map(hit => hit.recordId),
      ['alex'],
    );
    assert.equal((await index.search('do-not-index-this')).hits.length, 0);
  } finally {
    index.close();
  }
});

test('revocation removes indexed content and clearing one profile leaves other profiles intact', async () => {
  const db = new IDBFactory();
  let alice = await open(db);
  const bob = await open(db, 'did:jwk:bob');
  try {
    await alice.setAuthorizedProtocols([protocol]);
    await bob.setAuthorizedProtocols([protocol]);
    await alice.upsertSources([source('private', 'Alice private notebook.')]);
    await bob.upsertSources([source('private', 'Bob private notebook.')]);
    await alice.setAuthorizedProtocols([]);
    assert.equal((await alice.search('notebook')).hits.length, 0);
    await assert.rejects(alice.upsertSources([source('blocked', 'Must not be indexed.')]), /not authorized/);
    alice.close();
    alice = await open(db);
    assert.equal((await alice.search('notebook')).hits.length, 0);
    await alice.clear();
    assert.equal((await bob.search('notebook')).hits[0].text, 'Bob private notebook.');
  } finally {
    alice.close();
    bob.close();
  }
});

test('assistant content can be excluded before ranking and oversized source coverage is explicit', async () => {
  const db = new IDBFactory();
  const index = await open(db);
  try {
    await index.setAuthorizedProtocols([protocol]);
    await index.reconcileScope(
      'messages',
      [
        source('ai', 'Cedar Cedar Cedar.', { trust: 'assistant', kind: 'message' }),
        source('user', 'The ongoing project is named Cedar.', { kind: 'memory' }),
        source('large', 'x'.repeat(40000)),
      ],
      { complete: true },
    );
    const result = await index.search('Cedar', { includeAssistant: false, kinds: ['memory'], path: 'record' });
    assert.deepEqual(
      result.hits.map(hit => hit.recordId),
      ['user'],
    );
    assert.equal(result.coverage.truncatedSources, 1);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.scopeLimited, true);
    assert.deepEqual((await index.search('Cedar', { limit: 0 })).hits, []);
  } finally {
    index.close();
  }
});

test('chunking and entity extraction are deterministic and do not manufacture names from prose', () => {
  const text = 'Long source paragraph. '.repeat(200);
  const chunks = chunkIndexText(text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 1600));
  const facets = extractIndexFacets('My project is named Cedar. alex@example.com');
  assert.deepEqual(facets.entities.projects, ['cedar']);
  assert.deepEqual(facets.entities.names, []);
});

test('structured identity and organization stay together across chunk boundaries', async () => {
  const db = new IDBFactory();
  const index = await open(db);
  try {
    await index.setAuthorizedProtocols([protocol]);
    await index.upsertSources([
      source('alex', '', {
        data: {
          name: 'Alex Chen',
          biography: 'History. '.repeat(210),
          organization: 'Cedar Research',
          phones: [{ value: '+1 (415) 555-0100' }],
        },
      }),
    ]);
    const hit = (await index.search('Where does Alex work?')).hits[0];
    assert.equal(hit.recordId, 'alex');
    assert.match(hit.text, /name: Alex Chen/);
    assert.match(hit.text, /organization: Cedar Research/);
    assert.ok(hit.entities.phones.includes('+14155550100'));
    assert.ok(hit.text.length <= 1500);
  } finally {
    index.close();
  }
});

test('revocation and profile clearing remove data written through another tab', async () => {
  const db = new IDBFactory();
  const first = await open(db);
  const second = await open(db);
  try {
    await first.setAuthorizedProtocols([protocol]);
    await second.setAuthorizedProtocols([protocol]);
    await first.upsertSources([source('secret', 'Private cross-tab text.')]);
    assert.equal((await second.search('private')).hits.length, 1);
    await first.setAuthorizedProtocols([]);
    assert.equal((await second.search('private')).hits.length, 0);
    await first.setAuthorizedProtocols([protocol]);
    await second.setAuthorizedProtocols([protocol]);
    await second.upsertSources([source('new', 'New cross-tab text.')]);
    await first.clear();
    assert.equal((await second.search('cross-tab')).hits.length, 0);
    const reopened = await open(db);
    try {
      assert.equal((await reopened.search('cross-tab')).coverage.indexedSources, 0);
    } finally {
      reopened.close();
    }
  } finally {
    first.close();
    second.close();
  }
});

test('date-only upper bounds include the full UTC day and content dates take precedence over modification time', async () => {
  const index = await open(new IDBFactory());
  try {
    await index.setAuthorizedProtocols([protocol]);
    await index.upsertSources([
      source('today', '', { data: { appointment: '2026-11-10T23:59:59.900Z' }, updatedAt: '2020-01-01T00:00:00Z' }),
      source('tomorrow', '', { data: { appointment: '2026-11-11T00:00:00Z' }, updatedAt: '2026-11-10T12:00:00Z' }),
      source('fallback', 'No explicit event date.', { updatedAt: '2026-11-10T15:00:00Z' }),
    ]);
    const ids = (await index.search('', { after: '2026-11-10', before: '2026-11-10' })).hits
      .map(hit => hit.recordId)
      .sort();
    assert.deepEqual(ids, ['fallback', 'today']);
  } finally {
    index.close();
  }
});

test('closing a wallet invalidates active handles and pending opens', async () => {
  const db = new IDBFactory();
  const index = await open(db);
  const pending = open(db);
  LocalMemoryIndex.closeOwner('did:jwk:alice');
  await assert.rejects(pending, /closed/);
  await assert.rejects(index.search(''), /closed/);
  const reopened = await open(db);
  reopened.close();
});

test('matching messages suppress their generated title card without deleting or conflating stored messages', async () => {
  const index = await open(new IDBFactory());
  try {
    await index.setAuthorizedProtocols([messageProtocol]);
    const intro =
      "Hello! I'm Avery. I like technology, music, hiking, cooking and design. Please help me organize my projects.";
    await index.upsertSources([
      source('conversation-1', intro.slice(0, 70), {
        protocol: messageProtocol,
        path: 'conversation',
        kind: 'record',
        conversationId: 'conversation-1',
      }),
      source('message-1', intro, {
        protocol: messageProtocol,
        path: 'message',
        kind: 'message',
        conversationId: 'conversation-1',
      }),
      source('message-2', intro, {
        protocol: messageProtocol,
        path: 'message',
        kind: 'message',
        conversationId: 'conversation-1',
      }),
      source('conversation-2', intro.slice(0, 70), {
        protocol: messageProtocol,
        path: 'conversation',
        kind: 'record',
        conversationId: 'conversation-2',
      }),
      source('conversation-3', 'Venus workshop planning', {
        protocol: messageProtocol,
        path: 'conversation',
        kind: 'record',
        conversationId: 'conversation-3',
      }),
      source('message-3', intro, {
        protocol: messageProtocol,
        path: 'message',
        kind: 'message',
        conversationId: 'conversation-3',
      }),
    ]);
    const result = await index.search('technology', { limit: 20 });
    assert.deepEqual(
      new Set(result.hits.map(hit => hit.recordId)),
      new Set(['message-1', 'message-2', 'message-3', 'conversation-2']),
    );
    assert.equal(result.coverage.indexedSources, 6, 'Every source remains stored in the index.');
    assert.deepEqual(
      (await index.search('Venus')).hits.map(hit => hit.recordId),
      ['conversation-3'],
      'A separately edited title remains searchable.',
    );
    assert.equal(
      (await index.search('technology', { path: 'conversation' })).hits.length,
      2,
      'Explicit title-only searches remain possible.',
    );
  } finally {
    index.close();
  }
});

test('known CRDT tombstones survive stale refreshes and other tabs while independent memories remain', async () => {
  const factory = new IDBFactory();
  const first = await open(factory),
    stale = await open(factory),
    other = await open(factory, 'did:jwk:other');
  try {
    for (const index of [first, other]) await index.setAuthorizedProtocols([messageProtocol]);
    const rows = [
      source('conversation-delete', 'Sensitive project title', {
        protocol: messageProtocol,
        path: 'conversation',
        conversationId: 'conversation-delete',
      }),
      source('message-delete', 'Sensitive project transcript', {
        protocol: messageProtocol,
        path: 'message',
        kind: 'message',
        conversationId: 'conversation-delete',
      }),
      source('memory-retain', 'Remembered project preference', {
        protocol: messageProtocol,
        path: 'memory',
        kind: 'memory',
        conversationId: 'conversation-delete',
      }),
      source('message-keep', 'Another project thread', {
        protocol: messageProtocol,
        path: 'message',
        kind: 'message',
        conversationId: 'conversation-keep',
      }),
    ];
    await first.upsertSources(rows);
    await other.upsertSources(rows);
    await stale.search('project');
    await first.suppressConversation(messageProtocol, 'conversation-delete');
    await stale.setAuthorizedProtocols([messageProtocol]);
    await stale.reconcileScope('stale-refresh', rows, { complete: false });
    assert.deepEqual(
      new Set((await stale.search('project', { limit: 20 })).hits.map(hit => hit.recordId)),
      new Set(['memory-retain', 'message-keep']),
    );
    await first.suppressSource(messageProtocol, 'message-keep');
    await stale.upsertSources([rows[3]]);
    assert.deepEqual(
      (await stale.search('project')).hits.map(hit => hit.recordId),
      ['memory-retain'],
    );
    assert.ok((await other.search('transcript')).hits.some(hit => hit.recordId === 'message-delete'));
  } finally {
    first.close();
    stale.close();
    other.close();
  }
});

test('bitemporal memory supersession and hiding evict stale chunks while keeping index coverage complete (AE2)', async () => {
  const factory = new IDBFactory();
  const index = await open(factory);
  try {
    const store = new Map<string, Record<string, unknown> & { id: string }>([
      [
        'seattle',
        {
          id: 'seattle',
          content: 'Lives in Seattle near Ballard.',
          category: 'profile',
          kind: 'fact',
          status: 'confirmed',
          slotKey: 'profile:city',
          updatedAt: '2026-01-10T00:00:00Z',
        },
      ],
      [
        'tea',
        {
          id: 'tea',
          content: 'Prefers loose-leaf oolong tea.',
          category: 'preference',
          kind: 'preference',
          status: 'confirmed',
          updatedAt: '2026-01-11T00:00:00Z',
        },
      ],
    ]);
    const deps: IndexDataDependencies = {
      checkOwner: async () => {},
      approvedBundles: async () => [],
      list: async type => (type === 'memory' ? [...store.values()] : []),
      readCompleteness: () => true,
      describe: async () => {
        throw new Error('unused');
      },
      records: async () => ({ records: [], incomplete: false }),
    };

    // Initial index contains Seattle and Tea with complete coverage
    const initial = await refreshBrowserIndex(index, 'did:jwk:alice', { dependencies: deps });
    assert.equal(initial.completeMemory, true);
    assert.equal((await index.search('Seattle')).hits.length, 1);
    assert.equal((await index.search('Seattle')).coverage.complete, true);

    // An unreviewed proposal with supersedesId keeps confirmed Seattle indexed until confirmed
    const austinPending = {
      id: 'austin',
      content: 'Lives in Austin near Zilker Park.',
      category: 'profile',
      kind: 'fact',
      status: 'unreviewed',
      slotKey: 'profile:city',
      supersedesId: 'seattle',
      validFrom: '2026-11-09T12:00:00Z',
      updatedAt: '2026-11-09T12:00:00Z',
    };
    store.set('austin', austinPending);
    await applyBrowserIndexEvent(index, 'did:jwk:alice', { type: 'memory', id: 'austin', record: austinPending }, deps);
    assert.equal(
      (await index.search('Seattle')).hits.length,
      1,
      'Confirmed predecessor stays indexed while proposal awaits review.',
    );

    // Once Austin is confirmed, Seattle is evicted even before Seattle's own status updates in DWN!
    const austin = { ...austinPending, status: 'confirmed', updatedAt: '2026-11-09T12:05:00Z' };
    store.set('austin', austin);
    await applyBrowserIndexEvent(index, 'did:jwk:alice', { type: 'memory', id: 'austin', record: austin }, deps);
    assert.equal(
      (await index.search('Seattle')).hits.length,
      0,
      'Superseded predecessor must be evicted immediately once confirmed.',
    );
    assert.equal((await index.search('Austin')).hits[0]?.recordId, 'austin');

    // Full refresh with superseded and hidden records keeps loaded.complete === true
    store.set('seattle', {
      ...store.get('seattle')!,
      status: 'superseded',
      supersededById: 'austin',
      effectiveUntil: '2026-11-09T12:00:00Z',
    });
    store.set('tea', { ...store.get('tea')!, status: 'hidden' });
    const refreshed = await refreshBrowserIndex(index, 'did:jwk:alice', { dependencies: deps });
    assert.equal(
      refreshed.completeMemory,
      true,
      'Structural completeness must remain true when superseded/hidden memories are filtered.',
    );
    assert.equal((await index.search('Seattle')).hits.length, 0);
    assert.equal((await index.search('oolong')).hits.length, 0);
    const austinSearch = await index.search('Austin');
    assert.equal(austinSearch.hits[0]?.recordId, 'austin');
    assert.equal(austinSearch.coverage.complete, true);
  } finally {
    index.close();
  }
});
