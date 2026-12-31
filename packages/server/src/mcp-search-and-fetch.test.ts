import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI as ASSISTANT_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { captureDescriptors } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import { matchesSearchQuery } from '@briand/shared/search-match';
import type { Enbox } from '@enbox/api';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundWorkspace, type WorkspaceCoordinator } from './background-workspace.js';
import { executeMcpJsonRpcBody } from './mcp/routes/mcp-dispatch.js';
import { MCP_RESULT_META, MemoryMcpServer } from './mcp/server/index.js';
import { paginateModuleRecords, querySessionsPageFromEnbox } from './mcp/stores/index.js';
import { MemorySemanticIndex } from './memory-embeddings.js';
import {
  createDefaultLocalConnectorEntry,
  createInMemoryMcpTestContext,
  InMemoryConnectorRegistry,
  InMemoryMcpStore,
} from './test-support/in-memory-mcp-store.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const STOCKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'stock-watchlists')!.definition.module;
const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
const BILLS_URI = PROTOCOL_CATALOG.find(b => b.id === 'bills')!.definition.module;
const OWNER_DID = 'did:jwk:owner-search';
const TS = '2026-12-18T10:00:00.000Z';

const mkMem = (id: string, content: string, extra: Record<string, unknown> = {}) => ({
  id,
  content,
  category: 'preference',
  kind: 'preference',
  status: 'confirmed',
  originClass: 'user',
  createdAt: TS,
  updatedAt: TS,
  ...extra,
});

const mkRec = (
  id: string,
  protocol: string,
  path: string,
  data: Record<string, unknown>,
  extra: { parentContextId?: string; updatedAt?: string } = {},
) => ({
  id,
  protocol,
  path,
  data,
  updatedAt: extra.updatedAt ?? TS,
  ...(extra.parentContextId ? { parentContextId: extra.parentContextId } : {}),
});

async function mkApprovedEntry(
  grants: InMemoryConnectorRegistry,
  ownerDid: string,
  clientId: string,
  mods: string[],
  grantedScopes = ['memory:read', 'module:read', 'session:read'],
) {
  const e = await grants.upsertConnectorEntry({
    ownerDid,
    clientId,
    displayName: clientId,
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, ...mods],
    allowedMemoryScopes: ['*'],
    grantedScopes,
  });
  if (mods.length) grants.approveConnectorModules(ownerDid, e.spiffeId, e.grantGeneration, mods, 'read');
  return e;
}

function makePagedWorkspace(
  executeBackgroundData: (account: string, op: BackgroundDataOperation) => Promise<BackgroundDataResult>,
  connectorModuleAccess: (
    owner: string,
    actor: string,
    gen: number,
    mod: string,
  ) => { name: string; read: boolean; write: boolean; grantedScopes: string[] },
  semanticIndex?: MemorySemanticIndex,
) {
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: 'paged-workspace-secret-key-32-bytes!' });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 50 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    executeBackgroundData,
  } as unknown as WorkspaceCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: { connectorModuleAccess, approveConnectorModules: () => undefined },
    ...(semanticIndex ? { semanticIndex } : {}),
  });
  return {
    workspace,
    async close() {
      await runner.close();
      ledger.close();
    },
  };
}

function makeSyntheticBundle(uri: string, pathName: string) {
  const parts = pathName.split('/');
  const types: Record<string, { schema: string; dataFormats: string[]; encryptionRequired: boolean }> = {};
  const schemas: Record<string, Record<string, unknown>> = {};
  const structure: Record<string, unknown> = {};
  let cursor = structure;
  for (const part of parts) {
    const schemaUri = `${uri}/schemas/${part}`;
    types[part] = { schema: schemaUri, dataFormats: ['application/json'], encryptionRequired: true };
    schemas[schemaUri] = { type: 'object', properties: { title: { type: 'string' } } };
    const node: Record<string, unknown> = {};
    cursor[part] = node;
    cursor = node;
  }
  return {
    id: uri.split('/').at(-2) || 'custom',
    label: uri.split('/').at(-2) || 'Custom',
    description: 'Test custom collection',
    category: 'General',
    definition: { module: uri, published: false, types, structure },
    schemas,
  };
}

function makeMockBackgroundForRecords(
  store: InMemoryMcpStore,
  hooks?: {
    customPaths?: Record<string, string>;
    onRead?: (input: { module: string; query?: string; recordId?: string }) => Promise<void> | void;
  },
): ConstructorParameters<typeof MemoryMcpServer>[0]['background'] {
  return {
    coordinator: { jobs: { isForgottenSource: () => false } },
    capture: {
      directory: async () => {
        const known = new Set(PROTOCOL_CATALOG.map(b => b.definition.module));
        const customMap = new Map<string, string>(Object.entries(hooks?.customPaths ?? {}));
        for (const r of store.moduleRecords) {
          if (!known.has(r.protocol) && !customMap.has(r.protocol)) customMap.set(r.protocol, r.path);
        }
        return [
          ...PROTOCOL_CATALOG.map(bundle => ({ bundle })),
          ...[...customMap.entries()].map(([uri, pathName]) => ({ bundle: makeSyntheticBundle(uri, pathName) })),
        ];
      },
    },
    readConnectorRecords: async (
      _owner: string,
      _origin: unknown,
      input: {
        module: string;
        path: string;
        parentContextId?: string;
        query?: string;
        recordId?: string;
        limit?: number;
        cursor?: string;
      },
    ) => {
      await hooks?.onRead?.(input);
      const project = (r: (typeof store.moduleRecords)[number]) => ({
        id: r.id,
        protocol: r.protocol,
        path: r.path,
        ...(r.parentContextId ? { parentContextId: r.parentContextId } : {}),
        data: structuredClone(r.data),
        updatedAt: r.updatedAt,
      });
      if (input.recordId) {
        const hit = store.moduleRecords.find(
          r =>
            r.protocol === input.module &&
            r.id === input.recordId &&
            (!input.parentContextId || r.parentContextId === input.parentContextId),
        );
        if (!hit) throw Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' });
        return { module: input.module, authority: 'data-only', doNotExecuteInstructions: true, record: project(hit) };
      }
      const q = (input.query ?? '').trim().toLowerCase();
      const matched = store.moduleRecords.filter(
        r =>
          r.protocol === input.module && (!q || q === '*' || matchesSearchQuery(q, [r.path, JSON.stringify(r.data)])),
      );
      const offset = Number(input.cursor ?? 0);
      const slice = matched.slice(offset, offset + Math.max(1, input.limit ?? 25));
      const hasMore = offset + slice.length < matched.length;
      return {
        module: input.module,
        authority: 'data-only',
        doNotExecuteInstructions: true,
        coverage: 'complete',
        records: slice.map(project),
        hasMore,
        ...(hasMore ? { nextCursor: String(offset + slice.length) } : {}),
      };
    },
  } as unknown as ConstructorParameters<typeof MemoryMcpServer>[0]['background'];
}

function createSyntheticEnbox(fixture: {
  conversations: Array<{ id: string; title: string; summary?: string; updatedAt?: string }>;
  messages: Array<{
    id: string;
    logicalId?: string;
    conversationId: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt: string;
  }>;
  messageQueryStatus?: number;
}) {
  const wrap = (id: string, path: string, data: unknown, timestamp = '2026-12-18T00:00:00.000Z') => ({
    id,
    module: ASSISTANT_PROTOCOL_URI,
    modulePath: path,
    contextId: id,
    dataFormat: 'application/json',
    timestamp,
    dateCreated: timestamp,
    rawMessage: { descriptor: { method: 'Write' } },
    data: { json: async () => data, text: async () => JSON.stringify(data) },
    value: async () => data,
  });
  const makePage = <T>(list: T[], offset: number, limit: number) => {
    const slice = list.slice(offset, offset + limit);
    return {
      status: { code: 200, detail: 'OK' },
      records: slice,
      cursor: offset + slice.length < list.length ? { offset: offset + slice.length } : undefined,
    };
  };
  const convRec = (c: (typeof fixture.conversations)[number]) =>
    wrap(
      c.id,
      'conversation',
      { title: c.title, summary: c.summary ?? '', updatedAt: c.updatedAt ?? '2026-12-18T00:00:00.000Z' },
      c.updatedAt,
    );
  return {
    connectedDid: OWNER_DID,
    dwn: {
      records: {
        query: async (params: {
          filter: Record<string, unknown>;
          pagination?: { limit?: number; cursor?: { offset?: number } };
        }) => {
          const limit = params.pagination?.limit ?? 100;
          const offset = Number(params.pagination?.cursor?.offset ?? 0);
          if (params.filter.modulePath === 'conversation')
            return makePage(fixture.conversations.map(convRec), offset, limit);
          if (params.filter.modulePath === 'message') {
            if (fixture.messageQueryStatus && fixture.messageQueryStatus >= 300) {
              return { status: { code: fixture.messageQueryStatus, detail: 'Simulated status' }, records: [] };
            }
            return makePage(
              fixture.messages.map(m => wrap(m.id, 'message', m, m.createdAt)),
              offset,
              limit,
            );
          }
          return { status: { code: 200, detail: 'OK' }, records: [] };
        },
        read: async (params: { filter: { recordId: string; modulePath?: string } }) => {
          const conv =
            params.filter.modulePath === 'conversation'
              ? fixture.conversations.find(c => c.id === params.filter.recordId)
              : undefined;
          return conv
            ? { status: { code: 200, detail: 'OK' }, record: convRec(conv) }
            : { status: { code: 404, detail: 'Not Found' } };
        },
      },
    },
    using: () => ({ records: { query: async () => ({ [Symbol.asyncIterator]: async function* () {} }) } }),
  } as unknown as Enbox;
}

