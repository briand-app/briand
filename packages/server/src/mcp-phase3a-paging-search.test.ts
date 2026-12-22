import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { Enbox } from '@enbox/api';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { SESSION_PROTOCOL_URI, SessionProtocol } from '@briand/shared/session-protocol';
import { SessionDocument, projectSessionMessages } from '@briand/shared/session-crdt';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import {
  DelegatedConnectorMcpStore,
  queryModuleRecordByIdFromEnbox,
  queryModuleRecordsPageFromEnbox,
  querySessionsPageFromEnbox,
} from './mcp/delegated-dwn-store.js';
import { MemoryMcpServer, type McpModuleRecordPageState } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { sessionConversationKey } from './mcp/session-reader.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const STOCKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'stock-watchlists')!.definition.module;
const OWNER_DID = 'did:jwk:owner-phase3a';

function makeEntry(overrides: Partial<import('@briand/shared/capability-contract').ConnectorRegistrationEntry> = {}) {
  return {
    entryId: 'conn-3a',
    ownerDid: OWNER_DID,
    parentSpiffeId: 'spiffe://enbox.id/owner/a/coordinator/cloud',
    spiffeId: 'spiffe://enbox.id/owner/a/connector/client-3a',
    clientId: 'client-3a',
    displayName: 'Phase 3a Tool',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, TASKS_URI, STOCKS_URI, NOTEBOOK_PROTOCOL_URI],
    moduleAccess: { [TASKS_URI]: 'read' as const, [STOCKS_URI]: 'read' as const },
    allowedMemoryScopes: ['fact', 'preference', 'decision', 'constraint', 'session'] as const,
    allowedCapabilities: ['inference'] as const,
    fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] as const },
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  } as import('@briand/shared/capability-contract').ConnectorRegistrationEntry;
}

