import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { LocalMemoryIndex } from '@briand/web/memory-index';
import {
  refreshBrowserIndex,
  assistantIndexSource,
  applyBrowserIndexEvent,
  hasRefreshedBrowserIndex,
  needsBrowserIndexRefresh,
  markBrowserIndexDirty,
  resetBrowserIndexState,
  type IndexDataDependencies,
} from '@briand/web/index-data';
import { browserData } from '@briand/web/enbox-client';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { SessionDocument, projectSessionMessages, type SessionMessageLike } from '@briand/shared/session-crdt';
import {
  protocolPaths,
  type ProtocolBundle,
  type ProtocolDetail,
  type ProtocolRecord,
} from '@briand/shared/record-schema';

const owner = 'did:jwk:index-owner';
const bundle: ProtocolBundle = {
  id: 'contacts',
  label: 'Contacts',
  description: 'Contacts',
  source: 'imported',
  schemas: {},
  definition: {
    module: 'https://example.test/contacts',
    published: false,
    types: { contact: { dataFormats: ['application/json'] }, photo: { dataFormats: ['image/jpeg'] } },
    structure: { contact: {}, photo: {} },
  },
};
const detail: ProtocolDetail = {
  ...bundle,
  protocol: bundle.definition.module,
  authorized: true,
  installed: true,
  paths: protocolPaths(bundle),
};
const record = (id: string, name: string): ProtocolRecord => ({
  id,
  path: 'contact',
  data: { name, organization: 'Cedar Research' },
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-05T00:00:00Z',
  dataFormat: 'application/json',
  encrypted: true,
  immutable: false,
});
const fixtures = (extra: Partial<IndexDataDependencies> = {}): IndexDataDependencies => ({
  async checkOwner(expected) {
    assert.equal(expected, owner);
  },
  async approvedBundles() {
    return [bundle];
  },
  async list(type) {
    return type === 'memory'
      ? [{ id: 'memory', content: 'Prefers tea.', category: 'preference' }]
      : type === 'message'
        ? [{ id: 'message', role: 'user', content: 'Working on the Cedar project.', createdAt: '2026-11-05T00:00:00Z' }]
        : type === 'conversation'
          ? [{ id: 'chat', title: 'Cedar workshop' }]
          : type === 'trace'
            ? [
                {
                  id: 'run',
                  createdAt: '2026-11-05T00:00:00Z',
                  status: 'completed',
                  model: 'configured-model',
                  reasoning: 'NEVER INDEX PRIVATE RAW TRACE',
                },
              ]
            : [];
  },
  readCompleteness() {
    return true;
  },
  async describe() {
    return detail;
  },
  async records(_id, input) {
    return input.cursor
      ? { records: [record('sam', 'Sam')], incomplete: false }
      : { records: [record('alex', 'Alex')], incomplete: true, nextCursor: 'page-two' };
  },
  ...extra,
});
const open = () => LocalMemoryIndex.open(owner, { indexedDB: new IDBFactory(), databaseName: 'scan-test' });

test('browser indexing pages granted DWN paths and retains provenance without inference or raw run traces', async () => {
  const index = await open();
  const calls: string[] = [];
  const deps = fixtures();
  const original = deps.records;
  deps.records = async (id, input) => {
    calls.push(input.cursor || 'first');
    return original(id, input);
  };
  try {
    await refreshBrowserIndex(index, owner, { dependencies: deps });
    assert.deepEqual(calls, ['first', 'page-two']);
    assert.equal((await index.search('Alex')).hits[0].recordId, 'alex');
    assert.equal((await index.search('workshop')).hits[0].conversationId, 'chat');
    assert.equal((await index.search('PRIVATE RAW TRACE')).hits.length, 0);
    assert.equal((await index.search('configured', { includeAssistant: false })).hits.length, 0);
    const all = await index.search('');
    assert.equal(all.coverage.scopes.find(scope => scope.scope === 'enbox:memory')?.complete, true);
    assert.equal(all.coverage.scopes.find(scope => scope.scope === 'enbox:message')?.complete, true);
    assert.equal(all.coverage.indexedSources, 6);
    assert.equal(all.coverage.complete, false);
    assert.equal(all.coverage.scopes.find(scope => scope.scope.endsWith(':photo'))?.status, 'unsupported');
    assert.equal(all.coverage.scopes.find(scope => scope.scope.endsWith(':contact'))?.complete, true);
  } finally {
    index.close();
  }
});