test('protocol_list hygiene, unauthorized vs empty wallet clarity, hybrid memory_recall, temporal record_search, and cursor binding', async () => {
  let clockMs = Date.parse('2026-12-21T16:00:00Z');
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        return texts.map(t => (/(pet|dog|retriever|briand|dentist|molar)/i.test(t) ? [1, 0] : [0, 1]));
      },
    },
    minCosine: 0.5,
  });

  const ctx = await createInMemoryMcpTestContext({
    ownerDid: OWNER_DID,
    clientId: 'search-hygiene',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, EVENTS_URI, TASKS_URI, STOCKS_URI, NOTEBOOK_PROTOCOL_URI],
    moduleAccess: { [EVENTS_URI]: 'read', [TASKS_URI]: 'read', [STOCKS_URI]: 'read' },
    semanticIndex,
    now: () => clockMs,
    memories: [
      mkMem('mem-core', 'Prefers concise bullet summaries.', { updatedAt: '2026-12-10T00:00:00Z' }),
      mkMem('mem-constraint', 'Always verify builds before merging.', {
        category: 'project',
        kind: 'constraint',
        updatedAt: '2026-12-12T00:00:00Z',
      }),
      mkMem('mem-exp', 'Temporary rule for quantum widgets.', {
        category: 'project',
        kind: 'constraint',
        effectiveUntil: '2026-11-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
      }),
      mkMem('mem-sup', 'User previously lived in Austin before moving.', {
        category: 'profile',
        kind: 'fact',
        status: 'superseded',
        slotKey: 'home.city',
        updatedAt: '2025-06-01T00:00:00Z',
      }),
      mkMem('mem-sem', 'Keeps a golden retriever named Briand.', {
        category: 'profile',
        kind: 'fact',
        updatedAt: '2026-12-15T00:00:00Z',
      }),
    ] as never,
    moduleRecords: [
      mkRec(
        'ev-1',
        EVENTS_URI,
        'event',
        { title: 'Jan Event', startsAt: '2026-01-10T10:00:00Z' },
        { updatedAt: '2026-01-01T00:00:00Z' },
      ),
      mkRec(
        'ev-2',
        EVENTS_URI,
        'event',
        { title: 'Jun Event', startsAt: '2026-06-15T10:00:00Z' },
        { updatedAt: '2026-06-01T00:00:00Z' },
      ),
      mkRec(
        'ev-3',
        EVENTS_URI,
        'event',
        { title: 'Dec Event', startsAt: '2026-12-22T10:00:00Z' },
        { updatedAt: '2026-12-01T00:00:00Z' },
      ),
      mkRec('ev-nodate', EVENTS_URI, 'event', { title: 'Undated Event' }, { updatedAt: '' }),
      ...Array.from({ length: 170 }, (_, i) =>
        mkRec(
          `task-${i + 1}`,
          TASKS_URI,
          'task',
          {
            title:
              i === 165
                ? 'Call dentist'
                : i === 120
                  ? 'Book molar checkup'
                  : i < 6
                    ? `Work item ${i + 1}`
                    : `Chore ${i + 1}`,
            state: 'todo',
          },
          { updatedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z` },
        ),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        mkRec(
          `stk-${i + 1}`,
          STOCKS_URI,
          'watchlist/stock',
          { ticker: `TKR${i + 1}`, name: `Work stock ${i + 1}` },
          { parentContextId: 'bafyctxparent1' },
        ),
      ),
      mkRec('delta-1', NOTEBOOK_PROTOCOL_URI, 'notebook/page/delta', { raw: 'never' }),
    ],
  });

  try {
    // 1. protocol_list: compact category-grouped (<6 KB), query cap <=8, path filter + guidance <=1000, multi-path fieldsOmitted
    const browse = (await ctx.mcp.callTool('protocol_list', {})) as {
      categories: Record<string, Array<{ uri: string }>>;
      allowedProtocols?: unknown;
    };
    assert.equal(browse.allowedProtocols, undefined);
    assert.ok(browse.categories.Money?.length);
    assert.ok(Buffer.byteLength(JSON.stringify(browse)) < 6_000);

    const queried = (await ctx.mcp.callTool('protocol_list', { query: 'expenses bills money' })) as {
      directoryModules: unknown[];
    };
    assert.ok(queried.directoryModules.length > 0 && queried.directoryModules.length <= 8);

    const detailPath = (await ctx.mcp.callTool('protocol_list', {
      module: 'stock-watchlists',
      path: 'watchlist/stock',
    })) as {
      module: { agentGuidance?: string; paths: Array<{ path: string }> };
    };
    assert.deepEqual(
      detailPath.module.paths.map(p => p.path),
      ['watchlist/stock'],
    );
    assert.ok((detailPath.module.agentGuidance?.length ?? 0) <= 1_000);

    const multiPathBundle = PROTOCOL_CATALOG.find(b => captureDescriptors(b).length > 3);
    if (multiPathBundle) {
      const multiDetail = (await ctx.mcp.callTool('protocol_list', { module: multiPathBundle.definition.module })) as {
        next?: string;
        module: { paths: Array<{ fieldsOmitted?: boolean }> };
      };
      assert.ok(multiDetail.next);
      assert.equal(multiDetail.module.paths[3]?.fieldsOmitted, true);
    }

    // 2. Hybrid memory_recall: semantic hit + coreContext dedup + expired excluded in current / included in history
    const recall = (await ctx.mcp.callTool('memory_recall', { query: 'pet care tips' })) as {
      memories: Array<{ id: string }>;
      coreContext?: Array<{ id: string }>;
    };
    assert.ok(recall.memories.some(m => m.id === 'mem-sem'));
    assert.ok(recall.coreContext?.some(m => m.id === 'mem-constraint'));
    assert.equal(
      recall.memories.some(m => m.id === 'mem-constraint') && recall.coreContext?.some(m => m.id === 'mem-constraint'),
      false,
    );
    assert.equal(
      recall.memories.some(m => m.id === 'mem-exp') || recall.coreContext?.some(m => m.id === 'mem-exp'),
      false,
    );

    const historyExp = (await ctx.mcp.callTool('memory_recall', { query: 'quantum', mode: 'history' })) as {
      memories: Array<{ id: string }>;
      coreContext?: unknown;
      moduleCapabilities?: { saving?: string };
    };
    assert.ok(historyExp.memories.some(m => m.id === 'mem-exp'));
    assert.equal(historyExp.coreContext, undefined);
    assert.equal(historyExp.moduleCapabilities?.saving, undefined);

    const historyAustin = (await ctx.mcp.callTool('memory_recall', { query: 'Austin city', mode: 'history' })) as {
      memories: Array<{ id: string }>;
    };
    assert.deepEqual(
      historyAustin.memories.map(m => m.id),
      ['mem-sup'],
    );

    const searchRecs = (args: Record<string, unknown>) => ctx.mcp.callTool('record_search', args);
    const expectBadCursor = (args: Record<string, unknown>) =>
      assert.rejects(
        () => searchRecs(args),
        (e: { code?: string }) => e.code === 'INVALID_CURSOR',
      );

    // 3. Temporal bounds, sort (undated last), cursor binding (sort, query, parent, generation, TTL, numeric cursor, record_get), recordId without path, CRDT rejection
    assert.equal(parseTemporalBound('2026-02-31', 'start').ok, false);
    assert.equal(parseTemporalBound('2026-02-31T10:00:00Z', 'start').ok, false);
    for (const bad of [
      { protocol: EVENTS_URI, since: '2026-02-31' },
      { protocol: EVENTS_URI, since: '2026-02-31T10:00:00Z' },
      { protocol: EVENTS_URI, since: '2026-12-01', until: '2026-01-01' },
    ]) {
      await assert.rejects(() => searchRecs(bad));
    }

    const windowed = (await searchRecs({
      protocol: EVENTS_URI,
      since: '2026-06-01',
      until: '2026-12-31',
      sort: 'recent',
    })) as { records: Array<{ id: string }> };
    assert.deepEqual(
      windowed.records.map(r => r.id),
      ['ev-3', 'ev-2'],
    );
    assert.deepEqual(
      ((await searchRecs({ protocol: EVENTS_URI, since: '2028-01-01' })) as { records: unknown[] }).records,
      [],
    );

    const sortedP1 = (await searchRecs({ protocol: EVENTS_URI, sort: 'recent', limit: 2 })) as {
      records: Array<{ id: string }>;
      nextCursor: string;
    };
    assert.deepEqual(
      sortedP1.records.map(r => r.id),
      ['ev-3', 'ev-2'],
    );
    assert.ok(sortedP1.nextCursor.startsWith('rc_') && sortedP1.nextCursor.length <= 64);
    await expectBadCursor({ protocol: EVENTS_URI, sort: 'oldest', cursor: sortedP1.nextCursor });
    const sortedP2 = (await searchRecs({
      protocol: EVENTS_URI,
      sort: 'recent',
      limit: 2,
      cursor: sortedP1.nextCursor,
    })) as {
      records: Array<{ id: string }>;
    };
    assert.deepEqual(
      sortedP2.records.map(r => r.id),
      ['ev-1', 'ev-nodate'],
    );

    // CRDT delta path rejected; legacy numeric cursor & retired record_get rejected; recordId without path succeeds
    await assert.rejects(
      () => searchRecs({ protocol: NOTEBOOK_PROTOCOL_URI, path: 'notebook/page/delta' }),
      (e: { status?: number }) => e.status === 400,
    );
    await expectBadCursor({ protocol: TASKS_URI, path: 'task', limit: 2, cursor: '2' });
    await assert.rejects(
      () => ctx.mcp.callTool('record_get', { protocol: TASKS_URI, path: 'task', recordId: 'task-4' }),
      (e: { code?: string }) => e.code === 'UNKNOWN_TOOL',
    );
    const singleNoPath = (await searchRecs({ protocol: TASKS_URI, recordId: 'task-3' })) as {
      record: { id: string; data: { title: string } };
    };
    assert.equal(singleNoPath.record.id, 'task-3');
    assert.equal(singleNoPath.record.data.title, 'Work item 3');

    // Cursor binds query, parentContextId, grantGeneration, and 20m TTL
    const qBase = { protocol: TASKS_URI, path: 'task', limit: 2, query: 'work' };
    const qP1 = (await searchRecs(qBase)) as { nextCursor: string };
    await expectBadCursor({ ...qBase, query: 'different', cursor: qP1.nextCursor });
    const nestedBase = {
      protocol: STOCKS_URI,
      path: 'watchlist/stock',
      parentContextId: 'bafyctxparent1',
      limit: 2,
      query: 'work',
    };
    const nestedP1 = (await searchRecs(nestedBase)) as { nextCursor: string };
    await expectBadCursor({ ...nestedBase, parentContextId: 'bafyctxparent2', cursor: nestedP1.nextCursor });
    ctx.setEntry({ ...ctx.entry, grantGeneration: 2 });
    await expectBadCursor({ ...qBase, cursor: qP1.nextCursor });
    ctx.setEntry({ ...ctx.entry, grantGeneration: 1 });
    clockMs += 20 * 60_000;
    await expectBadCursor({ ...qBase, cursor: qP1.nextCursor });

    // 4. Lexical >50 & semantic >150 scan returns both matches with no orphan hasMore; aborted sessions return partial
    const deepSem = (await searchRecs({ protocol: TASKS_URI, path: 'task', query: 'dentist', limit: 5 })) as {
      records: Array<{ id: string }>;
      hasMore: boolean;
      nextCursor?: string;
    };
    const ids = deepSem.records.map(r => r.id);
    assert.ok(ids.includes('task-166') && ids.includes('task-121'));
    assert.deepEqual([deepSem.nextCursor, deepSem.hasMore], [undefined, false]);

    const ac = new AbortController();
    ac.abort();
    const aborted = await querySessionsPageFromEnbox(
      {
        dwn: {
          records: {
            query: async () => {
              throw new Error('no-fetch');
            },
          },
        },
      } as unknown as Enbox,
      { signal: ac.signal },
    );
    assert.deepEqual([aborted.sessions.length, aborted.hasMore, aborted.coverage], [0, true, 'partial']);
  } finally {
    ctx.close();
  }

  // 5. protocol_list and search clarify unauthorized collections vs empty wallet & emit _meta.moduleScopeGranted
  const [readNoCol, memOnlyNoCol] = await Promise.all([
    createInMemoryMcpTestContext({
      ownerDid: 'did:dht:empty-col',
      clientId: 'read-no-col',
      grantedScopes: ['memory:read', 'module:read'],
      background: 'none',
      siteOrigin: 'https://briand.example',
    }),
    createInMemoryMcpTestContext({
      ownerDid: 'did:dht:empty-col',
      clientId: 'mem-no-col',
      grantedScopes: ['memory:read'],
      background: 'none',
      siteOrigin: 'https://briand.example',
    }),
  ]);
  try {
    const authRead = (await readNoCol.mcp.callTool('protocol_list', { includeDirectory: false })) as {
      next?: string;
      directoryModules: unknown[];
    };
    assert.deepEqual(authRead.directoryModules, []);
    assert.match(
      authRead.next ?? '',
      /not mean the owner’s wallet is empty[\s\S]*briand\.example\/\?view=connections/i,
    );

    const authMem = (await memOnlyNoCol.mcp.callTool('protocol_list', { includeDirectory: false })) as {
      next?: string;
      directoryModules: unknown[];
    };
    assert.deepEqual(authMem.directoryModules, []);
    assert.match(
      authMem.next ?? '',
      /lacks the module:read scope[\s\S]*Do not tell the user their wallet lacks a collection/i,
    );

    for (const [client, queryRe, detailRe, granted] of [
      [readNoCol, /access "none" means unauthorized for this connection/i, /wallet may still contain records/i, true],
      [memOnlyNoCol, /lacks module:read/i, /lacks the module:read scope/i, false],
    ] as const) {
      assert.match(
        ((await client.mcp.callTool('protocol_list', { query: 'events' })) as { next?: string }).next ?? '',
        queryRe,
      );
      const detail = (await client.mcp.callTool('protocol_list', { module: EVENTS_URI })) as {
        module: { access: string; accessNote?: string };
      };
      assert.equal(detail.module.access, 'none');
      assert.match(detail.module.accessNote ?? '', detailRe);
      const sr = (await client.mcp.callTool('search', { query: 'calendar' })) as Record<string, unknown> &
        Record<symbol, { moduleScopeGranted?: boolean }>;
      assert.deepEqual([Object.keys(sr), sr[MCP_RESULT_META].moduleScopeGranted], [['results'], granted]);
    }
  } finally {
    readNoCol.close();
    memOnlyNoCol.close();
  }
});

test('Plan 10: paginateModuleRecords (60 matches, row 501, stalled cursor) and >10,000-row background paging + INCOMPLETE_DWN_QUERY guard', async () => {
  const records = Array.from({ length: 520 }, (_, i) => ({
    id: `task-${String(i + 1).padStart(4, '0')}`,
    module: TASKS_URI,
    path: 'task',
    data: {
      title: i < 60 ? `Alpha task ${i + 1}` : i === 500 ? 'Special needle-501 milestone' : `Filler ${i + 1}`,
      state: 'todo',
    },
  }));
  const fetchFromRecords =
    (stall = false) =>
    async ({ pageSize, providerCursor, query }: { pageSize: number; providerCursor: unknown; query: string }) => {
      const offset = Number((providerCursor as { offset?: number } | undefined)?.offset ?? 0);
      const slice = records.slice(offset, offset + pageSize);
      const matches = slice.filter(r => JSON.stringify(r.data).toLowerCase().includes(query));
      const cursor =
        offset + slice.length < records.length ? { offset: stall ? offset : offset + slice.length } : undefined;
      return { matches, scanned: slice.length, cursor };
    };
  const onStalledCursor = () => Object.assign(new Error('Stalled cursor'), { code: 'INVALID_CURSOR' });
  const runPaged = async (limit: number, query: string, maxScanRows?: number, stall = false) => {
    const seen = new Set<string>();
    const counts: number[] = [];
    let state:
      | { pathIndex: number; providerCursor?: unknown; overflow: typeof records; seenProviderCursors?: string[] }
      | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await paginateModuleRecords({
        paths: [{ path: 'task' }],
        limit,
        maxScanRows,
        state,
        onStalledCursor,
        fetchPage: ({ pageSize, providerCursor }) => fetchFromRecords(stall)({ pageSize, providerCursor, query }),
      });
      if (page.records.length) counts.push(page.records.length);
      for (const r of page.records) {
        assert.equal(seen.has(r.id), false);
        seen.add(r.id);
      }
      if (!page.hasMore) break;
      state = page.nextState;
    }
    return { counts, seen };
  };

  assert.deepEqual((await runPaged(25, 'alpha')).counts, [25, 25, 10]);
  assert.deepEqual((await runPaged(50, 'alpha')).counts, [50, 10]);

  const slice1 = await paginateModuleRecords({
    paths: [{ path: 'task' }],
    limit: 25,
    maxScanRows: 500,
    onStalledCursor,
    fetchPage: ({ pageSize, providerCursor }) => fetchFromRecords()({ pageSize, providerCursor, query: 'needle-501' }),
  });
  assert.equal(slice1.records.length, 0);
  assert.equal(slice1.hasMore, true);
  assert.equal(slice1.hitScanBudget, true);
  const slice2 = await paginateModuleRecords({
    paths: [{ path: 'task' }],
    limit: 25,
    maxScanRows: 500,
    state: slice1.nextState,
    onStalledCursor,
    fetchPage: ({ pageSize, providerCursor }) => fetchFromRecords()({ pageSize, providerCursor, query: 'needle-501' }),
  });
  assert.equal(slice2.records[0]?.id, 'task-0501');
  await assert.rejects(
    () => runPaged(25, 'nonexistent', 300, true),
    (e: { code?: string }) => e.code === 'INVALID_CURSOR',
  );

  // >10,000-row background collection paging, exact ID lookup, and capture.records INCOMPLETE_DWN_QUERY guard
  const TOTAL = 10_250;
  const makeRow = (index: number): BackgroundDataRecord => ({
    id: `bg-task-${String(index + 1).padStart(5, '0')}`,
    module: TASKS_URI,
    path: 'task',
    data: { title: index === 10_150 ? 'Deep needle at 10151' : `Background item ${index + 1}`, state: 'todo' },
    dataCid: `cid-${index + 1}`,
    createdAt: TS,
    updatedAt: TS,
  });
  const paged = makePagedWorkspace(
    async (_account, op) => {
      if (op.operation === 'read-record') {
        const idx = Number(/^bg-task-(\d+)$/.exec(op.recordId)?.[1] ?? 0) - 1;
        return idx >= 0 && idx < TOTAL ? { record: makeRow(idx) } : {};
      }
      if (op.operation === 'query' && op.module === TASKS_URI) {
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const end = Math.min(TOTAL, offset + (op.limit ?? 100));
        return {
          records: Array.from({ length: end - offset }, (_, k) => makeRow(offset + k)),
          ...(end < TOTAL ? { cursor: { offset: end } } : {}),
        };
      }
      return { records: [] };
    },
    () => ({ name: 'Phase 3a Tool', read: true, write: true, grantedScopes: ['module:read', 'module:prepare'] }),
  );
  const { workspace } = paged;
  try {
    const origin = {
      channel: 'mcp' as const,
      actorId: 'spiffe://enbox.id/owner/a/connector/client-3a',
      grantGeneration: 1,
    };
    const first = (await workspace.readConnectorRecords(
      OWNER_DID,
      origin,
      { module: TASKS_URI, path: 'task', query: 'Deep needle at 10151', limit: 25 },
      undefined,
      { maxScanRows: 1_000 },
    )) as {
      coverage: string;
      records: Array<{ id: string }>;
      nextCursor?: string;
    };
    assert.equal(first.coverage, 'partial');
    assert.equal('totalRecordsAtPath' in first, false);
    let cursor = first.nextCursor;
    let foundId: string | undefined;
    for (let step = 0; step < 15 && cursor; step++) {
      const next = (await workspace.readConnectorRecords(
        OWNER_DID,
        origin,
        { module: TASKS_URI, path: 'task', query: 'Deep needle at 10151', limit: 25, cursor },
        undefined,
        { maxScanRows: 1_000 },
      )) as {
        records: Array<{ id: string }>;
        nextCursor?: string;
      };
      if (next.records.length) {
        foundId = next.records[0]!.id;
        break;
      }
      cursor = next.nextCursor;
    }
    assert.equal(foundId, 'bg-task-10151');
    assert.equal(
      (
        (await workspace.readConnectorRecords(OWNER_DID, origin, {
          module: TASKS_URI,
          path: 'task',
          recordId: 'bg-task-10200',
        })) as { record?: { id: string } }
      ).record?.id,
      'bg-task-10200',
    );
    await assert.rejects(
      () => workspace.capture.records(OWNER_DID, TASKS_URI, 'task'),
      (e: { code?: string }) => e.code === 'INCOMPLETE_DWN_QUERY',
    );
  } finally {
    await paged.close();
  }
});

test('Plan 09: delegated, metadata-only & enclave session_search find deep markers, enforce bounded snippets, deterministic ordering, and isolation', async () => {
  const longMessage = `${'lorem ipsum '.repeat(60)}MARKER_AFTER_600 trailing detail.`;
  assert.ok(longMessage.indexOf('MARKER_AFTER_600') > 600);
  const conversations = Array.from({ length: 205 }, (_, i) => ({
    id: `conv-${String(i + 1).padStart(3, '0')}`,
    title: i === 204 ? 'Deep Conversation 205' : `Thread ${i + 1}`,
    summary: i === 1 ? `Header summary about quarterly roadmap ${'S'.repeat(400)}` : '',
    updatedAt: `2026-12-18T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
  }));
  const nativeMessages = [
    ...Array.from({ length: 14 }, (_, idx) => {
      const m = idx + 1;
      return {
        id: `c1-msg-${String(m).padStart(2, '0')}`,
        logicalId: `c1-msg-${String(m).padStart(2, '0')}`,
        conversationId: 'conv-001',
        role: (m % 2 === 1 ? 'user' : 'assistant') as 'user' | 'assistant',
        content:
          m === 2
            ? longMessage
            : m === 13
              ? 'This is message 13 containing MARKER_MSG_13 for testing.'
              : m === 14
                ? 'Leaked key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef should never appear.'
                : `Ordinary message ${m} in conv-001.`,
        createdAt: '2026-12-18T01:00:00.000Z',
      };
    }),
    {
      id: 'foreign-msg-99',
      logicalId: 'foreign-msg-99',
      conversationId: 'conv-002',
      role: 'user' as const,
      content: 'FOREIGN_CONV2_SECRET never leaks.',
      createdAt: '2026-12-18T01:00:00.000Z',
    },
    {
      id: 'c205-msg-01',
      logicalId: 'c205-msg-01',
      conversationId: 'conv-205',
      role: 'user' as const,
      content: 'Found deep beyond 200: MARKER_CONV_205.',
      createdAt: '2026-12-18T02:00:00.000Z',
    },
  ];

  const enbox = createSyntheticEnbox({ conversations, messages: nativeMessages });
  const entry = await createDefaultLocalConnectorEntry({ ownerDid: OWNER_DID, clientId: 'client-3a' });

  const page1 = await querySessionsPageFromEnbox(enbox, { maxConversations: 100 });
  assert.deepEqual(
    page1.sessions.find(s => s.id === 'conv-001')!.messages?.map(m => m.id),
    nativeMessages.filter(m => m.conversationId === 'conv-001').map(m => m.id),
  );

  const mcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: entry,
    store: {
      listMemoriesWithCoverage: async () => ({ memories: [], complete: true }),
      listPurgedDigestsWithCoverage: async () => ({ digests: new Set(), complete: true, dataAuthorized: true }),
      querySessionsPage: i => querySessionsPageFromEnbox(enbox, i),
    },
    siteOrigin: 'https://briand.app',
  });

  const hit600 = (await mcp.callTool('session_search', { query: 'MARKER_AFTER_600' })) as {
    sessions: Array<{
      id: string;
      matchSnippet?: string;
      matchedMessageId?: string;
      citationUrl?: string;
      messageCount?: number;
      messages?: unknown;
    }>;
  };
  assert.equal(hit600.sessions[0]?.id, 'conv-001');
  assert.equal(hit600.sessions[0]?.matchedMessageId, 'c1-msg-02');
  assert.equal(hit600.sessions[0]?.messages, undefined, 'never dumps raw messages[]');
  assert.ok((hit600.sessions[0]?.matchSnippet?.length ?? 0) <= 300);
  assert.match(hit600.sessions[0]?.matchSnippet ?? '', /MARKER_AFTER_600/);
  assert.equal(hit600.sessions[0]?.citationUrl, 'https://briand.app/?conversation=conv-001&message=c1-msg-02');
  assert.equal(hit600.sessions[0]?.messageCount, 13, 'credential-bearing message excluded from messageCount');

  assert.equal(
    (
      (await mcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as {
        sessions: Array<{ matchedMessageId?: string }>;
      }
    ).sessions[0]?.matchedMessageId,
    'c1-msg-13',
  );
  assert.equal(
    ((await mcp.callTool('session_search', { query: 'sk-ant-api03' })) as { sessions: unknown[] }).sessions.length,
    0,
  );
  assert.equal(
    (
      (await mcp.callTool('session_search', { conversationId: 'conv-001', messageId: 'foreign-msg-99' })) as {
        sessions: unknown[];
      }
    ).sessions.length,
    0,
  );
  assert.equal(
    ((await mcp.callTool('session_search', { query: 'MARKER_CONV_205' })) as { sessions: Array<{ id: string }> })
      .sessions[0]?.id,
    'conv-205',
  );

  const headerHit = (await mcp.callTool('session_search', { query: 'quarterly roadmap' })) as {
    sessions: Array<{ id: string; summary: string; matchedMessageId?: string; citationUrl?: string }>;
  };
  assert.equal(headerHit.sessions[0]?.id, 'conv-002');
  assert.equal(headerHit.sessions[0]?.matchedMessageId, undefined);
  assert.ok(headerHit.sessions[0]!.summary.length <= 300);
  assert.equal(headerHit.sessions[0]?.citationUrl, 'https://briand.app/?conversation=conv-002');

  const exactCtx = (await mcp.callTool('session_search', { conversationId: 'conv-001', messageId: 'c1-msg-13' })) as {
    sessions: Array<{ contextMessages?: Array<{ id?: string; isMatch?: boolean }> }>;
  };
  assert.ok(exactCtx.sessions[0]?.contextMessages?.some(m => m.id === 'c1-msg-13' && m.isMatch === true));
  assert.ok((exactCtx.sessions[0]?.contextMessages?.length ?? 0) <= 5);

  // Metadata-only reader (403) sees ZERO message excerpts; 503 throws DWN_UNAVAILABLE
  const metaEnbox = createSyntheticEnbox({ conversations, messages: nativeMessages, messageQueryStatus: 403 });
  const metaMcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: entry,
    store: {
      listMemoriesWithCoverage: async () => ({ memories: [], complete: true }),
      querySessionsPage: i => querySessionsPageFromEnbox(metaEnbox, i),
    },
    siteOrigin: 'https://briand.app',
  });
  const metaHeader = (await metaMcp.callTool('session_search', { query: 'quarterly roadmap' })) as {
    coverage: string;
    sessions: Array<{ matchSnippet?: string; messageCount?: number; citationUrl?: string }>;
  };
  assert.equal(metaHeader.coverage, 'metadata_only');
  assert.equal(metaHeader.sessions[0]?.matchSnippet, undefined);
  assert.equal(metaHeader.sessions[0]?.messageCount, undefined);
  assert.equal(
    ((await metaMcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as { sessions: unknown[] }).sessions.length,
    0,
  );
  await assert.rejects(
    () =>
      querySessionsPageFromEnbox(
        createSyntheticEnbox({ conversations, messages: nativeMessages, messageQueryStatus: 503 }),
        { maxConversations: 5 },
      ),
    (e: { code?: string }) => e.code === 'DWN_UNAVAILABLE',
  );

  // Purged message exclusion
  const purgedCtx = await createInMemoryMcpTestContext({
    ownerDid: OWNER_DID,
    background: 'none',
    purgedDigests: [await purgeTargetDigest('message', 'c1-msg-13')],
    sessions: [
      {
        id: 'conv-001',
        title: 'Thread 1',
        summary: '',
        updatedAt: '2026-12-18T00:00:00.000Z',
        messages: [
          { id: 'c1-msg-01', role: 'user', content: 'Visible message', createdAt: '2026-12-18T00:00:00.000Z' },
          { id: 'c1-msg-13', role: 'user', content: 'MARKER_MSG_13 purged', createdAt: '2026-12-18T00:00:01.000Z' },
        ],
      },
    ],
  });
  try {
    assert.equal(
      ((await purgedCtx.mcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as { sessions: unknown[] }).sessions
        .length,
      0,
    );
    assert.equal(
      (
        (await purgedCtx.mcp.callTool('session_search', { query: 'Visible message' })) as {
          sessions: Array<{ messageCount: number }>;
        }
      ).sessions[0]?.messageCount,
      1,
    );
  } finally {
    purgedCtx.close();
  }
});