/** Synthetic paged Enbox mock with configurable records, conversations, messages, and CRDT deltas. */
function createSyntheticEnbox(fixture: {
  moduleRecords?: Array<{
    id: string;
    module: string;
    path: string;
    data: Record<string, unknown>;
    contextId?: string;
    parentId?: string;
    timestamp?: string;
  }>;
  conversations?: Array<{ id: string; title: string; summary?: string; updatedAt?: string }>;
  messages?: Array<{
    id: string;
    logicalId?: string;
    conversationId: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt: string;
    replyTo?: string;
  }>;
  sessionAnchors?: Array<{ id: string; contextId: string; conversationId: string; conversationKey: string }>;
  sessionDeltas?: Array<{ id: string; parentId: string; contextId: string; bytes: Uint8Array; timestamp?: string }>;
  messageQueryStatus?: number;
  stallCursor?: boolean;
}) {
  const wrapJsonRec = (item: {
    id: string;
    module: string;
    path: string;
    data: unknown;
    contextId?: string;
    parentId?: string;
    timestamp?: string;
    tags?: Record<string, string>;
  }) => ({
    id: item.id,
    module: item.module,
    modulePath: item.path,
    contextId: item.contextId ?? item.id,
    parentId: item.parentId,
    dataFormat: 'application/json',
    timestamp: item.timestamp ?? '2026-12-18T00:00:00.000Z',
    dateCreated: item.timestamp ?? '2026-12-18T00:00:00.000Z',
    tags: item.tags,
    rawMessage: { descriptor: { method: 'Write' } },
    data: {
      json: async () => item.data,
      text: async () => JSON.stringify(item.data),
    },
    value: async () => item.data,
  });

  const makeAsyncPage = <T>(items: T[]) => ({
    [Symbol.asyncIterator]: async function* () {
      for (const item of items) yield item;
    },
  });

  const enbox = {
    connectedDid: OWNER_DID,
    delegateDid: undefined,
    dwn: {
      records: {
        query: async (params: {
          filter: Record<string, unknown>;
          pagination?: { limit?: number; cursor?: { offset?: number } };
        }) => {
          const mod = String(params.filter.module ?? '');
          const modPath = String(params.filter.modulePath ?? '');
          const limit = params.pagination?.limit ?? 100;
          const offset = Number(params.pagination?.cursor?.offset ?? 0);

          if (mod === ASSISTANT_PROTOCOL_URI && modPath === 'conversation') {
            const list = (fixture.conversations ?? []).map(c =>
              wrapJsonRec({
                id: c.id,
                module: ASSISTANT_PROTOCOL_URI,
                path: 'conversation',
                data: {
                  title: c.title,
                  summary: c.summary ?? '',
                  updatedAt: c.updatedAt ?? '2026-12-18T00:00:00.000Z',
                },
                timestamp: c.updatedAt,
              }),
            );
            const slice = list.slice(offset, offset + limit);
            const hasMore = offset + slice.length < list.length;
            return {
              status: { code: 200, detail: 'OK' },
              records: slice,
              cursor: hasMore ? { offset: fixture.stallCursor ? offset : offset + slice.length } : undefined,
            };
          }

          if (mod === ASSISTANT_PROTOCOL_URI && modPath === 'message') {
            if (fixture.messageQueryStatus && fixture.messageQueryStatus >= 300) {
              return { status: { code: fixture.messageQueryStatus, detail: 'Simulated status' }, records: [] };
            }
            const list = (fixture.messages ?? []).map(m =>
              wrapJsonRec({
                id: m.id,
                module: ASSISTANT_PROTOCOL_URI,
                path: 'message',
                data: m,
                timestamp: m.createdAt,
              }),
            );
            const slice = list.slice(offset, offset + limit);
            const hasMore = offset + slice.length < list.length;
            return {
              status: { code: 200, detail: 'OK' },
              records: slice,
              cursor: hasMore ? { offset: offset + slice.length } : undefined,
            };
          }

          const rows = (fixture.moduleRecords ?? []).filter(
            r =>
              r.module === mod &&
              (!modPath || r.path === modPath) &&
              (!params.filter.contextId || r.contextId?.startsWith(`${String(params.filter.contextId)}/`)),
          );
          const slice = rows.slice(offset, offset + limit).map(r => wrapJsonRec(r));
          const hasMore = offset + slice.length < rows.length;
          return {
            status: { code: 200, detail: 'OK' },
            records: slice,
            cursor: hasMore ? { offset: fixture.stallCursor ? offset : offset + slice.length } : undefined,
          };
        },
        read: async (params: { filter: { recordId: string; module: string; modulePath?: string } }) => {
          const { recordId, module: mod, modulePath } = params.filter;
          if (mod === ASSISTANT_PROTOCOL_URI && modulePath === 'conversation') {
            const conv = (fixture.conversations ?? []).find(c => c.id === recordId);
            if (!conv) return { status: { code: 404, detail: 'Not Found' } };
            return {
              status: { code: 200, detail: 'OK' },
              record: wrapJsonRec({
                id: conv.id,
                module: ASSISTANT_PROTOCOL_URI,
                path: 'conversation',
                data: {
                  title: conv.title,
                  summary: conv.summary ?? '',
                  updatedAt: conv.updatedAt ?? '2026-12-18T00:00:00.000Z',
                },
                timestamp: conv.updatedAt,
              }),
            };
          }
          const found = (fixture.moduleRecords ?? []).find(
            r => r.id === recordId && r.module === mod && (!modulePath || r.path === modulePath),
          );
          if (!found) return { status: { code: 404, detail: 'Not Found' } };
          return { status: { code: 200, detail: 'OK' }, record: wrapJsonRec(found) };
        },
      },
    },
    using: (proto: unknown) => ({
      records: {
        query: async (path: string, opts?: { filter?: { tags?: { conversationKey?: string } }; within?: string }) => {
          if (proto === SessionProtocol && path === 'session') {
            const key = opts?.filter?.tags?.conversationKey;
            const anchors = (fixture.sessionAnchors ?? []).filter(a => !key || a.conversationKey === key);
            return makeAsyncPage(
              anchors.map(a => ({
                id: a.id,
                module: SESSION_PROTOCOL_URI,
                modulePath: 'session',
                contextId: a.contextId,
                tags: { conversationKey: a.conversationKey },
                value: async () => ({
                  schemaVersion: 1,
                  conversationId: a.conversationId,
                  createdAt: '2026-12-18T00:00:00.000Z',
                }),
              })),
            );
          }
          if (proto === SessionProtocol && path === 'session/delta') {
            const deltas = (fixture.sessionDeltas ?? []).filter(d => !opts?.within || d.contextId === opts.within);
            return makeAsyncPage(
              deltas.map(d => ({
                id: d.id,
                module: SESSION_PROTOCOL_URI,
                modulePath: 'session/delta',
                parentId: d.parentId,
                contextId: d.contextId,
                timestamp: d.timestamp ?? '2026-12-18T00:00:00.000Z',
                squash: false,
                value: async () => d.bytes,
              })),
            );
          }
          return makeAsyncPage([]);
        },
      },
    }),
  };
  return enbox as unknown as Enbox;
}