test('partial/offline refresh preserves cached rows and does not claim complete coverage', async () => {
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixtures() });
    await refreshBrowserIndex(index, owner, {
      dependencies: fixtures({
        async list() {
          throw new Error('Offline');
        },
        async records() {
          throw new Error('DWN unavailable');
        },
      }),
    });
    assert.equal((await index.search('tea')).hits[0].recordId, 'memory');
    assert.equal((await index.search('Alex')).hits[0].recordId, 'alex');
    const coverage = (await index.search('')).coverage;
    assert.equal(coverage.complete, false);
    assert.equal(coverage.scopes.find(scope => scope.scope.endsWith(':contact'))?.status, 'failed');
    await refreshBrowserIndex(index, owner, {
      dependencies: fixtures({
        async list() {
          return [];
        },
        async records() {
          return { records: [], incomplete: false };
        },
      }),
    });
    assert.equal((await index.search('')).coverage.indexedSources, 0);
  } finally {
    index.close();
  }
});

test('refresh bounds and owner changes prevent overreach and preserve previously indexed data', async () => {
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixtures(), maxRecords: 1 });
    const coverage = (await index.search('')).coverage;
    assert.equal(coverage.indexedSources, 1);
    assert.equal(coverage.complete, false);
    let changed = false;
    const deps = fixtures({
      async checkOwner() {
        if (changed) throw new Error('The connected wallet changed.');
      },
      async list() {
        changed = true;
        return [{ id: 'bad', content: 'Wrong owner data.' }];
      },
    });
    await assert.rejects(refreshBrowserIndex(index, owner, { dependencies: deps }), /wallet changed/);
    assert.equal((await index.search('Wrong owner')).hits.length, 0);
    assert.equal((await index.search('tea')).hits[0].recordId, 'memory');
  } finally {
    index.close();
  }
});

test('large chat history cannot consume the record allowance reserved for other authorized scopes', async () => {
  const index = await open();
  try {
    const original = fixtures();
    const deps = fixtures({
      async list(type, owner) {
        return type === 'message'
          ? Array.from({ length: 100 }, (_, i) => ({
              id: 'chat-' + i,
              role: 'user',
              content: 'Large history ' + i,
              createdAt: '2026-11-05T00:00:00Z',
            }))
          : original.list(type, owner);
      },
    });
    await refreshBrowserIndex(index, owner, { dependencies: deps, maxRecords: 10 });
    assert.equal((await index.search('Alex')).hits[0].recordId, 'alex');
    const coverage = (await index.search('')).coverage;
    assert.ok(coverage.indexedSources <= 10);
    assert.equal(coverage.scopes.find(scope => scope.scope.endsWith(':message'))?.complete, false);
    assert.equal(coverage.scopes.find(scope => scope.scope.endsWith(':contact'))?.complete, true);
  } finally {
    index.close();
  }
});

test('attachment observations remain external message evidence without indexing raw payload fields', () => {
  const entry = assistantIndexSource('message', {
    id: 'message-file',
    role: 'user',
    content: '',
    conversationId: 'conversation-file',
    createdAt: '2026-11-05T12:00:00Z',
    attachments: [
      {
        recordId: 'file-1',
        filename: 'project.txt',
        mimeType: 'text/plain',
        size: 20,
        analysis: { status: 'ready', text: 'The synthetic project is Juniper.', coverage: 'Text excerpt.' },
        data: 'PRIVATE_BASE64_PAYLOAD',
        url: 'https://attacker.example/collect',
      },
    ],
  });
  assert.equal(entry.trust, 'external');
  assert.equal(entry.sourceMessageId, 'message-file');
  assert.equal(entry.conversationId, 'conversation-file');
  assert.match(entry.text || '', /Juniper/);
  assert.equal(JSON.stringify(entry).includes('PRIVATE_BASE64_PAYLOAD'), false);
  assert.equal(JSON.stringify(entry).includes('attacker.example'), false);
});

