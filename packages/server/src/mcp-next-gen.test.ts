import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  fuseRecallRankings,
  isTemporallyActive,
  recallMemoriesDetailed,
  selectCoreMemories,
  type MemoryRecord,
} from '@briand/shared/memory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import { MemoryMcpServer } from './mcp/server/index.js';
import { MemorySemanticIndex, OpenRouterEmbeddingProvider, type MemoryEmbeddingProvider } from './memory-embeddings.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  createDefaultLocalConnectorEntry,
  createInMemoryBackgroundWorkspace,
} from './test-support/mcp-http-harness.js';

const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;

test('Item 1: temporal validity, stemming recall, coreContext brief, and RRF conflict preservation', async () => {
  const nowIso = '2026-12-21T16:00:00Z';
  const memories: MemoryRecord[] = [
    {
      id: 'm-diet',
      content: 'Vegetarian, lives in Wynwood.',
      category: 'profile',
      kind: 'preference',
      status: 'confirmed',
      updatedAt: '2026-12-10T00:00:00Z',
    },
    {
      id: 'm-constraint',
      content: 'Never book flights before 9am.',
      category: 'preference',
      kind: 'constraint',
      status: 'confirmed',
      updatedAt: '2026-12-12T00:00:00Z',
    },
    {
      id: 'm-expired',
      content: 'Temporarily working from Tokyo for dinner events.',
      category: 'project',
      kind: 'fact',
      status: 'confirmed',
      effectiveUntil: '2026-11-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
    },
    {
      id: 'm-future',
      content: 'Future dinner reservation reminder starts next year.',
      category: 'project',
      kind: 'fact',
      status: 'confirmed',
      validFrom: '2027-02-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
    },
    {
      id: 'm-conflict-a',
      content: 'Home city is Miami.',
      category: 'profile',
      kind: 'fact',
      status: 'confirmed',
      slotKey: 'profile:city',
      updatedAt: '2026-12-19T00:00:00Z',
    },
    {
      id: 'm-conflict-b',
      content: 'Home city is Austin.',
      category: 'profile',
      kind: 'fact',
      status: 'confirmed',
      slotKey: 'profile:city',
      updatedAt: '2026-12-20T00:00:00Z',
    },
  ];

  assert.equal(isTemporallyActive(memories[2]!, nowIso), false);
  assert.equal(isTemporallyActive(memories[3]!, nowIso), false);
  assert.equal(isTemporallyActive(memories[0]!, nowIso), true);

  // Lexical/stemming recall matches active memories and excludes expired/future records
  const recalled = recallMemoriesDetailed('vegetarian wynwood', memories, 6, { nowIso });
  assert.ok(
    recalled.memories.some(m => m.id === 'm-diet'),
    'lexical recall matches active preference',
  );
  assert.equal(
    recalled.memories.some(m => m.id === 'm-expired'),
    false,
    'expired memory excluded',
  );
  assert.equal(
    recalled.memories.some(m => m.id === 'm-future'),
    false,
    'future memory excluded',
  );

  // Core brief selects constraints/profile/preferences not already returned
  const core = selectCoreMemories(memories, new Set(['m-diet']), 5, { confirmedOnly: true, nowIso });
  assert.ok(core.some(m => m.id === 'm-constraint'));
  assert.equal(
    core.some(m => m.id === 'm-diet'),
    false,
  );
  assert.equal(
    core.some(m => m.id === 'm-expired'),
    false,
  );

  // RRF fusion surfaces both conflicting heads when semantic hit touches a conflicted slot
  const fused = fuseRecallRankings([], [{ id: 'm-conflict-a', score: 0.9 }], memories, 5, { nowIso });
  assert.equal(fused.conflict, true);
  assert.ok(fused.memories.some(m => m.id === 'm-conflict-a'));
  assert.ok(fused.memories.some(m => m.id === 'm-conflict-b'));
});