test('Plan 10: delegated source paging traverses 60 matches (25/25/10 & 50/10), reaches row 501, direct exact lookup, cursor binding/expiry, and rejects CRDT deltas', async () => {
  // 520 delegated task records; match "alpha" appears on 60 records, and "needle-501" appears ONLY at index 500 (row 501) and index 514 (row 515)
  const records = Array.from({ length: 520 }, (_, i) => ({
    id: `task-${String(i + 1).padStart(4, '0')}`,
    module: TASKS_URI,
    path: 'task',
    data: {
      title:
        i < 60
          ? `Alpha task ${i + 1}`
          : i === 500
            ? 'Special needle-501 milestone'
            : i === 514
              ? 'Direct lookup target 515'
              : `Filler task ${i + 1}`,
      state: 'todo',
    },
    timestamp: `2026-12-18T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
  }));
  const enbox = createSyntheticEnbox({ moduleRecords: records });

  // 1. 60 matches traverse cleanly as 25 / 25 / 10 with unique IDs
  const seen25 = new Set<string>();
  let state25: McpModuleRecordPageState | undefined;
  const counts25: number[] = [];
  for (let i = 0; i < 10; i++) {
    const page = await queryModuleRecordsPageFromEnbox(enbox, {
      protocol: TASKS_URI,
      path: 'task',
      allowDataCatalog: false,
      query: 'alpha',
      limit: 25,
      state: state25,
    });
    if (page.records.length) counts25.push(page.records.length);
    for (const r of page.records) {
      assert.equal(seen25.has(r.id), false, `duplicate id ${r.id}`);
      seen25.add(r.id);
    }
    if (!page.hasMore) break;
    state25 = page.nextState;
  }
  assert.deepEqual(counts25, [25, 25, 10]);
  assert.equal(seen25.size, 60);

  // 2. 60 matches traverse cleanly as 50 / 10 with unique IDs
  const seen50 = new Set<string>();
  let state50: McpModuleRecordPageState | undefined;
  const counts50: number[] = [];
  for (let i = 0; i < 10; i++) {
    const page = await queryModuleRecordsPageFromEnbox(enbox, {
      protocol: TASKS_URI,
      path: 'task',
      allowDataCatalog: false,
      query: 'alpha',
      limit: 50,
      state: state50,
    });
    if (page.records.length) counts50.push(page.records.length);
    for (const r of page.records) seen50.add(r.id);
    if (!page.hasMore) break;
    state50 = page.nextState;
  }
  assert.deepEqual(counts50, [50, 10]);
  assert.equal(seen50.size, 60);

  // 3. Delegated reader reaches row 501 across scan slices (first slice yields 0 matches + partial coverage + continuation)
  const slice1 = await queryModuleRecordsPageFromEnbox(enbox, {
    protocol: TASKS_URI,
    path: 'task',
    allowDataCatalog: false,
    query: 'needle-501',
    limit: 25,
    maxScanRows: 500,
  });
  assert.equal(slice1.records.length, 0);
  assert.equal(slice1.hasMore, true);
  assert.equal(slice1.coverage, 'partial');
  assert.ok(slice1.nextState);

  const slice2 = await queryModuleRecordsPageFromEnbox(enbox, {
    protocol: TASKS_URI,
    path: 'task',
    allowDataCatalog: false,
    query: 'needle-501',
    limit: 25,
    state: slice1.nextState,
    maxScanRows: 500,
  });
  assert.equal(slice2.records.length, 1);
  assert.equal(slice2.records[0].id, 'task-0501');

  // 4. Exact lookup outside first 500 delegated rows succeeds directly via records.read
  const direct = await queryModuleRecordByIdFromEnbox(enbox, TASKS_URI, 'task', 'task-0515', false);
  assert.equal(direct?.id, 'task-0515');
  assert.equal(direct?.data.title, 'Direct lookup target 515');

  // 5. Non-advancing provider cursor rejected instead of looping
  const stalledEnbox = createSyntheticEnbox({ moduleRecords: records, stallCursor: true });
  await assert.rejects(
    () =>
      queryModuleRecordsPageFromEnbox(stalledEnbox, {
        protocol: TASKS_URI,
        path: 'task',
        allowDataCatalog: false,
        query: 'nonexistent',
        limit: 25,
        maxScanRows: 300,
      }),
    (err: { code?: string }) => err.code === 'INVALID_CURSOR',
  );

  // 6. Cursor binding, expiry, registration change, and CRDT delta exclusion on MemoryMcpServer
  let clockMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  let activeEntry = makeEntry();
  const memStore = new InMemoryMcpStore({
    moduleRecords: [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `t-${i + 1}`,
        protocol: TASKS_URI,
        path: 'task',
        data: { title: `Work item ${i + 1}`, state: 'todo' },
        updatedAt: '2026-12-18T00:00:00.000Z',
      })),
      {
        id: 'delta-1',
        protocol: NOTEBOOK_PROTOCOL_URI,
        path: 'notebook/page/delta',
        data: { raw: 'should-never-appear' },
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ],
  });
  const mcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: () => activeEntry,
    store: memStore,
    now: () => clockMs,
  });

  // CRDT delta path is rejected
  await assert.rejects(
    () => mcp.callTool('record_search', { protocol: NOTEBOOK_PROTOCOL_URI, path: 'notebook/page/delta' }),
    (err: { status?: number }) => err.status === 400,
  );

  const p1 = (await mcp.callTool('record_search', { protocol: TASKS_URI, path: 'task', limit: 2, query: 'work' })) as {
    nextCursor: string;
  };
  assert.ok(p1.nextCursor.startsWith('rc_') && p1.nextCursor.length <= 64);

  // Changed query cannot reuse cursor
  await assert.rejects(
    () =>
      mcp.callTool('record_search', {
        protocol: TASKS_URI,
        path: 'task',
        limit: 2,
        query: 'different',
        cursor: p1.nextCursor,
      }),
    (err: { code?: string }) => err.code === 'INVALID_CURSOR',
  );
  // Changed parent cannot reuse cursor
  await assert.rejects(
    () =>
      mcp.callTool('record_search', {
        protocol: TASKS_URI,
        path: 'task',
        limit: 2,
        query: 'work',
        parentContextId: 'ctx-parent',
        cursor: p1.nextCursor,
      }),
    (err: { code?: string }) => err.code === 'INVALID_CURSOR',
  );
  // Changed registration / generation cannot reuse cursor
  activeEntry = makeEntry({ grantGeneration: 2 });
  await assert.rejects(
    () =>
      mcp.callTool('record_search', {
        protocol: TASKS_URI,
        path: 'task',
        limit: 2,
        query: 'work',
        cursor: p1.nextCursor,
      }),
    (err: { code?: string }) => err.code === 'INVALID_CURSOR',
  );
  // Restored generation + expired TTL cannot reuse cursor
  activeEntry = makeEntry({ grantGeneration: 1 });
  clockMs += 20 * 60_000;
  await assert.rejects(
    () =>
      mcp.callTool('record_search', {
        protocol: TASKS_URI,
        path: 'task',
        limit: 2,
        query: 'work',
        cursor: p1.nextCursor,
      }),
    (err: { code?: string }) => err.code === 'INVALID_CURSOR',
  );
});

test('Plan 10: background collection exceeding 10,000 rows pages past scan budget, exact ID lookup succeeds, and capture write refuses partial read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-p3a-10k-'));
  const ledger = new BackgroundJobLedger({
    path: join(dir, 'jobs.sqlite'),
    secret: 'p3a-10k-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 50 });
  const TOTAL = 10_250;
  const makeRow = (index: number): BackgroundDataRecord => ({
    id: `bg-task-${String(index + 1).padStart(5, '0')}`,
    module: TASKS_URI,
    path: 'task',
    data: {
      title: index === 10_150 ? 'Deep needle at 10151' : `Background item ${index + 1}`,
      state: 'todo',
    },
    dataCid: `cid-${index + 1}`,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  });

  let clockMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    executeBackgroundData: async (_account: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
      if (op.operation === 'read-record') {
        const match = /^bg-task-(\d+)$/.exec(op.recordId);
        const idx = match ? Number(match[1]) - 1 : -1;
        return idx >= 0 && idx < TOTAL ? { record: makeRow(idx) } : {};
      }
      if (op.operation === 'query') {
        if (op.module !== TASKS_URI) return { records: [] };
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const limit = op.limit ?? 100;
        const end = Math.min(TOTAL, offset + limit);
        const records: BackgroundDataRecord[] = [];
        for (let i = offset; i < end; i++) records.push(makeRow(i));
        return { records, ...(end < TOTAL ? { cursor: { offset: end } } : {}) };
      }
      return { ready: true, modules: [TASKS_URI] };
    },
  } as unknown as CloudCoordinator;

  const workspace = new BackgroundWorkspace(coordinator, {
    now: () => clockMs,
    connectorAccess: {
      connectorModuleAccess: () => ({
        name: 'Phase 3a Tool',
        read: true,
        write: true,
        grantedScopes: ['module:read', 'module:prepare'],
      }),
      approveConnectorModules: () => undefined,
    },
  });

  try {
    const origin = {
      channel: 'mcp' as const,
      actorId: 'spiffe://enbox.id/owner/a/connector/client-3a',
      grantGeneration: 1,
    };

    // 1. First bounded scan slice returns partial coverage + opaque cursor (and omits unproven totalRecordsAtPath)
    const first = (await workspace.readConnectorRecords(
      OWNER_DID,
      origin,
      { module: TASKS_URI, path: 'task', query: 'Deep needle at 10151', limit: 25 },
      undefined,
      { maxScanRows: 1_000 },
    )) as { coverage: string; records: Array<{ id: string }>; nextCursor?: string };
    assert.equal(first.coverage, 'partial');
    assert.equal(first.records.length, 0);
    assert.equal('totalRecordsAtPath' in first, false, 'partial read must not report unproven totals');
    assert.ok(first.nextCursor && first.nextCursor.startsWith('rc_') && first.nextCursor.length <= 64);

    // 2. Continue advancing past row 10,000 until row 10,151 is found
    let cursor: string | undefined = first.nextCursor;
    let foundId: string | undefined;
    for (let step = 0; step < 15 && cursor; step++) {
      const next = (await workspace.readConnectorRecords(
        OWNER_DID,
        origin,
        { module: TASKS_URI, path: 'task', query: 'Deep needle at 10151', limit: 25, cursor },
        undefined,
        { maxScanRows: 1_000 },
      )) as { records: Array<{ id: string }>; nextCursor?: string };
      if (next.records.length) {
        foundId = next.records[0].id;
        break;
      }
      cursor = next.nextCursor;
    }
    assert.equal(foundId, 'bg-task-10151', 'background reader advances past 10,000 rows to locate deep match');

    // 3. Direct exact lookup at row 10,200 succeeds in 1 authoritative read
    const exact = (await workspace.readConnectorRecords(OWNER_DID, origin, {
      module: TASKS_URI,
      path: 'task',
      recordId: 'bg-task-10200',
    })) as { record?: { id: string } };
    assert.equal(exact.record?.id, 'bg-task-10200');

    // 4. Capture write path STILL refuses incomplete reads (>10,000 rows) with INCOMPLETE_DWN_QUERY
    await assert.rejects(
      () => workspace.capture.records(OWNER_DID, TASKS_URI, 'task'),
      (err: { code?: string }) => err.code === 'INCOMPLETE_DWN_QUERY',
    );
  } finally {
    await runner.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Plan 09: delegated & background session_search find markers after char 600, in msg 13, and past conv 200; enforces metadata-only, CRDT parity, tombstones, foreign refs & pure reads', async () => {
  const longMessage = `${'lorem ipsum '.repeat(60)}MARKER_AFTER_600 trailing detail.`;
  assert.ok(longMessage.indexOf('MARKER_AFTER_600') > 600);

  // Build 205 conversations; conv-001 has 15 messages (marker in msg 13 + marker after char 600 + secret leak + deleted msg + foreign ref); conv-205 has marker past 200.
  const conversations = Array.from({ length: 205 }, (_, i) => ({
    id: `conv-${String(i + 1).padStart(3, '0')}`,
    title: i === 204 ? 'Deep Conversation 205' : `Thread ${i + 1}`,
    summary: i === 1 ? 'Header summary about quarterly roadmap' : '',
    updatedAt: `2026-12-18T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
  }));

  const nativeMessages: Array<{
    id: string;
    logicalId?: string;
    conversationId: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt: string;
  }> = [];
  for (let m = 1; m <= 15; m++) {
    nativeMessages.push({
      id: `c1-msg-${String(m).padStart(2, '0')}`,
      logicalId: `c1-msg-${String(m).padStart(2, '0')}`,
      conversationId: 'conv-001',
      role: m % 2 === 1 ? 'user' : 'assistant',
      content:
        m === 2
          ? longMessage
          : m === 13
            ? 'This is message 13 containing MARKER_MSG_13 for testing.'
            : m === 14
              ? 'Leaked key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef should never appear.'
              : m === 15
                ? 'TOMBSTONED_MESSAGE_SECRET should stay hidden.'
                : `Ordinary message ${m} in conv-001.`,
      createdAt: '2026-12-18T01:00:00.000Z', // Deliberately equal timestamp to verify deterministic CRDT ordering!
    });
  }
  // Foreign message in conv-002 that a crafted CRDT reference tries to import into conv-001
  nativeMessages.push({
    id: 'foreign-msg-99',
    logicalId: 'foreign-msg-99',
    conversationId: 'conv-002',
    role: 'user',
    content: 'FOREIGN_CONV2_SECRET must never leak into conv-001.',
    createdAt: '2026-12-18T01:00:00.000Z',
  });
  // Message in conversation 205 (beyond old 200 cap)
  nativeMessages.push({
    id: 'c205-msg-01',
    logicalId: 'c205-msg-01',
    conversationId: 'conv-205',
    role: 'user',
    content: 'Found deep beyond 200: MARKER_CONV_205.',
    createdAt: '2026-12-18T02:00:00.000Z',
  });

  // Build real SessionDocument CRDT frame for conv-001:
  // - Renames title to "CRDT Renamed Thread"
  // - Tombstones c1-msg-15
  // - Injects a foreign reference to foreign-msg-99 (must be rejected by projectSessionMessages!)
  // - Links c1-msg-03 after c1-msg-01 (causal order despite equal timestamps)
  const crdtDoc = new SessionDocument('conv-001');
  crdtDoc.seedLegacy(
    { id: 'conv-001', title: 'Thread 1' },
    nativeMessages.filter(m => m.conversationId === 'conv-001'),
  );
  crdtDoc.rename('CRDT Renamed Thread');
  crdtDoc.removeMessage('c1-msg-15');
  crdtDoc.upsertMessage({
    logicalId: 'foreign-msg-99',
    recordId: 'foreign-msg-99',
    role: 'user',
    createdAt: '2026-12-18T01:00:00.000Z',
  });
  const crdtFrame = crdtDoc.exportFrame();
  const browserExpected = projectSessionMessages(crdtDoc.snapshot(), nativeMessages);
  assert.equal(
    browserExpected.some(m => m.id === 'c1-msg-15'),
    false,
    'browser projection omits tombstoned message',
  );
  assert.equal(
    browserExpected.some(m => m.id === 'foreign-msg-99'),
    false,
    'browser projection omits foreign message',
  );

  const conv1Key = sessionConversationKey(OWNER_DID, 'conv-001');
  const enbox = createSyntheticEnbox({
    conversations,
    messages: nativeMessages,
    sessionAnchors: [{ id: 'anchor-1', contextId: 'anchor-1', conversationId: 'conv-001', conversationKey: conv1Key }],
    sessionDeltas: [{ id: 'delta-1', parentId: 'anchor-1', contextId: 'anchor-1', bytes: crdtFrame }],
  });

  // 1. Delegated Enbox reader: CRDT parity, markers after 600 & in msg 13 & past conv 200
  const page1 = await querySessionsPageFromEnbox(enbox, { maxConversations: 100 });
  const conv1 = page1.sessions.find(s => s.id === 'conv-001')!;
  assert.equal(conv1.title, 'CRDT Renamed Thread', 'CRDT rename applied');
  assert.deepEqual(
    conv1.messages?.map(m => m.id),
    browserExpected.map(m => m.id),
    'MCP reader and browser agree identically on CRDT order, tombstones, and foreign ref rejection',
  );

  // Wrap delegated reader in MemoryMcpServer to test session_search end-to-end
  const delegatedStore = {
    listMemories: async () => [],
    createMemory: async () => {
      throw new Error('pure read must not write');
    },
    listPurgedDigests: async () => new Set<string>(),
    querySessionsPage: (input?: Parameters<typeof querySessionsPageFromEnbox>[1]) =>
      querySessionsPageFromEnbox(enbox, input),
  };
  const mcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: makeEntry(),
    store: delegatedStore,
    siteOrigin: 'https://briand.app',
  });

  // Marker after char 600
  const hit600 = (await mcp.callTool('session_search', { query: 'MARKER_AFTER_600' })) as {
    sessions: Array<{
      id: string;
      matchSnippet?: string;
      matchedMessageId?: string;
      citationUrl?: string;
      messageCount?: number;
    }>;
  };
  assert.equal(hit600.sessions.length, 1);
  assert.equal(hit600.sessions[0].id, 'conv-001');
  assert.equal(hit600.sessions[0].matchedMessageId, 'c1-msg-02');
  assert.match(hit600.sessions[0].matchSnippet ?? '', /MARKER_AFTER_600/);
  assert.equal(hit600.sessions[0].citationUrl, 'https://briand.app/?conversation=conv-001&message=c1-msg-02');
  // Credential-bearing message c1-msg-14 AND tombstoned c1-msg-15 excluded from messageCount (15 - 2 = 13)
  assert.equal(hit600.sessions[0].messageCount, 13);

  // Marker in message 13 (beyond old 12-message buffer!)
  const hit13 = (await mcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as {
    sessions: Array<{ id: string; matchedMessageId?: string; citationUrl?: string }>;
  };
  assert.equal(hit13.sessions.length, 1);
  assert.equal(hit13.sessions[0].matchedMessageId, 'c1-msg-13');
  assert.equal(hit13.sessions[0].citationUrl, 'https://briand.app/?conversation=conv-001&message=c1-msg-13');

  // Tombstoned & credential-leaked messages never match
  const hitTombstone = (await mcp.callTool('session_search', { query: 'TOMBSTONED_MESSAGE_SECRET' })) as {
    sessions: unknown[];
  };
  assert.equal(hitTombstone.sessions.length, 0);
  const hitForeign = (await mcp.callTool('session_search', {
    conversationId: 'conv-001',
    messageId: 'foreign-msg-99',
  })) as { sessions: unknown[] };
  assert.equal(hitForeign.sessions.length, 0);

  // Marker beyond conversation 200 (found across source pages!)
  const hit205 = (await mcp.callTool('session_search', { query: 'MARKER_CONV_205' })) as {
    sessions: Array<{ id: string; matchedMessageId?: string; citationUrl?: string }>;
  };
  assert.equal(hit205.sessions.length, 1);
  assert.equal(hit205.sessions[0].id, 'conv-205');
  assert.equal(hit205.sessions[0].matchedMessageId, 'c205-msg-01');
  assert.equal(hit205.sessions[0].citationUrl, 'https://briand.app/?conversation=conv-205&message=c205-msg-01');

  // Header-only match receives conversation locator WITHOUT &message=
  const headerHit = (await mcp.callTool('session_search', { query: 'quarterly roadmap' })) as {
    sessions: Array<{ id: string; matchedMessageId?: string; citationUrl?: string }>;
  };
  assert.equal(headerHit.sessions.length, 1);
  assert.equal(headerHit.sessions[0].id, 'conv-002');
  assert.equal(headerHit.sessions[0].matchedMessageId, undefined);
  assert.equal(headerHit.sessions[0].citationUrl, 'https://briand.app/?conversation=conv-002');

  // Exact conversation + message selection returns bounded context window
  const exactCtx = (await mcp.callTool('session_search', { conversationId: 'conv-001', messageId: 'c1-msg-13' })) as {
    sessions: Array<{ id: string; contextMessages?: Array<{ id?: string; isMatch?: boolean }> }>;
  };
  assert.equal(exactCtx.sessions.length, 1);
  assert.ok(exactCtx.sessions[0].contextMessages?.some(m => m.id === 'c1-msg-13' && m.isMatch === true));
  assert.ok((exactCtx.sessions[0].contextMessages?.length ?? 0) <= 5);

  // 2. Metadata-only reader (403 on message query) sees ZERO message-derived excerpts; 503 throws DWN_UNAVAILABLE
  const metaEnbox = createSyntheticEnbox({ conversations, messages: nativeMessages, messageQueryStatus: 403 });
  const metaMcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: makeEntry(),
    store: {
      listMemories: async () => [],
      createMemory: async () => {
        throw new Error('pure read');
      },
      querySessionsPage: input => querySessionsPageFromEnbox(metaEnbox, input),
    },
    siteOrigin: 'https://briand.app',
  });
  const metaHeader = (await metaMcp.callTool('session_search', { query: 'quarterly roadmap' })) as {
    coverage: string;
    sessions: Array<{ id: string; matchSnippet?: string; messageCount?: number; citationUrl?: string }>;
  };
  assert.equal(metaHeader.coverage, 'metadata_only');
  assert.equal(metaHeader.sessions.length, 1);
  assert.equal(metaHeader.sessions[0].matchSnippet, undefined);
  assert.equal(metaHeader.sessions[0].messageCount, undefined);
  assert.equal(metaHeader.sessions[0].citationUrl, 'https://briand.app/?conversation=conv-002');
  const metaBody = (await metaMcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as { sessions: unknown[] };
  assert.equal(metaBody.sessions.length, 0, 'metadata-only reader cannot match message bodies');

  const failingEnbox = createSyntheticEnbox({ conversations, messages: nativeMessages, messageQueryStatus: 503 });
  await assert.rejects(
    () => querySessionsPageFromEnbox(failingEnbox, { maxConversations: 5 }),
    (err: { code?: string }) => err.code === 'DWN_UNAVAILABLE',
  );

  // 3. Background reader parity (via DelegatedConnectorMcpStore.querySessionsPage using executeOwnerData)
  const bgStore = new DelegatedConnectorMcpStore({
    ownerDid: OWNER_DID,
    getConnectorEntry: () => makeEntry(),
    sealer: { unsealDelegate: async () => undefined } as never,
    staging: { listProposalsForOwner: () => [] } as never,
    sessionPool: {} as never,
    executeOwnerData: async (op: BackgroundDataOperation): Promise<BackgroundDataResult> => {
      if (op.operation === 'session-snapshots') {
        return { sessionSnapshots: { 'conv-001': crdtDoc.snapshot() } };
      }
      if (op.operation === 'read-record' && op.path === 'conversation') {
        const c = conversations.find(item => item.id === op.recordId);
        return c
          ? {
              record: {
                id: c.id,
                module: ASSISTANT_PROTOCOL_URI,
                path: 'conversation',
                data: c as unknown as Record<string, unknown>,
                dataCid: 'cid',
                createdAt: c.updatedAt,
                updatedAt: c.updatedAt,
              },
            }
          : {};
      }
      if (op.operation === 'query' && op.path === 'conversation') {
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const limit = op.limit ?? 50;
        const slice = conversations.slice(offset, offset + limit).map(c => ({
          id: c.id,
          module: ASSISTANT_PROTOCOL_URI,
          path: 'conversation',
          data: c as unknown as Record<string, unknown>,
          dataCid: 'cid',
          createdAt: c.updatedAt,
          updatedAt: c.updatedAt,
        }));
        return {
          records: slice,
          ...(offset + slice.length < conversations.length ? { cursor: { offset: offset + slice.length } } : {}),
        };
      }
      if (op.operation === 'query' && op.path === 'message') {
        const offset = Number((op.cursor as { offset?: number } | undefined)?.offset ?? 0);
        const limit = op.limit ?? 100;
        const slice = nativeMessages.slice(offset, offset + limit).map(m => ({
          id: m.id,
          module: ASSISTANT_PROTOCOL_URI,
          path: 'message',
          data: m as unknown as Record<string, unknown>,
          dataCid: 'cid',
          createdAt: m.createdAt,
          updatedAt: m.createdAt,
        }));
        return {
          records: slice,
          ...(offset + slice.length < nativeMessages.length ? { cursor: { offset: offset + slice.length } } : {}),
        };
      }
      return { records: [] };
    },
  });
  const bgMcp = new MemoryMcpServer({
    ownerDid: OWNER_DID,
    connectorEntry: makeEntry(),
    store: bgStore,
    siteOrigin: 'https://briand.app',
  });
  const bgHit600 = (await bgMcp.callTool('session_search', { query: 'MARKER_AFTER_600' })) as {
    sessions: Array<{ matchedMessageId?: string }>;
  };
  assert.equal(bgHit600.sessions[0]?.matchedMessageId, 'c1-msg-02');
  const bgHit13 = (await bgMcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as {
    sessions: Array<{ matchedMessageId?: string }>;
  };
  assert.equal(bgHit13.sessions[0]?.matchedMessageId, 'c1-msg-13');
  const bgHit205 = (await bgMcp.callTool('session_search', { query: 'MARKER_CONV_205' })) as {
    sessions: Array<{ id: string }>;
  };
  assert.equal(bgHit205.sessions[0]?.id, 'conv-205');

  // Verify purged message is filtered before counting
  const digestMsg13 = await purgeTargetDigest('message', 'c1-msg-13');
  const purgedStore = new InMemoryMcpStore({
    purgedDigests: [digestMsg13],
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
  const purgedMcp = new MemoryMcpServer({ ownerDid: OWNER_DID, connectorEntry: makeEntry(), store: purgedStore });
  const purgedSearch = (await purgedMcp.callTool('session_search', { query: 'MARKER_MSG_13' })) as {
    sessions: unknown[];
  };
  assert.equal(purgedSearch.sessions.length, 0);
  const visibleSearch = (await purgedMcp.callTool('session_search', { query: 'Visible message' })) as {
    sessions: Array<{ messageCount: number }>;
  };
  assert.equal(visibleSearch.sessions[0].messageCount, 1, 'purged message excluded from messageCount');
});