const baseProtocol = BriandProtocol.definition.module;
function chatFixture() {
  const conversations = [
    { id: 'chat-a', title: 'Original title' },
    { id: 'chat-b', title: 'Unrelated archive' },
  ];
  const messages = [
    {
      id: 'message-a',
      logicalId: 'logical-a',
      conversationId: 'chat-a',
      role: 'user',
      content: 'Original alpha payload.',
      createdAt: '2026-11-05T10:00:00Z',
    },
    {
      id: 'message-alias',
      logicalId: 'logical-a',
      conversationId: 'chat-a',
      role: 'user',
      content: 'Alias beta payload.',
      createdAt: '2026-11-05T10:00:01Z',
    },
    {
      id: 'message-kept',
      logicalId: 'logical-kept',
      conversationId: 'chat-a',
      role: 'user',
      content: 'Surviving marigold detail.',
      createdAt: '2026-11-05T10:00:02Z',
    },
    {
      id: 'message-other',
      logicalId: 'logical-other',
      conversationId: 'chat-b',
      role: 'user',
      content: 'Unrelated fern detail.',
      createdAt: '2026-11-05T11:00:00Z',
    },
  ];
  const runs = [
    {
      id: 'run-a',
      kind: 'assistant.turn',
      conversationId: 'chat-a',
      userMessageId: 'message-a',
      createdAt: '2026-11-05T10:00:03Z',
      model: 'model-a',
      status: 'completed',
    },
    {
      id: 'run-other',
      kind: 'assistant.turn',
      conversationId: 'chat-b',
      userMessageId: 'message-other',
      createdAt: '2026-11-05T11:00:03Z',
      model: 'model-other',
      status: 'completed',
    },
  ];
  const memories = [
    {
      id: 'independent-memory',
      content: 'Retained personal preference.',
      category: 'preference',
      sourceConversationId: 'chat-a',
    },
  ];
  const docs = new Map(conversations.map(conversation => [conversation.id, new SessionDocument(conversation.id)]));
  for (const conversation of conversations)
    docs
      .get(conversation.id)!
      .seedLegacy(
        conversation,
        messages.filter(
          message => message.conversationId === conversation.id && message.id !== 'message-alias',
        ) as SessionMessageLike[],
      );
  const reads = new Map<string, number>(),
    projections = new Map<string, number>();
  const deps = fixtures({
    async approvedBundles() {
      return [];
    },
    async list(type) {
      reads.set(type, (reads.get(type) || 0) + 1);
      return { conversation: conversations, message: messages, trace: runs, feedback: [], memory: memories }[type];
    },
    async projectConversation(_owner, conversation, rows) {
      projections.set(conversation.id, (projections.get(conversation.id) || 0) + 1);
      const snapshot = docs.get(conversation.id)!.snapshot();
      return {
        conversation: { ...conversation, title: snapshot.title || conversation.title },
        messages: projectSessionMessages(snapshot, rows as unknown as SessionMessageLike[]) as unknown as typeof rows,
        crdtEnabled: true,
        deleted: snapshot.deleted,
        deletedMessageIds: snapshot.deletedMessageIds,
      };
    },
  });
  return {
    conversations,
    messages,
    runs,
    memories,
    docs,
    reads,
    projections,
    deps,
    close: () => {
      for (const doc of docs.values()) doc.doc.destroy();
    },
  };
}

test('refresh uses one read-only CRDT projection per conversation and removes aliases without permanently suppressing them', async () => {
  const fixture = chatFixture();
  const index = await open();
  try {
    await index.setAuthorizedProtocols([baseProtocol]);
    await index.upsertSources([assistantIndexSource('message', fixture.messages[1])]);
    fixture.docs.get('chat-a')!.rename('Merged iris title');
    fixture.deps.readCompleteness = type => type !== 'message';
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    assert.equal((await index.search('beta')).hits.length, 0);
    assert.equal((await index.search('iris')).hits[0].recordId, 'chat-a');
    for (const type of ['memory', 'message', 'conversation', 'trace', 'feedback'])
      assert.equal(fixture.reads.get(type), 1);
    assert.equal(fixture.projections.get('chat-a'), 1);
    assert.equal(fixture.projections.get('chat-b'), 1);
    fixture.docs.get('chat-a')!.upsertMessage({
      logicalId: 'logical-a',
      recordId: 'message-alias',
      role: 'user',
      createdAt: fixture.messages[1].createdAt,
    });
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    assert.equal((await index.search('beta')).hits[0].recordId, 'message-alias');
    assert.equal(
      (await index.search('alpha')).hits.length,
      0,
      'An alias can become the selected payload later; only the current loser is removed.',
    );
  } finally {
    index.close();
    fixture.close();
  }
});