test('Item 1: MemorySemanticIndex caches per owner, isolates owners, evicts on revoke, and fails open', async () => {
  const calls: string[][] = [];
  let shouldFail = false;
  const vectorFor = (text: string): number[] => {
    const t = text.toLowerCase();
    if (/(dinner|food|restaurant|vegetarian|vegan|meal)/.test(t)) return [1, 0, 0];
    if (/(flight|airport|travel|tokyo)/.test(t)) return [0, 1, 0];
    return [0, 0, 1];
  };
  const provider: MemoryEmbeddingProvider = {
    model: 'fixture-embed',
    async embed(texts) {
      if (shouldFail) throw new Error('provider down');
      calls.push([...texts]);
      return texts.map(vectorFor);
    },
  };

  const index = new MemorySemanticIndex({ provider, minCosine: 0.5 });
  const memories: MemoryRecord[] = [
    { id: 'm-veg', content: 'Vegetarian eater.', status: 'confirmed' },
    { id: 'm-fly', content: 'Likes direct flights to Tokyo.', status: 'confirmed' },
  ];

  // First call embeds query + both memories
  const hit1 = await index.rankMemories({ ownerDid: 'did:dht:alice', query: 'dinner restaurant', memories });
  assert.equal(hit1[0]?.id, 'm-veg');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.length, 3);

  // Second call with new query reuses cached memory vectors (only embeds new query!)
  const hit2 = await index.rankMemories({ ownerDid: 'did:dht:alice', query: 'best meal tonight', memories });
  assert.equal(hit2[0]?.id, 'm-veg');
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.length, 1);

  // Different owner cannot reuse Alice's cache
  await index.rankMemories({ ownerDid: 'did:dht:bob', query: 'dinner restaurant', memories });
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.length, 3);

  // Evicting Alice clears Alice only
  index.evictOwner('did:dht:alice');
  await index.rankMemories({ ownerDid: 'did:dht:bob', query: 'dinner restaurant', memories });
  assert.equal(calls.length, 3, 'Bob cache remains intact');
  await index.rankMemories({ ownerDid: 'did:dht:alice', query: 'dinner restaurant', memories });
  assert.equal(calls.length, 4, 'Alice cache was evicted and re-embedded');

  // Fails open cleanly on provider error
  shouldFail = true;
  const fallback = await index.rankMemories({ ownerDid: 'did:dht:alice', query: 'airport', memories });
  assert.deepEqual(fallback, []);

  // OpenRouterEmbeddingProvider parses out-of-order indexed embeddings cleanly
  const openRouter = new OpenRouterEmbeddingProvider({
    apiKey: 'sk-test',
    fetch: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('x-enbox-usage-purpose'), 'memory');
      return new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const vecs = await openRouter.embed(['a', 'b']);
  assert.deepEqual(vecs, [
    [1, 0],
    [0, 1],
  ]);
});