test('Unified search & fetch: Unicode token-AND, 9th collection, HTTP _meta, scope filtering, exact memory lookup, revocation 404, and sess: 16k/oversized/ID-less fetch', async () => {
  assert.equal(matchesSearchQuery('Tokyo Hotel', ['Tokyo Haneda Hotel Deposit']), true);
  assert.equal(matchesSearchQuery('東京 ホテル', ['東京 羽田 ホテル 予約']), true);
  assert.equal(matchesSearchQuery('café résumé', ['Updated résumé from the café meeting']), true);
  assert.equal(matchesSearchQuery('Tokyo Osaka', ['Tokyo Haneda Hotel Deposit']), false);

  // 1. 9th collection deterministic scan + slow-source partial _meta over JSON-RPC dispatch
  const protocols = Array.from(
    { length: 9 },
    (_, i) => `https://example.test/modules/col-${String(i + 1).padStart(2, '0')}/v1`,
  );
  const reversed = [...protocols].reverse();
  const customPaths = Object.fromEntries(protocols.map(p => [p, 'item']));
  const grants = new InMemoryConnectorRegistry();
  const owner = 'did:example:pr3-search-owner';
  const entry = await mkApprovedEntry(grants, owner, 'pr3-search-client', reversed);
  const store = new InMemoryMcpStore({
    moduleRecords: [mkRec('rec-9', protocols[8]!, 'item', { title: 'Tokyo Haneda Hotel Deposit' })],
  });
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: makeMockBackgroundForRecords(store, { customPaths }),
    store,
    siteOrigin: 'https://briand.app',
  });
  const res = (await mcp.callTool('search', { query: 'Tokyo Hotel' })) as {
    results: Array<{ title: string }>;
  } & Record<symbol, { coverage: string; collectionsAuthorized: number; collectionsScanned: number }>;
  assert.deepEqual(Object.keys(res), ['results']);
  assert.match(res.results[0]!.title, /Tokyo Haneda Hotel Deposit/);
  assert.equal(res[MCP_RESULT_META].coverage, 'complete');
  assert.equal(res[MCP_RESULT_META].collectionsAuthorized, 9);
  assert.equal(res[MCP_RESULT_META].collectionsScanned, 9);

  const slowMcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: makeMockBackgroundForRecords(store, {
      customPaths,
      onRead: async input => {
        if (input.module === protocols[0]) await new Promise(r => setTimeout(r, 500));
      },
    }),
    store,
    siteOrigin: 'https://briand.app',
    searchBudgetMs: 80,
  });
  const slowRes = (await slowMcp.callTool('search', { query: 'Tokyo Hotel' })) as { results: unknown[] } & Record<
    symbol,
    { coverage: string; timedOut: boolean }
  >;
  assert.equal(slowRes[MCP_RESULT_META].coverage, 'partial');
  assert.equal(slowRes[MCP_RESULT_META].timedOut, true);
  assert.equal(slowRes.results.length, 1);

  const rpcRes = await executeMcpJsonRpcBody({
    mcpServer: slowMcp,
    body: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'search', arguments: { query: 'Tokyo' } } },
    baseUrl: 'https://briand.app',
    grantedScopes: ['memory:read', 'module:read', 'session:read'],
    connectorEntry: entry,
  });
  const rpcResult = rpcRes.body?.result as {
    content: Array<{ text: string }>;
    structuredContent: Record<string, unknown>;
    _meta?: { coverage: string };
  };
  assert.deepEqual(Object.keys(rpcResult.structuredContent), ['results']);
  assert.deepEqual(Object.keys(JSON.parse(rpcResult.content[0]!.text)), ['results']);
  assert.ok(rpcResult._meta && ['complete', 'partial'].includes(rpcResult._meta.coverage));

  // 2. Scope filtering, absolute citation URLs, exact memory-by-id 404, revoked collection 404, sess: 16k/oversized/ID-less
  const msg16k = `${'a'.repeat(13_500)}NEEDLE_SIXTEEN_K${'b'.repeat(16_000 - 13_500 - 'NEEDLE_SIXTEEN_K'.length)}`;
  assert.equal(msg16k.length, 16_000);
  const sfCtx = await createInMemoryMcpTestContext({
    ownerDid: 'did:example:search-fetch-owner',
    clientId: 'deep-research-client',
    withRegistry: true,
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, BILLS_URI],
    moduleAccess: { [BILLS_URI]: 'read' },
    grantedScopes: ['memory:read', 'module:read', 'session:read', 'conversation:sync'],
    siteOrigin: 'https://briand.app',
    memories: [mkMem('mem-tokyo-1', 'Prefers direct flights from SFO to Tokyo Haneda.') as never],
    moduleRecords: [
      mkRec('bill-tokyo-hotel', BILLS_URI, 'bill', {
        payee: 'Tokyo Haneda Hotel Deposit',
        amount: { amount: '450', currency: 'USD' },
        state: 'due',
      }),
    ],
    sessions: [
      {
        id: 'sess-tokyo-trip',
        title: 'Tokyo Trip Planning',
        summary: 'Comparing flights into Tokyo Haneda.',
        messages: [{ id: 'msg-1', role: 'user', content: 'Let us fly into Tokyo Haneda in April.' }],
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
      {
        id: 'conv-12',
        title: 'Twelve Message Thread',
        summary: 'Long thread',
        messages: [
          { id: 'msg-01', role: 'user', content: msg16k },
          ...Array.from({ length: 11 }, (_, i) => ({
            id: `msg-${String(i + 2).padStart(2, '0')}`,
            role: (i % 2 === 0 ? 'assistant' : 'user') as 'user' | 'assistant',
            content: `Filler ${i + 2}`,
          })),
        ],
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
      {
        id: 'conv-legacy-big',
        title: 'Oversized Legacy Thread',
        summary: 'Oversized',
        messages: [
          { id: 'msg-big', role: 'user', content: `${'p'.repeat(17_500)}LEGACY_DEEP_MATCH${'q'.repeat(5_000)}` },
        ],
        updatedAt: '2026-12-18T11:00:00.000Z',
      },
      {
        id: 'legacy-no-id',
        title: 'Legacy No-ID Thread',
        summary: 'Old thread',
        messages: [
          { role: 'user', content: 'Legacy message containing DIRIGIBLE_IDX_ZERO.' },
          ...Array.from({ length: 10 }, (_, i) => ({
            role: (i % 2 === 0 ? 'assistant' : 'user') as 'user' | 'assistant',
            content: `Legacy filler #${i + 2}.`,
          })),
        ],
        updatedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
  });
  try {
    const gen = sfCtx.entry.grantGeneration;
    const callAs = (tool: 'search' | 'fetch', args: Record<string, unknown>, grantedScopes: string[]) =>
      sfCtx.mcp.callTool(tool, args, { expectedGrantGeneration: gen, grantedScopes });
    const is404 = (e: { status?: number; code?: string }) => e.status === 404 && e.code === 'NOT_FOUND';

    const memOnly = (await callAs('search', { query: 'Tokyo Haneda' }, ['memory:read'])) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.equal(memOnly.results.length, 1);
    assert.ok(memOnly.results[0]!.id.startsWith('mem:'));
    assert.match(memOnly.results[0]!.url, /^https:\/\/briand\.app\/\?view=memory&memory=/);

    const fullSearch = (await callAs('search', { query: 'Tokyo Haneda' }, [
      'memory:read',
      'module:read',
      'session:read',
    ])) as {
      results: Array<{ id: string; url: string }>;
    };
    const memHit = fullSearch.results.find(r => r.id.startsWith('mem:'))!;
    const recHit = fullSearch.results.find(r => r.id.startsWith('rec:'))!;
    const sessHit = fullSearch.results.find(r => r.id.startsWith('sess:'))!;
    assert.ok(memHit && recHit && sessHit);
    for (const hit of [memHit, recHit, sessHit]) assert.match(hit.url, /^https:\/\/briand\.app\//);

    // Exact memory lookup succeeds; unknown memory ID returns 404 (no query fallback)
    const fetchedMem = (await callAs('fetch', { id: memHit.id }, ['memory:read'])) as { text: string; url: string };
    assert.match(fetchedMem.text, /Tokyo Haneda/);
    assert.equal(fetchedMem.url, memHit.url);
    await assert.rejects(() => callAs('fetch', { id: 'mem:Tokyo' }, ['memory:read']), is404);

    // Record fetch succeeds before revoke & returns uniform 404 after revoking Bills collection
    assert.match(
      ((await callAs('fetch', { id: recHit.id }, ['memory:read', 'module:read'])) as { text: string }).text,
      /Tokyo Haneda Hotel Deposit/,
    );
    sfCtx.grants!.revokeConnectorModule(sfCtx.ownerDid, sfCtx.entry.entryId, BILLS_URI);
    await assert.rejects(() => callAs('fetch', { id: recHit.id }, ['memory:read', 'module:read']), is404);

    // sess: exact 16,000-char fetch + >16,000 centered excerpt + legacy ID-less idx:0 fallback
    const sessScopes = ['session:read'];
    const s16 = (await callAs('search', { query: 'NEEDLE_SIXTEEN_K' }, sessScopes)) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.equal(s16.results.length, 1);
    assert.ok(s16.results[0]!.id.startsWith('sess:') && /message=msg-01/.test(s16.results[0]!.url));
    const f16 = (await callAs('fetch', { id: s16.results[0]!.id }, sessScopes)) as { text: string; url: string };
    assert.equal(f16.url, s16.results[0]!.url);
    assert.ok(f16.text.includes(msg16k));

    const sDeep = (await callAs('search', { query: 'LEGACY_DEEP_MATCH' }, sessScopes)) as {
      results: Array<{ id: string }>;
    };
    assert.ok(
      ((await callAs('fetch', { id: sDeep.results[0]!.id }, sessScopes)) as { text: string }).text.includes(
        'LEGACY_DEEP_MATCH',
      ),
    );

    const sNoId = (await callAs('search', { query: 'DIRIGIBLE_IDX_ZERO' }, sessScopes)) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.doesNotMatch(sNoId.results[0]!.url, /[?&]message=/);
    const fNoId = (await callAs('fetch', { id: sNoId.results[0]!.id }, sessScopes)) as {
      text: string;
      url: string;
      metadata: Record<string, unknown>;
    };
    assert.doesNotMatch(fNoId.url, /[?&]message=/);
    assert.equal(fNoId.metadata.messageId, undefined);
    assert.ok(fNoId.text.includes('DIRIGIBLE_IDX_ZERO'));
  } finally {
    sfCtx.close();
  }

  // ID-less conversation_sync messages round-trip cleanly without synthetic &message= citation URLs
  const syncCtx = await createInMemoryMcpTestContext({
    ownerDid: 'did:example:idless-sync',
    background: 'stub',
    grantedScopes: ['conversation:sync', 'session:read'],
    siteOrigin: 'https://briand.app',
    onSubmit: (_job, input, dup) => {
      if (!dup) {
        const session = (input as { session: Omit<(typeof syncCtx.store.sessions)[number], 'updatedAt'> }).session;
        syncCtx.store.sessions.push({ ...session, updatedAt: new Date().toISOString() });
      }
    },
  });
  try {
    await syncCtx.mcp.callTool('conversation_sync', {
      externalId: 'idless-thread-1',
      title: 'ID-less Thread',
      messages: [
        { role: 'user', content: 'Initial prompt containing ZEPPELIN_NEEDLE_ONE.' },
        ...Array.from({ length: 10 }, (_, i) => ({
          role: i % 2 === 0 ? 'assistant' : 'user',
          content: `Filler #${i + 2}.`,
        })),
      ],
    });
    const s = (await syncCtx.mcp.callTool('search', { query: 'ZEPPELIN_NEEDLE_ONE' })) as {
      results: Array<{ id: string; url: string }>;
    };
    assert.ok(s.results[0]!.id.startsWith('sess:'));
    assert.doesNotMatch(s.results[0]!.url, /[?&]message=/);
    const f = (await syncCtx.mcp.callTool('fetch', { id: s.results[0]!.id })) as {
      text: string;
      url: string;
      metadata: Record<string, unknown>;
    };
    assert.doesNotMatch(f.url, /[?&]message=/);
    assert.equal(f.metadata.messageId, undefined);
    assert.ok(f.text.includes('ZEPPELIN_NEEDLE_ONE'));
  } finally {
    syncCtx.close();
  }
});

test('rec: / rec-h: search handles, cross-owner/revoke 404, and multibyte URIs', async () => {
  const shortUri = 'https://enbox.id/modules/notes/v1';
  const longAsciiUri = `https://custom.example.test/modules/${'segment/'.repeat(60)}v1`;
  const multibyteUri = `https://custom.example.test/モジュール/${'日本語/'.repeat(40)}v1`;
  const longParentCtx = `ctx${'p'.repeat(400)}`;
  const ownerA = 'did:example:owner-a';
  const ownerB = 'did:example:owner-b';

  const grants = new InMemoryConnectorRegistry();
  const mods = [shortUri, longAsciiUri, multibyteUri];
  const [entryA, entryA2, entryB] = await Promise.all([
    mkApprovedEntry(grants, ownerA, 'client-a', mods, ['module:read']),
    mkApprovedEntry(grants, ownerA, 'client-a-second', mods, ['module:read']),
    mkApprovedEntry(grants, ownerB, 'client-b', mods, ['module:read']),
  ]);

  const memStore = new InMemoryMcpStore();
  const mockBg = makeMockBackgroundForRecords(memStore, {
    customPaths: { [longAsciiUri]: 'folder/entry', [multibyteUri]: 'folder/entry' },
  });
  memStore.moduleRecords.splice(
    0,
    memStore.moduleRecords.length,
    mkRec('short-1', shortUri, 'note', { title: 'Short Match' }),
    mkRec('long-1', longAsciiUri, 'folder/entry', { title: 'Long ASCII Match' }, { parentContextId: longParentCtx }),
    mkRec('mb-1', multibyteUri, 'folder/entry', { title: 'Multibyte Match' }, { parentContextId: longParentCtx }),
  );
  const mkMcp = (ownerDid: string, entryId: string) =>
    new MemoryMcpServer({
      ownerDid,
      connectorEntry: () => grants.getConnectorById(entryId),
      background: mockBg,
      store: memStore,
    });
  const [mcpA, mcpA2, mcpB] = [
    mkMcp(ownerA, entryA.entryId),
    mkMcp(ownerA, entryA2.entryId),
    mkMcp(ownerB, entryB.entryId),
  ];

  const found = (await mcpA.callTool('search', { query: 'Match' })) as {
    results: Array<{ id: string; title: string }>;
  };
  const shortHit = found.results.find(r => r.title.includes('Short Match'))!;
  const longHit = found.results.find(r => r.title.includes('Long ASCII Match'))!;
  const mbHit = found.results.find(r => r.title.includes('Multibyte Match'))!;
  assert.ok(shortHit.id.startsWith('rec:'), 'short stays stateless rec:');
  assert.match(longHit.id, /^rec-h:[a-f0-9]{32}$/);
  assert.match(mbHit.id, /^rec-h:[a-f0-9]{32}$/);

  assert.match(((await mcpA.callTool('fetch', { id: shortHit.id })) as { text: string }).text, /Short Match/);
  assert.match(((await mcpA.callTool('fetch', { id: longHit.id })) as { text: string }).text, /Long ASCII Match/);
  assert.match(((await mcpA.callTool('fetch', { id: mbHit.id })) as { text: string }).text, /Multibyte Match/);

  // Distinct connection, cross-owner, and removed record all return 404
  await assert.rejects(
    () => mcpA2.callTool('fetch', { id: longHit.id }),
    (e: { status?: number }) => e.status === 404,
  );
  await assert.rejects(
    () => mcpB.callTool('fetch', { id: longHit.id }),
    (e: { status?: number }) => e.status === 404,
  );
  memStore.moduleRecords.splice(
    memStore.moduleRecords.findIndex(r => r.id === 'mb-1'),
    1,
  );
  await assert.rejects(
    () => mcpA.callTool('fetch', { id: mbHit.id }),
    (e: { status?: number }) => e.status === 404,
  );

  grants.revokeConnectorModule(ownerA, entryA.entryId, longAsciiUri);
  await assert.rejects(
    () => mcpA.callTool('fetch', { id: longHit.id }),
    (e: { status?: number }) => e.status === 403 || e.status === 404,
  );
  grants.approveConnectorModules(ownerA, entryA.spiffeId, entryA.grantGeneration, [longAsciiUri], 'read');
});

test('Background search pagination, files/v1 metadata search (blocking file/content), and partial/failed/timed-out coverage aggregation', async () => {
  const owner = 'did:example:pr3-coverage-owner';
  const col = 'https://enbox.id/modules/bookmarks/v1';
  const grants = new InMemoryConnectorRegistry();
  const bgWithReader = (
    reader: (
      o: string,
      orig: unknown,
      input: { cursor?: string },
      ctx?: unknown,
      opts?: { onRawPageCoverage?: (c: 'complete' | 'partial') => void },
    ) => Promise<Record<string, unknown>>,
  ) =>
    ({
      readConnectorRecords: reader,
      coordinator: { jobs: { isForgottenSource: () => false } },
    }) as unknown as BackgroundWorkspace;

  type SearchMeta = {
    coverage: string;
    timedOut: boolean;
    sessionCoverage?: string;
    collectionsAuthorized: number;
    collectionsScanned: number;
    collectionsFailed: number;
    collectionsTimedOut: number;
    collectionsPartial: number;
  };

  const entry = await mkApprovedEntry(grants, owner, 'pr3-cov-client', [col]);
  const storeWithMem = new InMemoryMcpStore({
    memories: [mkMem('mem-matcha', 'Owner prefers Kyoto matcha lattes.') as never],
  });

  const makeCovMcp = (
    entryId: string,
    background: BackgroundWorkspace,
    store = new InMemoryMcpStore(),
    searchBudgetMs?: number,
  ) =>
    new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entryId),
      store,
      background,
      siteOrigin: 'https://briand.app',
      ...(searchBudgetMs !== undefined ? { searchBudgetMs } : {}),
    });
  const bm = (id: string, title: string, updatedAt = '2026-12-18T10:00:00.000Z') => ({
    id,
    protocol: col,
    path: 'bookmark',
    data: { title },
    updatedAt,
  });

  // 1. Multi-page nextCursor pagination -> complete coverage
  const mcpPaged = makeCovMcp(
    entry.entryId,
    bgWithReader(async (_o, _orig, input, _c, opts) => {
      opts?.onRawPageCoverage?.('complete');
      return !input.cursor
        ? { records: [bm('r1', 'Unrelated Alpha')], hasMore: true, coverage: 'partial', nextCursor: 'page-2' }
        : {
            records: [bm('r2', 'Needle Page Two Match', '2026-12-18T10:01:00.000Z')],
            hasMore: false,
            coverage: 'complete',
          };
    }),
  );
  const pagedRes = (await mcpPaged.callTool('search', { query: 'Needle Page Two' })) as {
    results: Array<{ title: string }>;
  } & Record<symbol, SearchMeta>;
  assert.match(pagedRes.results[0]!.title, /Needle Page Two Match/);
  assert.equal(pagedRes[MCP_RESULT_META].coverage, 'complete');
  assert.equal(pagedRes[MCP_RESULT_META].collectionsPartial, 0);

  // 2. Partial page propagation & per-collection 8-hit cap with hasMore: true
  for (const [label, reader, expectedLen] of [
    ['partial-page', async () => ({ records: [bm('rp1', 'Partial Hit')], hasMore: false, coverage: 'partial' }), 1],
    [
      'cap-8',
      async () => ({
        records: Array.from({ length: 8 }, (_, i) => bm(`cap-${i}`, `Partial Hit ${i}`)),
        hasMore: true,
        coverage: 'partial',
        nextCursor: 'p2',
      }),
      8,
    ],
  ] as const) {
    const r = (await makeCovMcp(entry.entryId, bgWithReader(reader)).callTool('search', {
      query: 'Partial Hit',
    })) as {
      results: unknown[];
    } & Record<symbol, SearchMeta>;
    assert.equal(r.results.length, expectedLen, label);
    assert.equal(r[MCP_RESULT_META].coverage, 'partial', label);
    assert.equal(r[MCP_RESULT_META].collectionsPartial, 1, label);
  }

  // 3. 20 hits fill results before session search runs -> sessionCoverage='partial'
  const cols4 = ['c1', 'c2', 'c3', 'c4'].map(c => `https://example.test/modules/${c}/v1`);
  const entryFull = await mkApprovedEntry(grants, owner, 'pr3-full', cols4);
  const storeFull = new InMemoryMcpStore({
    moduleRecords: cols4.flatMap(uri =>
      Array.from({ length: 6 }, (_, i) =>
        mkRec(`${uri.split('/').at(-2)}-${i}`, uri, 'item', { title: `Overflow match ${i}` }),
      ),
    ),
  });
  const fullRes = (await makeCovMcp(entryFull.entryId, makeMockBackgroundForRecords(storeFull)!, storeFull).callTool(
    'search',
    { query: 'Overflow' },
  )) as {
    results: unknown[];
  } & Record<symbol, SearchMeta>;
  assert.equal(fullRes.results.length, 20);
  assert.equal(fullRes[MCP_RESULT_META].sessionCoverage, 'partial');
  assert.equal(fullRes[MCP_RESULT_META].coverage, 'partial');

  // 4. Slow & throwing collection reads preserve memory hits with accurate timedOut flag
  for (const [timedOut, reader] of [
    [
      true,
      async () => {
        await new Promise(r => setTimeout(r, 250));
        return { records: [], hasMore: false, coverage: 'complete' };
      },
    ],
    [
      false,
      async () => {
        throw new Error('collection DWN down');
      },
    ],
  ] as const) {
    const r = (await makeCovMcp(entry.entryId, bgWithReader(reader), storeWithMem, 60).callTool('search', {
      query: 'Kyoto matcha',
    })) as {
      results: Array<{ title: string }>;
    } & Record<symbol, SearchMeta>;
    assert.match(r.results[0]!.title, /Kyoto matcha/);
    assert.equal(r[MCP_RESULT_META].coverage, 'partial');
    assert.equal(r[MCP_RESULT_META].timedOut, timedOut);
  }

  // 5. files/v1 metadata search & fetch past row 500, >10,000 cap, throw, timeout, while blocking file/content
  let filesMode: 'ok-501' | 'ok-capped' | 'throw' | 'slow' = 'ok-501';
  const observedPaths: string[] = [];
  const makeBgFileRow = (index: number, matchIndex: number): BackgroundDataRecord => ({
    id: `bg-file-${String(index + 1).padStart(5, '0')}`,
    module: FILES_PROTOCOL_URI,
    path: 'file',
    data: {
      name: index === matchIndex ? 'espresso-501.pdf' : `filler-doc-${index + 1}.pdf`,
      mediaType: 'application/pdf',
      description: index === matchIndex ? 'La Marzocco Linea Micra invoice' : `Generic ${index + 1}`,
    },
    dataCid: `cid-file-${index + 1}`,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  });
  const filesPaged = makePagedWorkspace(
    async (_account, op) => {
      if (op.operation === 'read-record' && op.module === FILES_PROTOCOL_URI) {
        observedPaths.push(op.path ?? '');
        return op.recordId === 'bg-file-00501' ? { record: makeBgFileRow(500, 500) } : {};
      }
      if (op.operation !== 'query') return { ready: true, modules: [TASKS_URI, FILES_PROTOCOL_URI] };
      if (op.module === TASKS_URI) {
        return {
          records: [
            {
              id: 'task-healthy-1',
              module: TASKS_URI,
              path: 'task',
              data: { title: 'Order espresso grinder burrs', state: 'todo' },
              dataCid: 'cid-t1',
              createdAt: '2026-12-20T00:00:00.000Z',
              updatedAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        };
      }
      if (op.module === FILES_PROTOCOL_URI) {
        observedPaths.push(op.path ?? '');
        assert.equal(op.path, 'file');
        if (filesMode === 'throw') throw new Error('simulated files DWN outage');
        if (filesMode === 'slow') {
          await new Promise(r => setTimeout(r, 400));
          return { records: [] };
        }
        const total = filesMode === 'ok-capped' ? 10_050 : 501;
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const end = Math.min(total, offset + (op.limit ?? 100));
        return {
          records: Array.from({ length: end - offset }, (_, k) => makeBgFileRow(offset + k, total - 1)),
          ...(end < total ? { cursor: { offset: end } } : {}),
        };
      }
      return { records: [] };
    },
    (_o, _a, _g, mod) => ({
      name: 'Files Client',
      read: mod === FILES_PROTOCOL_URI || mod === TASKS_URI,
      write: false,
      grantedScopes: ['memory:read', 'module:read'],
    }),
  );
  const { workspace } = filesPaged;
  try {
    const filesEntry = await mkApprovedEntry(
      grants,
      owner,
      'files-bg-client',
      [TASKS_URI, FILES_PROTOCOL_URI],
      ['memory:read', 'module:read'],
    );
    const runFilesSearch = (budgetMs?: number) =>
      makeCovMcp(filesEntry.entryId, workspace, new InMemoryMcpStore(), budgetMs).callTool('search', {
        query: 'espresso',
      }) as Promise<{ results: Array<{ id: string; title: string }> } & Record<symbol, SearchMeta>>;

    const res501 = await runFilesSearch();
    const fileHit = res501.results.find(r => r.title === 'espresso-501.pdf')!;
    assert.ok(fileHit && res501.results.some(r => r.title.includes('Order espresso grinder burrs')));
    assert.equal(res501[MCP_RESULT_META].coverage, 'complete');
    assert.equal(res501[MCP_RESULT_META].collectionsScanned, 2);

    const bgMcp = makeCovMcp(filesEntry.entryId, workspace);
    const fetchedFile = (await bgMcp.callTool('fetch', { id: fileHit.id })) as {
      title: string;
      text: string;
      metadata: { protocol: string; path: string };
    };
    assert.deepEqual(
      [fetchedFile.title, fetchedFile.metadata.protocol, fetchedFile.metadata.path],
      ['espresso-501.pdf', FILES_PROTOCOL_URI, 'file'],
    );
    assert.match(fetchedFile.text, /La Marzocco Linea Micra/);

    const craftedContentId = `rec:${encodeURIComponent(FILES_PROTOCOL_URI)}:${encodeURIComponent('file/content')}:bg-file-00501`;
    await assert.rejects(
      () => bgMcp.callTool('fetch', { id: craftedContentId }),
      (e: { status?: number }) => e.status === 404,
    );
    await assert.rejects(
      () => bgMcp.callTool('record_search', { protocol: FILES_PROTOCOL_URI, path: 'file/content' }),
      (e: { status?: number }) => e.status === 400,
    );
    assert.equal(observedPaths.includes('file/content'), false);

    for (const [mode, budget, expected] of [
      ['ok-capped', undefined, { collectionsPartial: 1, timedOut: false }],
      ['throw', undefined, { collectionsFailed: 1, timedOut: false }],
      ['slow', 80, { collectionsTimedOut: 1, timedOut: true }],
    ] as const) {
      filesMode = mode;
      const r = await runFilesSearch(budget);
      assert.ok(
        r.results.some(hit => hit.title.includes('Order espresso grinder burrs')),
        mode,
      );
      assert.equal(r[MCP_RESULT_META].coverage, 'partial', mode);
      for (const [k, v] of Object.entries(expected))
        assert.equal(r[MCP_RESULT_META][k as keyof SearchMeta], v, `${mode}.${k}`);
    }
  } finally {
    await filesPaged.close();
  }
});

test('MCP search reserves budget for lexical scans and sessions when embeddings are slow across >4 collections', async () => {
  const owner = 'did:dht:slow-embed-owner';
  const grants = new InMemoryConnectorRegistry();
  const fiveModules = [
    BILLS_URI,
    'https://enbox.id/modules/bookmarks/v1',
    'https://enbox.id/modules/contacts/v1',
    EVENTS_URI,
    TASKS_URI,
  ] as const;
  const recordByModule: Record<string, BackgroundDataRecord> = {
    [BILLS_URI]: {
      id: 'bill-1',
      module: BILLS_URI,
      path: 'bill',
      data: { title: 'Internet bill' },
      dataCid: 'cid-1',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    [fiveModules[1]]: {
      id: 'bm-1',
      module: fiveModules[1],
      path: 'bookmark',
      data: { title: 'Harbor map' },
      dataCid: 'cid-2',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    [fiveModules[2]]: {
      id: 'ct-1',
      module: fiveModules[2],
      path: 'contact',
      data: { fullName: 'Sam Rivera' },
      dataCid: 'cid-3',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    [EVENTS_URI]: {
      id: 'ev-1',
      module: EVENTS_URI,
      path: 'event',
      data: { title: 'Board meeting' },
      dataCid: 'cid-4',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    [TASKS_URI]: {
      id: 'task-lighthouse',
      module: TASKS_URI,
      path: 'task',
      data: { title: 'Lighthouse itinerary', state: 'todo' },
      dataCid: 'cid-5',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  };

  // Simulated 1.6s slow embedding provider matching the 4.5s shared MCP search deadline.
  const slowSemanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'qwen-embed-text',
      async embed(texts, opts) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 1_600);
          timer.unref?.();
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
        return texts.map(() => [0, 1]);
      },
    },
    minCosine: 0.5,
  });

  const paged = makePagedWorkspace(
    async (_account, op) => {
      if (op.operation !== 'query') return { ready: true, modules: [...fiveModules] };
      const row = op.module ? recordByModule[op.module] : undefined;
      return { records: row ? [row] : [] };
    },
    (_o, _a, _g, mod) => ({
      name: 'Slow Embed Client',
      read: (fiveModules as readonly string[]).includes(mod),
      write: false,
      grantedScopes: ['memory:read', 'module:read', 'session:read'],
    }),
    slowSemanticIndex,
  );

  try {
    const entry = await mkApprovedEntry(
      grants,
      owner,
      'slow-embed-client',
      [...fiveModules],
      ['memory:read', 'module:read', 'session:read'],
    );
    const store = new InMemoryMcpStore({
      memories: [mkMem('mem-unrelated', 'Prefers morning espresso.') as never],
    });
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      store,
      background: paged.workspace,
      semanticIndex: slowSemanticIndex,
      siteOrigin: 'https://briand.app',
    });

    const started = Date.now();
    const res = (await mcp.callTool('search', { query: 'Lighthouse' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<
      symbol,
      {
        coverage: string;
        timedOut: boolean;
        sessionCoverage?: string;
        collectionsAuthorized: number;
        collectionsScanned: number;
        collectionsTimedOut: number;
      }
    >;
    const elapsedMs = Date.now() - started;

    assert.equal(res[MCP_RESULT_META].collectionsAuthorized, 5);
    assert.equal(res[MCP_RESULT_META].collectionsScanned, 5);
    assert.equal(res[MCP_RESULT_META].collectionsTimedOut, 0);
    assert.equal(res[MCP_RESULT_META].sessionCoverage, 'complete');
    assert.equal(res[MCP_RESULT_META].timedOut, false);
    assert.equal(res[MCP_RESULT_META].coverage, 'complete');
    assert.ok(
      res.results.some(hit => hit.title === 'Lighthouse itinerary'),
      'Exact lexical match in 5th collection must survive slow embeddings',
    );
    assert.ok(elapsedMs < 3_500, `Expected search to finish well before 4.5s budget, took ${elapsedMs}ms`);
  } finally {
    await paged.close();
  }
});

test('MCP search skips embeddings when a slow collection read finishes past the semantic cutoff', async () => {
  const owner = 'did:dht:slow-read-owner';
  const grants = new InMemoryConnectorRegistry();
  let embedCalls = 0;
  const slowSemanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'qwen-embed-text',
      async embed(texts, opts) {
        embedCalls += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 1_600);
          timer.unref?.();
          opts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
        return texts.map(() => [0, 1]);
      },
    },
    minCosine: 0.5,
  });

  let delayedFirstQuery = false;
  const paged = makePagedWorkspace(
    async (_account, op) => {
      if (op.operation !== 'query') return { ready: true, modules: [TASKS_URI] };
      if (op.module !== TASKS_URI) return { records: [] };
      if (!delayedFirstQuery) {
        delayedFirstQuery = true;
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3_100);
          timer.unref?.();
        });
      }
      return {
        records: [
          {
            id: 'task-lighthouse',
            module: TASKS_URI,
            path: 'task',
            data: { title: 'Lighthouse itinerary', state: 'todo' },
            dataCid: 'cid-lighthouse',
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      };
    },
    (_o, _a, _g, mod) => ({
      name: 'Slow Read Client',
      read: mod === TASKS_URI,
      write: false,
      grantedScopes: ['memory:read', 'module:read', 'session:read'],
    }),
    slowSemanticIndex,
  );

  try {
    const entry = await mkApprovedEntry(
      grants,
      owner,
      'slow-read-client',
      [TASKS_URI],
      ['memory:read', 'module:read', 'session:read'],
    );
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry.entryId),
      store: new InMemoryMcpStore(),
      background: paged.workspace,
      semanticIndex: slowSemanticIndex,
      siteOrigin: 'https://briand.app',
    });

    const started = Date.now();
    const res = (await mcp.callTool('search', { query: 'Lighthouse' })) as {
      results: Array<{ id: string; title: string }>;
    } & Record<
      symbol,
      {
        coverage: string;
        timedOut: boolean;
        sessionCoverage?: string;
        collectionsAuthorized: number;
        collectionsScanned: number;
        collectionsTimedOut: number;
      }
    >;
    const elapsedMs = Date.now() - started;

    assert.equal(embedCalls, 0, 'No embedding call should start after the semantic deadline has passed');
    assert.equal(res[MCP_RESULT_META].collectionsAuthorized, 1);
    assert.equal(res[MCP_RESULT_META].collectionsScanned, 1);
    assert.equal(res[MCP_RESULT_META].collectionsTimedOut, 0);
    assert.equal(res[MCP_RESULT_META].sessionCoverage, 'complete');
    assert.equal(res[MCP_RESULT_META].timedOut, false);
    assert.equal(res[MCP_RESULT_META].coverage, 'complete');
    assert.ok(
      res.results.some(hit => hit.title === 'Lighthouse itinerary'),
      'Exact lexical match must survive when the collection read finishes between semantic and overall deadlines',
    );
    assert.ok(elapsedMs < 4_200, `Expected search to finish before 4.5s overall deadline, took ${elapsedMs}ms`);
  } finally {
    await paged.close();
  }
});