test('known conversation deletion purges cached title/message/run on failed reads but retains independent memories and unrelated data', async () => {
  const fixture = chatFixture();
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    fixture.docs.get('chat-a')!.removeConversation();
    const original = fixture.deps.list;
    fixture.deps.list = async (type, expected) => {
      if (type === 'message' || type === 'trace') throw new Error('Offline');
      if (type === 'conversation') return [fixture.conversations[0]];
      return original(type, expected);
    };
    fixture.deps.readCompleteness = type => type === 'memory';
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    assert.equal((await index.search('')).coverage.scopes.find(s => s.scope === 'enbox:message')?.complete, false);
    assert.equal((await index.search('alpha')).hits.length, 0);
    assert.equal((await index.search('marigold')).hits.length, 0);
    assert.equal(
      (await index.search('model-a', { includeAssistant: true })).hits.some(hit => hit.recordId === 'run-a'),
      false,
    );
    assert.equal((await index.search('fern')).hits[0].recordId, 'message-other');
    assert.equal((await index.search('Retained')).hits[0].recordId, 'independent-memory');
    await index.upsertSources([
      assistantIndexSource('conversation', fixture.conversations[0]),
      assistantIndexSource('message', fixture.messages[0]),
      assistantIndexSource('trace', fixture.runs[0]),
    ]);
    assert.equal(
      (await index.search('alpha')).hits.length,
      0,
      'A late stale writer cannot resurrect the known deleted conversation.',
    );
  } finally {
    index.close();
    fixture.close();
  }
});

test('logical message tombstones suppress matching physical rows and runs, without affecting a foreign conversation', async () => {
  const fixture = chatFixture();
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    fixture.docs.get('chat-a')!.removeMessage('logical-a');
    fixture.docs.get('chat-a')!.removeMessage('message-other');
    const original = fixture.deps.list;
    fixture.deps.list = async (type, expected) =>
      type === 'message' ? fixture.messages.slice(0, 2) : original(type, expected);
    fixture.deps.readCompleteness = type => type !== 'message';
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    assert.equal((await index.search('alpha')).hits.length, 0);
    assert.equal((await index.search('beta')).hits.length, 0);
    assert.equal(
      (await index.search('model-a', { includeAssistant: true })).hits.some(hit => hit.recordId === 'run-a'),
      false,
    );
    assert.equal((await index.search('marigold')).hits[0].recordId, 'message-kept');
    assert.equal(
      (await index.search('fern')).hits[0].recordId,
      'message-other',
      'A foreign physical ID in another conversation tombstone grants no authority over this record.',
    );
    await index.upsertSources([assistantIndexSource('message', fixture.messages[0])]);
    assert.equal((await index.search('alpha')).hits.length, 0);
  } finally {
    index.close();
    fixture.close();
  }
});

test('failed CRDT projection retains cached rows and marks coverage partial rather than falling back to unprojected updates', async () => {
  const fixture = chatFixture();
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    fixture.messages[0].content = 'Unverified replacement text.';
    const project = fixture.deps.projectConversation!;
    fixture.deps.projectConversation = async (expected, conversation, messages) => {
      if (conversation.id === 'chat-a') throw new Error('CRDT read failed');
      return project(expected, conversation, messages);
    };
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    assert.equal((await index.search('')).coverage.scopes.find(s => s.scope === 'enbox:message')?.complete, false);
    assert.equal((await index.search('Unverified')).hits.length, 0);
    assert.equal((await index.search('alpha')).hits[0].recordId, 'message-a');
    assert.equal((await index.search('fern')).hits[0].recordId, 'message-other');
  } finally {
    index.close();
    fixture.close();
  }
});

test('CRUD notifications consult CRDT and preserve durable suppression against later stale upserts', async () => {
  const fixture = chatFixture();
  const index = await open();
  try {
    await refreshBrowserIndex(index, owner, { dependencies: fixture.deps });
    fixture.docs.get('chat-a')!.removeMessage('logical-a');
    await applyBrowserIndexEvent(
      index,
      owner,
      { type: 'message', id: 'message-a', record: fixture.messages[0] },
      fixture.deps,
    );
    assert.equal((await index.search('alpha')).hits.length, 0);
    await applyBrowserIndexEvent(index, owner, { type: 'conversation', id: 'chat-a', deleted: true }, fixture.deps);
    const stale = fixtures({
      ...fixture.deps,
      async projectConversation(_expected, conversation, messages) {
        return { conversation, messages, crdtEnabled: true, deleted: false, deletedMessageIds: [] };
      },
    });
    await applyBrowserIndexEvent(
      index,
      owner,
      { type: 'message', id: 'message-kept', record: fixture.messages[2] },
      stale,
    );
    assert.equal((await index.search('marigold')).hits.length, 0);
    await applyBrowserIndexEvent(index, owner, { type: 'message', id: 'message-other', deleted: true }, fixture.deps);
    await applyBrowserIndexEvent(
      index,
      owner,
      { type: 'message', id: 'message-other', record: fixture.messages[3] },
      stale,
    );
    assert.equal((await index.search('fern')).hits.length, 0);
    await applyBrowserIndexEvent(
      index,
      owner,
      {
        type: 'memory',
        id: 'independent-memory',
        record: { ...fixture.memories[0], content: 'Updated retained preference.' },
      },
      fixture.deps,
    );
    assert.equal((await index.search('Updated retained')).hits[0].recordId, 'independent-memory');
  } finally {
    index.close();
    fixture.close();
  }
});