test('Item 1: memory_recall returns coreContext & hybrid results; record_search filters since/until/sort and binds cursors', async () => {
  const ownerDid = 'did:dht:nextgen-owner';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'nextgen-client',
    allowedProtocols: [BRIAND_PROTOCOL_URI, EVENTS_URI, TASKS_URI],
    moduleAccess: { [EVENTS_URI]: 'read', [TASKS_URI]: 'read' },
  });
  const store = new InMemoryMcpStore({
    memories: [
      {
        id: 'mem-core',
        content: 'Prefers concise bullet summaries.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        updatedAt: '2026-12-10T00:00:00Z',
      },
      {
        id: 'mem-constraint',
        content: 'Always verify builds before merging.',
        category: 'project',
        kind: 'constraint',
        status: 'confirmed',
        updatedAt: '2026-12-12T00:00:00Z',
      },
      {
        id: 'mem-exp',
        content: 'Temporary rule for quantum widgets.',
        category: 'project',
        kind: 'constraint',
        status: 'confirmed',
        effectiveUntil: '2026-11-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      },
      {
        id: 'mem-sem',
        content: 'Keeps a golden retriever named Briand.',
        category: 'profile',
        kind: 'fact',
        status: 'confirmed',
        updatedAt: '2026-12-15T00:00:00Z',
      },
    ],
    moduleRecords: [
      {
        id: 'ev-1',
        protocol: EVENTS_URI,
        path: 'event',
        data: { title: 'Jan Event', startsAt: '2026-01-10T10:00:00Z' },
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'ev-2',
        protocol: EVENTS_URI,
        path: 'event',
        data: { title: 'Jun Event', startsAt: '2026-06-15T10:00:00Z' },
        updatedAt: '2026-06-01T00:00:00Z',
      },
      {
        id: 'ev-3',
        protocol: EVENTS_URI,
        path: 'event',
        data: { title: 'Dec Event', startsAt: '2026-12-22T10:00:00Z' },
        updatedAt: '2026-12-01T00:00:00Z',
      },
      { id: 'ev-nodate', protocol: EVENTS_URI, path: 'event', data: { title: 'Undated Event' }, updatedAt: '' },
    ],
  });

  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        return texts.map(t => (/(pet|dog|retriever|briand)/i.test(t) ? [1, 0] : [0, 1]));
      },
    },
    minCosine: 0.5,
  });

  const bg = createInMemoryBackgroundWorkspace(store, {
    entry,
    semanticIndex,
    now: () => Date.parse('2026-12-21T16:00:00Z'),
  });
  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store,
    background: bg.workspace,
    semanticIndex,
    now: () => Date.parse('2026-12-21T16:00:00Z'),
  });
  try {
    // Semantic hit surfaces "golden retriever" for "pet care"; expired excluded from current but present in history
    const recall = (await mcp.callTool('memory_recall', { query: 'pet care tips' })) as {
      memories: Array<{ id: string }>;
      coreContext?: Array<{ id: string }>;
    };
    assert.ok(recall.memories.some(m => m.id === 'mem-sem'));
    assert.ok(recall.coreContext?.some(m => m.id === 'mem-constraint'));
    assert.ok(recall.memories.some(m => m.id === 'mem-core') || recall.coreContext?.some(m => m.id === 'mem-core'));
    assert.equal(
      recall.memories.some(m => m.id === 'mem-constraint') && recall.coreContext?.some(m => m.id === 'mem-constraint'),
      false,
    );
    assert.equal(
      recall.memories.some(m => m.id === 'mem-exp'),
      false,
    );
    assert.equal(
      recall.coreContext?.some(m => m.id === 'mem-exp'),
      false,
    );

    const history = (await mcp.callTool('memory_recall', { query: 'quantum', mode: 'history' })) as {
      memories: Array<{ id: string }>;
      coreContext?: Array<{ id: string }>;
    };
    assert.ok(history.memories.some(m => m.id === 'mem-exp'));
    assert.equal(history.coreContext, undefined);

    // Calendar validation rejects impossible date 2026-02-31 (both date-only and timestamp) and since > until
    assert.equal(parseTemporalBound('2026-02-31', 'start').ok, false);
    assert.equal(parseTemporalBound('2026-02-31T10:00:00Z', 'start').ok, false);
    await assert.rejects(() => mcp.callTool('record_search', { protocol: EVENTS_URI, since: '2026-02-31' }));
    await assert.rejects(() => mcp.callTool('record_search', { protocol: EVENTS_URI, since: '2026-02-31T10:00:00Z' }));
    await assert.rejects(() =>
      mcp.callTool('record_search', { protocol: EVENTS_URI, since: '2026-12-01', until: '2026-01-01' }),
    );

    // Temporal window filter returns only matching events (never falls back to all rows!)
    const windowed = (await mcp.callTool('record_search', {
      protocol: EVENTS_URI,
      since: '2026-06-01',
      until: '2026-12-31',
      sort: 'recent',
    })) as { records: Array<{ id: string }> };
    assert.deepEqual(
      windowed.records.map(r => r.id),
      ['ev-3', 'ev-2'],
    );

    const emptyWindow = (await mcp.callTool('record_search', {
      protocol: EVENTS_URI,
      since: '2028-01-01',
    })) as { records: Array<{ id: string }> };
    assert.deepEqual(emptyWindow.records, []);

    // Sort puts undated last, recent first
    const sortedPage1 = (await mcp.callTool('record_search', {
      protocol: EVENTS_URI,
      sort: 'recent',
      limit: 2,
    })) as { records: Array<{ id: string }>; nextCursor?: string };
    assert.deepEqual(
      sortedPage1.records.map(r => r.id),
      ['ev-3', 'ev-2'],
    );
    assert.ok(sortedPage1.nextCursor);

    // Cursor rejects reuse with different sort order
    await assert.rejects(
      () => mcp.callTool('record_search', { protocol: EVENTS_URI, sort: 'oldest', cursor: sortedPage1.nextCursor }),
      (err: { code?: string }) => err.code === 'INVALID_CURSOR',
    );
    const sortedPage2 = (await mcp.callTool('record_search', {
      protocol: EVENTS_URI,
      sort: 'recent',
      limit: 2,
      cursor: sortedPage1.nextCursor,
    })) as { records: Array<{ id: string }> };
    assert.deepEqual(
      sortedPage2.records.map(r => r.id),
      ['ev-1', 'ev-nodate'],
    );
  } finally {
    bg.close();
  }
});

test('Hook SessionStart falls back to coreContext when query-matched memories are empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-nextgen-hook-'));
  try {
    const pluginMod = await import(
      resolve(fileURLToPath(new URL('../../..', import.meta.url)), 'plugins/claude-code/scripts/briand-hooks.mjs')
    );
    const auth = {
      mcpUrl: 'https://api.briand.app/mcp',
      clientId: 'nextgen-hook',
      authEpoch: 'e-core',
      accessToken: 'tok-core',
      ownerDid: 'did:dht:nextgen-hook-owner',
      connectorEntryId: 'conn-core',
      grantGeneration: 1,
      scope: 'memory:read offline_access',
    };
    const callTool = async () => ({
      memories: [],
      coreContext: [{ id: 'core-1', kind: 'constraint', content: 'Always use TypeScript strict mode.' }],
    });
    const started = await pluginMod.runHookFromPayload(
      'SessionStart',
      { session_id: 's-core-1' },
      { stateDir: dir, auth, forceEnabled: true, callTool },
    );
    assert.match(started.injectedContext ?? '', /Always use TypeScript strict mode\./);
    const prompted = await pluginMod.runHookFromPayload(
      'UserPromptSubmit',
      { session_id: 's-core-1', prompt: 'hi' },
      { stateDir: dir, auth, forceEnabled: true, callTool },
    );
    assert.equal(prompted.injectedContext, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