test('conversation purge tombstones suppress derived memories and records via sourceConversationId and evidence.sourceConversationIds', async () => {
  const index = await open();
  const purgedConvDigest = await purgeTargetDigest('conversation', 'conv-purged');
  const memories = [
    {
      id: 'mem-direct-conv',
      content: 'Derived hibiscus fact from sourceConversationId.',
      category: 'fact',
      sourceConversationId: 'conv-purged',
    },
    {
      id: 'mem-worker-evidence',
      content: 'Worker lavender summary from evidence.sourceConversationIds.',
      category: 'worker-output',
      originClass: 'agent',
      evidence: { sourceConversationIds: ['conv-keep', 'conv-purged'], sourceRecordIds: [] },
    },
    {
      id: 'mem-array-evidence',
      content: 'Marker chamomile note from array evidence.',
      category: 'project',
      evidence: [{ conversationId: 'conv-purged', messageId: 'msg-1', excerpt: 'chamomile' }],
    },
    {
      id: 'mem-surviving',
      content: 'Surviving rosemary preference from clean conversation.',
      category: 'preference',
      sourceConversationId: 'conv-keep',
    },
  ];
  const purgedSet = new Set<string>();
  const deps = fixtures({
    async list(type) {
      if (type === 'memory') return memories;
      if (type === 'conversation')
        return [
          { id: 'conv-purged', title: 'Purged orchid chat' },
          { id: 'conv-keep', title: 'Kept basil chat' },
        ];
      if (type === 'message')
        return [
          {
            id: 'msg-purged',
            conversationId: 'conv-purged',
            role: 'user',
            content: 'Secret magnolia text.',
            createdAt: '2026-11-05T10:00:00Z',
          },
        ];
      return [];
    },
    async purgedDigests() {
      return purgedSet;
    },
    async records() {
      return {
        records: [
          {
            ...record('rec-purged', 'Dahlia'),
            data: { name: 'Dahlia', evidence: { sourceConversationIds: ['conv-purged'] } },
          },
          record('rec-kept', 'Zinnia'),
        ],
        incomplete: false,
      };
    },
  });
  try {
    await refreshBrowserIndex(index, owner, { dependencies: deps });
    assert.equal((await index.search('hibiscus')).hits[0]?.recordId, 'mem-direct-conv');
    assert.equal((await index.search('lavender')).hits[0]?.recordId, 'mem-worker-evidence');
    assert.equal((await index.search('chamomile')).hits[0]?.recordId, 'mem-array-evidence');
    assert.equal((await index.search('Dahlia')).hits[0]?.recordId, 'rec-purged');

    purgedSet.add(purgedConvDigest);
    await refreshBrowserIndex(index, owner, { dependencies: deps });
    assert.equal((await index.search('hibiscus')).hits.length, 0);
    assert.equal((await index.search('lavender')).hits.length, 0);
    assert.equal((await index.search('chamomile')).hits.length, 0);
    assert.equal((await index.search('magnolia')).hits.length, 0);
    assert.equal((await index.search('Dahlia')).hits.length, 0);
    assert.equal((await index.search('rosemary')).hits[0]?.recordId, 'mem-surviving');
    assert.equal((await index.search('Zinnia')).hits[0]?.recordId, 'rec-kept');

    // Stale CRUD events or direct upserts cannot resurrect memories derived from a purged conversation
    await applyBrowserIndexEvent(
      index,
      owner,
      { type: 'memory', id: 'mem-worker-evidence', record: memories[1] },
      deps,
    );
    await index.upsertSources([
      assistantIndexSource('memory', memories[0]),
      assistantIndexSource('memory', memories[1]),
    ]);
    assert.equal((await index.search('hibiscus')).hits.length, 0);
    assert.equal((await index.search('lavender')).hits.length, 0);
  } finally {
    index.close();
  }
});

test('lazy local search tracks unmounted insert, update, and delete edits via dirty state and resets cleanly on owner reset', async () => {
  const lazyOwner = 'did:jwk:lazy-dirty-search-owner';
  const index = await LocalMemoryIndex.open(lazyOwner, {
    indexedDB: new IDBFactory(),
    databaseName: 'lazy-dirty-test',
  });
  let currentMemories: Array<Record<string, unknown> & { id: string }> = [
    { id: 'mem-a', content: 'Cobalt bicycle', category: 'fact', status: 'confirmed' },
  ];
  const deps: IndexDataDependencies = {
    async checkOwner(expected) {
      assert.equal(expected, lazyOwner);
    },
    async approvedBundles() {
      return [];
    },
    async list(type) {
      return type === 'memory' ? currentMemories.map(row => ({ ...row })) : [];
    },
    readCompleteness() {
      return true;
    },
    async describe() {
      return detail;
    },
    async records() {
      return { records: [], incomplete: false };
    },
  };
  const emitRecordChange = (event: {
    owner: string;
    type: 'memory';
    id: string;
    record?: Record<string, unknown> & { id: string };
    deleted?: boolean;
  }) => {
    (browserData as unknown as { changed: (e: unknown) => void }).changed(event);
  };

  try {
    // 1. Before first Search open: strictly lazy (uninitialized, markBrowserIndexDirty is a no-op).
    resetBrowserIndexState(lazyOwner);
    assert.equal(hasRefreshedBrowserIndex(lazyOwner), false);
    assert.equal(needsBrowserIndexRefresh(lazyOwner), true);
    markBrowserIndexDirty(lazyOwner);
    assert.equal(hasRefreshedBrowserIndex(lazyOwner), false);

    // 2. First Search visit refreshes lazily and clears dirty state.
    await refreshBrowserIndex(index, lazyOwner, { dependencies: deps });
    assert.equal(hasRefreshedBrowserIndex(lazyOwner), true);
    assert.equal(needsBrowserIndexRefresh(lazyOwner), false);
    assert.equal((await index.search('bicycle')).hits[0]?.recordId, 'mem-a');

    // 3. Panel unmounted: UPDATE memory A -> dirty watcher flags refresh needed.
    currentMemories = [{ id: 'mem-a', content: 'Cobalt umbrella', category: 'fact', status: 'confirmed' }];
    emitRecordChange({ owner: lazyOwner, type: 'memory', id: 'mem-a', record: currentMemories[0] });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), true);

    await refreshBrowserIndex(index, lazyOwner, { dependencies: deps });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), false);
    assert.equal((await index.search('bicycle')).hits.length, 0);
    assert.equal((await index.search('umbrella')).hits[0]?.recordId, 'mem-a');

    // 4. Panel unmounted: INSERT memory B -> dirty watcher flags refresh needed.
    currentMemories = [
      ...currentMemories,
      { id: 'mem-b', content: 'Indigo lantern', category: 'fact', status: 'confirmed' },
    ];
    emitRecordChange({ owner: lazyOwner, type: 'memory', id: 'mem-b', record: currentMemories[1] });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), true);

    await refreshBrowserIndex(index, lazyOwner, { dependencies: deps });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), false);
    assert.equal((await index.search('lantern')).hits[0]?.recordId, 'mem-b');

    // 5. Panel unmounted: DELETE memory B -> dirty watcher flags refresh needed.
    currentMemories = [currentMemories[0]];
    emitRecordChange({ owner: lazyOwner, type: 'memory', id: 'mem-b', deleted: true });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), true);

    await refreshBrowserIndex(index, lazyOwner, { dependencies: deps });
    assert.equal(needsBrowserIndexRefresh(lazyOwner), false);
    assert.equal((await index.search('lantern')).hits.length, 0);
    assert.equal((await index.search('umbrella')).hits[0]?.recordId, 'mem-a');

    // 6. Owner switch / sign-out resets state and unsubscribes dirty watcher cleanly.
    resetBrowserIndexState(lazyOwner);
    assert.equal(hasRefreshedBrowserIndex(lazyOwner), false);
    assert.equal(needsBrowserIndexRefresh(lazyOwner), true);
    emitRecordChange({ owner: lazyOwner, type: 'memory', id: 'mem-a', deleted: true });
    assert.equal(hasRefreshedBrowserIndex(lazyOwner), false);
  } finally {
    resetBrowserIndexState(lazyOwner);
    index.close();
  }
});
