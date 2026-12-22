import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { captureDescriptors } from '@briand/shared/module-directory';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { DwnPermissionGrant } from '@enbox/agent';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  listVisibleMcpTools,
  MCP_RESULT_META,
  MEMORY_MCP_TOOLS,
  MemoryMcpServer,
  SAVE_CARD_URI,
  createDefaultLocalConnectorEntry,
} from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { resultText } from './mcp/presentation.js';
import { extractSaveCardScript } from './mcp/save-card.js';
import { mountRemoteMcpAndOAuthRoutes } from './mcp/remote-mcp-routes.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { InferenceAuth } from './inference-auth.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

const STOCKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'stock-watchlists')!.definition.module;
const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;

const until = async (check: () => boolean, explain: () => string, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting: ${explain()}`);
};

test('MCP upfront context budget, scope/background tool filtering, and zero duplicate JSON in resultText', async () => {
  assert.equal(MEMORY_MCP_TOOLS.length, 15, 'advertises exactly the 15 consolidated canonical tools');
  const names: string[] = MEMORY_MCP_TOOLS.map(t => t.name);
  for (const retired of ['record_get', 'session_checkpoint', 'job_answer', 'job_cancel', 'app_suggest']) {
    assert.equal(names.includes(retired), false, `${retired} is hidden from tools/list`);
  }
  assert.equal(names.includes('job_respond'), true);

  for (const tool of MEMORY_MCP_TOOLS) {
    assert.ok(tool.title, `${tool.name} has top-level title`);
    assert.equal('title' in tool.annotations, false, `${tool.name} does not duplicate annotations.title`);
  }
  for (const cardTool of [
    'record_prepare',
    'module_install',
    'job_status',
    'job_respond',
    'app_build',
    'app_publish',
  ]) {
    const def = MEMORY_MCP_TOOLS.find(t => t.name === cardTool) as {
      _meta?: {
        ui?: { resourceUri?: string; visibility?: readonly string[] };
        'openai/outputTemplate'?: string;
        'openai/widgetAccessible'?: boolean;
        'openai/toolInvocation/invoking'?: string;
        'openai/toolInvocation/invoked'?: string;
      };
    };
    assert.equal(def?._meta?.ui?.resourceUri, SAVE_CARD_URI, `${cardTool} advertises MCP Apps v2 card`);
    assert.equal(def?._meta?.['openai/outputTemplate'], SAVE_CARD_URI, `${cardTool} sets OpenAI outputTemplate`);
    assert.ok(def?._meta?.['openai/toolInvocation/invoking'], `${cardTool} sets OpenAI invoking label`);
    assert.ok(def?._meta?.['openai/toolInvocation/invoked'], `${cardTool} sets OpenAI invoked label`);
    if (cardTool === 'job_status' || cardTool === 'job_respond') {
      assert.deepEqual(def?._meta?.ui?.visibility, ['model', 'app'], `${cardTool} allows widget tool calls`);
      assert.equal(def?._meta?.['openai/widgetAccessible'], true, `${cardTool} sets openai/widgetAccessible`);
    }
  }

  const modelVisibleBytes = Buffer.byteLength(
    JSON.stringify({
      instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
      tools: MEMORY_MCP_TOOLS.map(({ name, title, description, inputSchema }) => ({
        name,
        title,
        description,
        inputSchema,
      })),
    }),
  );
  assert.ok(modelVisibleBytes < 22_000, `model-visible schema bytes (${modelVisibleBytes}) must stay under 22 KB`);
  // Measure base wire bytes (without host-side outputSchema) separately from host-visible outputSchema bytes.
  const baseWireBytes = Buffer.byteLength(
    JSON.stringify({
      instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
      tools: MEMORY_MCP_TOOLS.map(tool => {
        const { outputSchema: _omit, ...rest } = tool as Record<string, unknown>;
        return rest;
      }),
    }),
  );
  assert.ok(baseWireBytes < 26_000, `base wire initialize + tools/list bytes (${baseWireBytes}) must stay under 26 KB`);
  const hostWireBytes = Buffer.byteLength(
    JSON.stringify({ instructions: ENBOX_MCP_SERVER_INSTRUCTIONS, tools: MEMORY_MCP_TOOLS }),
  );
  assert.ok(
    hostWireBytes < 30_000,
    `host-visible wire bytes with outputSchema (${hostWireBytes}) must stay under 30 KB`,
  );
  for (const schemaTool of [
    'record_prepare',
    'module_install',
    'job_status',
    'job_respond',
    'app_build',
    'app_publish',
  ]) {
    const def = MEMORY_MCP_TOOLS.find(t => t.name === schemaTool) as
      | { outputSchema?: Record<string, unknown> }
      | undefined;
    assert.ok(def?.outputSchema, `${schemaTool} advertises a compact outputSchema`);
  }
  const jobRespondDef = MEMORY_MCP_TOOLS.find(t => t.name === 'job_respond');
  assert.equal(
    jobRespondDef?.annotations?.destructiveHint,
    true,
    'job_respond marks destructiveHint because it can cancel',
  );

  // Permission discovery: tools/list advertises all canonical tools regardless of token scope,
  // with per-tool _meta.securitySchemes so clients can perform incremental authorization;
  // background-only tools remain hidden when background execution is unavailable.
  const memoryReadOnly = listVisibleMcpTools({ grantedScopes: ['memory:read'], background: true });
  assert.equal(
    memoryReadOnly.length,
    MEMORY_MCP_TOOLS.length,
    'all canonical tools remain discoverable under minimal memory:read token',
  );
  for (const tool of memoryReadOnly) {
    const schemes = (tool._meta as { securitySchemes?: Array<{ type: string; scopes: string[] }> } | undefined)
      ?.securitySchemes;
    assert.ok(
      Array.isArray(schemes) && schemes.length === 1 && schemes[0]!.type === 'oauth2',
      `${tool.name} advertises oauth2 securitySchemes`,
    );
  }
  const appPublishTool = memoryReadOnly.find(t => t.name === 'app_publish');
  assert.deepEqual(
    (appPublishTool?._meta as { securitySchemes?: Array<{ scopes: string[] }> })?.securitySchemes?.[0]?.scopes,
    ['apps:manage', 'apps:publish'],
  );
  for (const anyOfTool of ['protocol_list', 'job_status', 'job_respond', 'search', 'fetch']) {
    const found = memoryReadOnly.find(t => t.name === anyOfTool);
    assert.deepEqual(
      (found?._meta as { securitySchemes?: Array<{ scopes: string[] }> })?.securitySchemes?.[0]?.scopes,
      [],
      `${anyOfTool} uses empty scopes array for any-of requirement`,
    );
  }
  const noBackground = listVisibleMcpTools({ background: false }).map(t => t.name);
  assert.equal(noBackground.includes('app_build'), false);
  assert.equal(noBackground.includes('job_status'), false);
  assert.equal(noBackground.includes('job_respond'), false);
  assert.equal(noBackground.includes('memory_recall'), true);

  // resultText emits concise prose + URLs/IDs for UI/job tools without duplicating JSON
  const uiText = resultText(
    {
      status: 'waiting_permission',
      committed: false,
      jobId: 'job-abc',
      headline: 'Save a task to Tasks',
      items: [{ collection: 'Tasks', title: 'Buy milk', facts: ['To do'] }],
      message: 'Waiting for the user to let Briand use Tasks in their Enbox wallet.',
      approvalUrl: 'https://briand.example/?view=activity&job=job-abc',
    },
    { uiCard: true },
  );
  assert.match(uiText, /Save a task to Tasks: Buy milk, To do\./);
  assert.match(uiText, /approval|approve in Briand: https:\/\/briand\.example/);
  assert.doesNotMatch(uiText, /"approvalUrl"/);
  assert.doesNotMatch(uiText, /"committed"/);

  // Pure data tool resultText emits JSON once
  const dataText = resultText({ authority: 'data-only', memories: [{ id: 'm1', content: 'Likes tea' }] });
  assert.equal(JSON.parse(dataText).memories[0].content, 'Likes tea');
});

test('MCP hygiene: compact protocol_list, history query filtering, bounded session_search, pagination & batch memory_propose', async () => {
  const ownerDid = 'did:dht:hygiene-owner-1';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'hygiene-client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, TASKS_URI],
  });
  const longMessage = `Alpha context ${'x'.repeat(2000)} target needle zebra ${'y'.repeat(2000)}`;
  const store = new InMemoryMcpStore({
    memories: [
      {
        id: 'mem-1',
        content: 'User prefers dark mode in all editors',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
        slotKey: 'ui.theme',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'mem-2',
        content: 'User previously lived in Austin before moving',
        category: 'profile',
        kind: 'fact',
        status: 'superseded',
        originClass: 'user',
        slotKey: 'home.city',
        createdAt: '2025-01-01T00:00:00Z',
        updatedAt: '2025-06-01T00:00:00Z',
      },
      {
        id: 'mem-3',
        content: 'User owns a golden retriever named Maple',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
        createdAt: '2026-02-01T00:00:00Z',
        updatedAt: '2026-02-01T00:00:00Z',
      },
    ],
    sessions: [
      {
        id: 'conv-1',
        title: 'Big research thread',
        summary: 'S'.repeat(600),
        updatedAt: '2026-03-01T00:00:00Z',
        source: 'claude',
        messages: [{ role: 'user', content: longMessage }],
      },
    ],
    moduleRecords: Array.from({ length: 5 }, (_, idx) => ({
      id: `task-${idx + 1}`,
      protocol: TASKS_URI,
      path: 'task',
      data: { title: `Task ${idx + 1}`, state: 'todo' },
      updatedAt: `2026-03-0${idx + 1}T00:00:00Z`,
    })),
  });
  const mcp = new MemoryMcpServer({ ownerDid, connectorEntry: entry, store });

  // 1. protocol_list no-arg is category-grouped and compact (< 6 KB vs 12.7 KB)
  const browse = (await mcp.callTool('protocol_list', {})) as {
    categories: Record<string, Array<{ uri: string; label: string; description?: string }>>;
    allowedProtocols?: unknown;
  };
  assert.equal(browse.allowedProtocols, undefined);
  assert.ok(browse.categories.Money?.length);
  assert.ok(Buffer.byteLength(JSON.stringify(browse)) < 6_000, 'category-grouped protocol_list is under 6 KB');

  // 2. protocol_list query caps at 8 results
  const queried = (await mcp.callTool('protocol_list', { query: 'expenses bills money' })) as {
    directoryModules: Array<{ uri: string }>;
  };
  assert.ok(queried.directoryModules.length > 0 && queried.directoryModules.length <= 8);

  // 3. protocol_list detail supports optional path filtering & caps agentGuidance at 1000 chars
  const detailPath = (await mcp.callTool('protocol_list', { module: 'stock-watchlists', path: 'watchlist/stock' })) as {
    module: { agentGuidance?: string; paths: Array<{ path: string }> };
  };
  assert.deepEqual(
    detailPath.module.paths.map(p => p.path),
    ['watchlist/stock'],
  );
  assert.ok((detailPath.module.agentGuidance?.length ?? 0) <= 1_000);

  // Multi-path module (>3 paths) omits tail shapes unless path is specified
  const multiPathBundle = PROTOCOL_CATALOG.find(b => captureDescriptors(b).length > 3);
  if (multiPathBundle) {
    const multiDetail = (await mcp.callTool('protocol_list', { module: multiPathBundle.definition.module })) as {
      next?: string;
      module: { paths: Array<{ path: string; fieldsOmitted?: boolean }> };
    };
    assert.ok(multiDetail.next);
    assert.equal(multiDetail.module.paths[3].fieldsOmitted, true);
  }

  // 4. memory_recall mode:'history' filters by query & omits repeated saving prose
  const history = (await mcp.callTool('memory_recall', { query: 'Austin city', mode: 'history' })) as {
    memories: Array<{ id: string }>;
    moduleCapabilities?: { authorizedModules: string[]; saving?: string };
  };
  assert.deepEqual(
    history.memories.map(m => m.id),
    ['mem-2'],
  );
  assert.equal(history.moduleCapabilities?.saving, undefined);

  // 5. session_search returns bounded summary + centered matchSnippet, never raw messages[]
  const sessions = (await mcp.callTool('session_search', { query: 'needle zebra' })) as {
    sessions: Array<{ id: string; summary: string; matchSnippet?: string; messageCount: number; messages?: unknown }>;
  };
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].messages, undefined, 'never dumps raw messages[]');
  assert.equal(sessions.sessions[0].messageCount, 1);
  assert.ok(sessions.sessions[0].summary.length <= 300);
  assert.match(sessions.sessions[0].matchSnippet ?? '', /needle zebra/);
  assert.ok((sessions.sessions[0].matchSnippet?.length ?? 0) <= 300);

  // 6. record_search supports cursor pagination AND recordId (folding record_get)
  const page1 = (await mcp.callTool('record_search', { protocol: TASKS_URI, path: 'task', limit: 2 })) as {
    records: Array<{ id: string }>;
    matchedCount: number;
    hasMore: boolean;
    nextCursor?: string;
  };
  assert.deepEqual(
    page1.records.map(r => r.id),
    ['task-1', 'task-2'],
  );
  assert.equal(page1.matchedCount, 5);
  assert.equal(page1.hasMore, true);
  assert.ok(
    page1.nextCursor && page1.nextCursor.startsWith('rc_') && page1.nextCursor.length <= 64,
    'issues opaque cursor <= 64 chars',
  );

  const page2 = (await mcp.callTool('record_search', {
    protocol: TASKS_URI,
    path: 'task',
    limit: 2,
    cursor: page1.nextCursor,
  })) as {
    records: Array<{ id: string }>;
    hasMore: boolean;
    nextCursor?: string;
  };
  assert.deepEqual(
    page2.records.map(r => r.id),
    ['task-3', 'task-4'],
  );
  assert.equal(page2.hasMore, true);

  // Legacy numeric offset cursor remains accepted during migration
  const page2Legacy = (await mcp.callTool('record_search', {
    protocol: TASKS_URI,
    path: 'task',
    limit: 2,
    cursor: '2',
  })) as {
    records: Array<{ id: string }>;
  };
  assert.deepEqual(
    page2Legacy.records.map(r => r.id),
    ['task-3', 'task-4'],
  );

  const byId = (await mcp.callTool('record_search', { protocol: TASKS_URI, path: 'task', recordId: 'task-3' })) as {
    record: { id: string; data: { title: string } };
  };
  assert.equal(byId.record.id, 'task-3');
  assert.equal(byId.record.data.title, 'Task 3');

  // Backward-compat alias record_get still works silently
  const legacyGet = (await mcp.callTool('record_get', { protocol: TASKS_URI, path: 'task', recordId: 'task-4' })) as {
    record: { id: string };
  };
  assert.equal(legacyGet.record.id, 'task-4');

  // 7. memory_propose supports items[] batch + conversationExternalId
  const batch = (await mcp.callTool('memory_propose', {
    idempotencyKey: 'batch-1',
    conversationExternalId: 'ext-chat-42',
    items: [
      { content: 'Decided to ship PostgreSQL for analytics.', kind: 'decision' },
      { content: 'Always format dates as ISO-8601.', kind: 'constraint' },
    ],
  })) as {
    status: string;
    stagedCount: number;
    results: Array<{ memory: { evidence: Array<{ conversationId?: string }> } }>;
  };
  assert.equal(batch.status, 'batch-staged');
  assert.equal(batch.stagedCount, 2);
  assert.equal(batch.results[0].memory.evidence[0]?.conversationId, 'ext-chat-42');
});

test('MCP parity: record_prepare updates with removeFields, atomic parent creation, timeZone repair, and job_respond', async () => {
  const f = await createBackgroundDwnHarness({ canonicalStock: true });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'parity-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'parity-jobs.sqlite'),
    secret: 'test-mcp-parity-ledger-secret-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'test-mcp-parity-key-at-least-32-bytes-long' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'parity-client',
    displayName: 'Parity Client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
  });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.example',
  });

  try {
    workspace.start();
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);
    await f.approveModule(f.stockBundle);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'events')!);
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [TASKS_URI, STOCKS_URI, EVENTS_URI],
      'write',
    );

    // 1. Create a task, then update it via record_prepare(operation:'update', recordId, removeFields)
    const createJob = await mcp.callTool('record_prepare', {
      idempotencyKey: 'create-task-1',
      sourceText: 'Add a task to file taxes with notes about W-2 forms.',
      items: [
        { protocol: TASKS_URI, path: 'task', data: { title: 'File taxes', state: 'todo', notes: 'Gather W-2 forms' } },
      ],
    });
    await until(
      () => ledger.get(owner, String(createJob.jobId)).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, String(createJob.jobId))),
    );
    const createdStatus = (await mcp.callTool('job_status', { jobId: createJob.jobId })) as {
      saved: number;
      records: Array<{ recordId: string; status: string }>;
      job?: unknown;
    };
    assert.equal(createdStatus.job, undefined);
    assert.equal(createdStatus.saved, 1);
    const taskId = createdStatus.records[0].recordId;
    assert.ok(taskId);

    // Unguarded edit (without expectedVersion) must require owner review (Plan 15).
    const unguardedJob = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'update-task-unguarded',
      sourceText: 'Mark my File taxes task as done.',
      items: [{ protocol: TASKS_URI, path: 'task', recordId: taskId, data: { state: 'done' } }],
    })) as { jobId: string };
    await until(
      () => ledger.get(owner, String(unguardedJob.jobId)).status === 'waiting_review',
      () => JSON.stringify(ledger.get(owner, String(unguardedJob.jobId))),
    );
    await mcp.callTool('job_respond', { jobId: unguardedJob.jobId, action: 'cancel' });

    // Guarded edit using expectedVersion from record_search succeeds directly with removeFields.
    const fetchedTask = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: taskId })) as {
      record: { id: string; expectedVersion?: string; data: { title: string; state: string; notes?: string } };
    };
    assert.ok(fetchedTask.record.expectedVersion?.startsWith('rv1_'), 'record_search returns opaque expectedVersion');

    const updateJob = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'update-task-1',
      sourceText: 'Mark my File taxes task as done and clear the notes.',
      items: [
        {
          protocol: TASKS_URI,
          path: 'task',
          recordId: taskId, // operation omitted — must infer 'update' from recordId
          expectedVersion: fetchedTask.record.expectedVersion,
          data: { state: 'done' },
          removeFields: ['notes'],
        },
      ],
    })) as { jobId: string; headline?: string };
    assert.equal(updateJob.headline, 'Update a task in Tasks');
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'bad-create-with-record-id',
          sourceText: 'Mark task done.',
          items: [
            {
              protocol: TASKS_URI,
              path: 'task',
              operation: 'create',
              recordId: taskId,
              data: { title: 'x', state: 'done' },
            },
          ],
        }),
      /cannot combine operation "create" with recordId/,
    );
    await until(
      () => ledger.get(owner, String(updateJob.jobId)).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, String(updateJob.jobId))),
    );
    const updatedTask = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: taskId })) as {
      record: { id: string; data: { title: string; state: string; notes?: string } };
    };
    assert.equal(updatedTask.record.data.title, 'File taxes', 'untouched field preserved');
    assert.equal(updatedTask.record.data.state, 'done', 'updated field applied');
    assert.equal(updatedTask.record.data.notes, undefined, 'removeFields cleared notes');

    // 2. Atomic parent creation with deduplication across 2 children in one record_prepare batch
    const atomicJob = await mcp.callTool('record_prepare', {
      idempotencyKey: 'atomic-watchlist-1',
      sourceText: 'Create an Energy watchlist and add XOM and CVX to it.',
      items: [
        {
          protocol: STOCKS_URI,
          path: 'watchlist/stock',
          parent: { path: 'watchlist', data: { name: 'Energy' } },
          data: { symbol: 'XOM', state: 'watching' },
        },
        {
          protocol: STOCKS_URI,
          path: 'watchlist/stock',
          parent: { path: 'watchlist', data: { name: 'Energy' } },
          data: { symbol: 'CVX', state: 'watching' },
        },
      ],
    });
    await until(
      () => ledger.get(owner, String(atomicJob.jobId)).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, String(atomicJob.jobId))),
    );
    const watchlists = (await mcp.callTool('record_search', { protocol: STOCKS_URI, path: 'watchlist' })) as {
      records: Array<{ contextId: string; data: { name: string } }>;
    };
    assert.equal(watchlists.records.length, 1, 'identical parent specs deduplicated into 1 watchlist');
    assert.equal(watchlists.records[0].data.name, 'Energy');
    const stocks = (await mcp.callTool('record_search', {
      protocol: STOCKS_URI,
      path: 'watchlist/stock',
      parentContextId: watchlists.records[0].contextId,
    })) as {
      records: Array<{ data: { symbol: string } }>;
    };
    assert.deepEqual(stocks.records.map(r => r.data.symbol).sort(), ['CVX', 'XOM']);

    // 3. timeZone completion turns wall-clock date-times into valid RFC 3339 offsets
    const eventJob = await mcp.callTool('record_prepare', {
      idempotencyKey: 'tz-event-1',
      timeZone: 'America/Los_Angeles',
      sourceText: 'Save dentist appointment on 2026-12-10 at 9am Pacific.',
      items: [
        {
          protocol: EVENTS_URI,
          path: 'event',
          data: { title: 'Dentist appointment', startsAt: '2026-12-10T09:00', endsAt: '2026-12-10T10:00' },
        },
      ],
    });
    assert.match(String(eventJob.jobId), /^job-/);
    const queuedInput = ledger.input(owner, String(eventJob.jobId)) as {
      timeZone?: string;
      candidates: Array<{ data: { startsAt: string; endsAt: string; timeZone?: string } }>;
    };
    assert.equal(queuedInput.timeZone, 'America/Los_Angeles');
    assert.equal(queuedInput.candidates[0].data.startsAt, '2026-12-10T09:00:00-08:00');
    assert.equal(queuedInput.candidates[0].data.endsAt, '2026-12-10T10:00:00-08:00');
    assert.equal(queuedInput.candidates[0].data.timeZone, 'America/Los_Angeles');

    // 4. job_respond supports cancel and enforces apps:manage on action:'answer'
    const cancelled = await mcp.callTool('job_respond', { jobId: eventJob.jobId, action: 'cancel' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.job, undefined);

    await assert.rejects(
      mcp.callTool(
        'job_respond',
        { jobId: eventJob.jobId, action: 'answer', answer: 'Use a calendar view' },
        { grantedScopes: ['module:prepare'] },
      ),
      /scope/i,
    );
  } finally {
    runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('OAuth & connector security: pre-signed auth code scope intersection, management auth on mutations, and single-module revoke', async () => {
  const f = await createBackgroundDwnHarness();
  const origin = 'http://127.0.0.1:5173';
  const auth = new InferenceAuth({ audience: origin, managementVerifier: async () => true });
  const oauthIssuer = new OAuthIssuer({
    masterKey: 'test-oauth-security-master-key-at-least-32-bytes',
  });
  const app = express();
  app.use((req, _res, next) => {
    if (req.path.startsWith('/api/')) return express.json()(req, _res, next);
    next();
  });
  app.post('/api/auth/challenge', (req, res) => res.json(auth.challenge(req, res)));
  app.post('/api/auth/session', async (req, res, next) => {
    try {
      res.json(await auth.establish(req, res, req.body));
    } catch (err) {
      next(err);
    }
  });
  const registry = mountRemoteMcpAndOAuthRoutes(app, { auth, oauthIssuer });
  app.use(
    (
      err: { status?: number; message?: string; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'error', code: err.code });
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const owner = f.owner.did.uri;
    const entry = await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'scope-test-client',
      displayName: 'Scope Test Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI, TASKS_URI, STOCKS_URI],
      allowedMemoryScopes: ['*'],
    });
    oauthIssuer.connectController.approveConnectorModules(
      owner,
      entry.spiffeId,
      entry.grantGeneration,
      [TASKS_URI, STOCKS_URI],
      'write',
    );

    // 1. Pre-signed connector auth code intersects requestedScopes against connector token scopes
    const restrictedToken = await oauthIssuer.mintConnectorAccessToken({
      entry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read module:read',
    });
    const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const narrowedCode = await oauthIssuer.issuePreSignedConnectorAuthCode({
      connectorToken: restrictedToken.accessToken,
      expectedBaseResource: `${baseUrl}/mcp`,
      resource: `${baseUrl}/mcp`,
      clientId: 'oauth-client-1',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      requestedScopes: ['memory:read', 'apps:manage'],
    });
    const exchanged = await oauthIssuer.exchangeAuthorizationCode({
      code: narrowedCode.code,
      clientId: 'oauth-client-1',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeVerifier,
      resource: `${baseUrl}/mcp`,
    });
    assert.equal(exchanged.scope, 'memory:read', 'requested apps:manage dropped by intersection');

    await assert.rejects(
      oauthIssuer.issuePreSignedConnectorAuthCode({
        connectorToken: restrictedToken.accessToken,
        expectedBaseResource: `${baseUrl}/mcp`,
        resource: `${baseUrl}/mcp`,
        clientId: 'oauth-client-1',
        redirectUri: 'https://claude.ai/api/mcp/auth_callback',
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        requestedScopes: ['apps:manage'],
      }),
      /scope/i,
      'disjoint requestedScopes rejected',
    );

    // 2. /api/connectors mutation routes enforce requireManagement (reject read-only browser tokens)
    const { enbox } = await f.acquire();
    const delegateDid = enbox.delegateDid!;
    const signer = await (await enbox.agent.did.get({ didUri: delegateDid }))!.getSigner();
    const chooseGrant = (moduleUri: string, method: string) =>
      f.sessionPayload.delegateGrants.find(message => {
        const g = DwnPermissionGrant.parse(message);
        return (
          g.scope.interface === 'Records' &&
          'module' in g.scope &&
          g.scope.module === moduleUri &&
          g.scope.method === method
        );
      })!;
    const readGrant = chooseGrant(ASSISTANT_PROTOCOL_URI, 'Read');
    const mgmtGrant = chooseGrant(WORKSPACE_PROTOCOL_URI, 'Write');

    const issueBrowserToken = async (grant: unknown) => {
      const challenge = await (
        await fetch(`${baseUrl}/api/auth/challenge`, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).json();
      const proof = await syntheticAccountProof(challenge, delegateDid, { ownerDid: owner, grant }, data =>
        signer.sign({ data }),
      );
      const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(proof),
      });
      assert.equal(sessionRes.status, 200);
      const verified = (await sessionRes.json()) as { token: string };
      return verified.token;
    };

    const readOnlyToken = await issueBrowserToken(readGrant);
    const mgmtToken = await issueBrowserToken(mgmtGrant);

    for (const [path, body] of [
      ['/api/connectors/enroll', { clientId: 'x' }],
      [`/api/connectors/${entry.entryId}/token`, {}],
      [`/api/connectors/${entry.entryId}/modules/revoke`, { module: TASKS_URI }],
      [`/api/connectors/${entry.entryId}/revoke`, {}],
    ] as const) {
      const denied = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Origin: origin, Authorization: `Bearer ${readOnlyToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(denied.status, 403, `${path} must reject read-only session with 403`);
    }

    // 3. Single-module revoke removes only TASKS_URI while keeping connector and STOCKS_URI active
    const revokeModRes = await fetch(`${baseUrl}/api/connectors/${entry.entryId}/modules/revoke`, {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ module: TASKS_URI }),
    });
    assert.equal(revokeModRes.status, 200);
    const revokeModJson = (await revokeModRes.json()) as {
      connector: { revokedAt?: string; moduleAccess?: Record<string, string>; allowedProtocols: string[] };
    };
    assert.equal(revokeModJson.connector.revokedAt, undefined, 'connector remains active');
    assert.equal(
      revokeModJson.connector.moduleAccess?.[TASKS_URI],
      undefined,
      'revoked module removed from moduleAccess',
    );
    assert.equal(
      revokeModJson.connector.allowedProtocols.includes(TASKS_URI),
      false,
      'revoked module removed from allowedProtocols',
    );
    assert.equal(revokeModJson.connector.moduleAccess?.[STOCKS_URI], 'write', 'sibling module grant preserved');

    // 4. Platform optimizations: OAuth offline_access accepted without advertising, serverInfo icons, MCP Prompts, read-only Resources, and save-card-v2
    const asMeta = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      scopes_supported?: string[];
    };
    assert.equal(
      asMeta.scopes_supported?.includes('offline_access'),
      false,
      'OAuth discovery omits offline_access from scopes_supported',
    );
    const offlineCode = await oauthIssuer.issuePreSignedConnectorAuthCode({
      connectorToken: restrictedToken.accessToken,
      expectedBaseResource: `${baseUrl}/mcp`,
      clientId: 'oauth-client-1',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      resource: `${baseUrl}/mcp`,
      requestedScopes: ['memory:read', 'offline_access'],
    });
    assert.ok(offlineCode.code, 'pre-signed OAuth accepts offline_access alongside granted data scopes');

    const fullToken = await oauthIssuer.mintConnectorAccessToken({ entry, resource: `${baseUrl}/mcp` });
    const mcpPost = async (method: string, params: Record<string, unknown> = {}, bearer = fullToken.accessToken) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    const init = await mcpPost('initialize', { protocolVersion: '2025-11-25' });
    const serverInfo = init.result?.serverInfo as { icons?: Array<{ src: string; mimeType: string }> };
    assert.equal(serverInfo?.icons?.[0]?.mimeType, 'image/svg+xml');
    assert.ok(serverInfo?.icons?.[0]?.src.endsWith('/favicon.svg'));
    assert.ok((init.result?.capabilities as Record<string, unknown>)?.prompts, 'advertises prompts capability');

    const promptsList = await mcpPost('prompts/list', {}, restrictedToken.accessToken);
    const limitedPromptNames = ((promptsList.result?.prompts as Array<{ name: string }>) ?? []).map(p => p.name);
    assert.deepEqual(limitedPromptNames, ['recall-context'], 'prompts/list filters by grantedScopes');
    const promptGet = await mcpPost(
      'prompts/get',
      { name: 'recall-context', arguments: { topic: 'travel' } },
      restrictedToken.accessToken,
    );
    assert.match(
      (promptGet.result?.messages as Array<{ content: { text: string } }>)?.[0]?.content?.text ?? '',
      /memory_recall.*travel/,
    );
    const forbiddenPromptRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restrictedToken.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'build-app' } }),
    });
    assert.equal(forbiddenPromptRes.status, 403, 'prompts/get outside grantedScopes returns HTTP 403');
    assert.match(
      forbiddenPromptRes.headers.get('www-authenticate') ?? '',
      /Bearer error="insufficient_scope", scope="apps:manage"/,
    );

    const resList = await mcpPost('resources/list', {}, restrictedToken.accessToken);
    const resUris = ((resList.result?.resources as Array<{ uri: string }>) ?? []).map(r => r.uri);
    assert.ok(resUris.includes(SAVE_CARD_URI), 'includes MCP Apps v2 card resource');
    assert.ok(resUris.includes('briand://memories/profile'), 'includes memory profile resource');
    assert.ok(resUris.includes('briand://collections'), 'includes collections resource');
    assert.equal(resUris.includes('briand://apps'), false, 'hides apps resource without apps:manage scope');

    const cardRead = await mcpPost('resources/read', { uri: SAVE_CARD_URI });
    const cardContent = (
      cardRead.result?.contents as Array<{ text: string; _meta?: { ui?: { csp?: { connectDomains: string[] } } } }>
    )?.[0];
    assert.ok(cardContent?.text.includes('answer-form'), 'save-card-v2 renders inline builder question form');
    assert.ok(cardContent?.text.includes('window.openai'), 'save-card-v2 includes ChatGPT window.openai bridge');
    assert.deepEqual(cardContent?._meta?.ui?.csp?.connectDomains, [], 'declares empty CSP connectDomains');
    assert.doesNotThrow(
      () => new Function(extractSaveCardScript(cardContent!.text)),
      'save-card-v2 emitted script compiles cleanly',
    );

    const legacyCardRead = await mcpPost('resources/read', { uri: 'ui://briand/save-card-v1.html' });
    const legacyCardHtml = (legacyCardRead.result?.contents as Array<{ text: string }>)?.[0]?.text ?? '';
    assert.ok(legacyCardHtml.includes('answer-form'), 'v1 URI remains a transparent alias');
    assert.doesNotThrow(
      () => new Function(extractSaveCardScript(legacyCardHtml)),
      'save-card-v1 emitted script compiles cleanly',
    );

    const collectionsRead = await mcpPost(
      'resources/read',
      { uri: 'briand://collections' },
      restrictedToken.accessToken,
    );
    const collectionsJson = JSON.parse(
      (collectionsRead.result?.contents as Array<{ text: string }>)?.[0]?.text ?? '{}',
    );
    assert.equal(collectionsJson.authority, 'data-only');
    assert.ok(collectionsJson.categories && Object.keys(collectionsJson.categories).length > 0);
  } finally {
    await registry.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});

test('MCP self-review bug fixes: record_search(recordId) without path, inferred update, atomic batch memory_propose & rate limit', async () => {
  const ownerDid = 'did:dht:bugfix-owner-1';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'bugfix-client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, TASKS_URI],
  });
  const store = new InMemoryMcpStore({
    moduleRecords: [
      {
        id: 'task-42',
        protocol: TASKS_URI,
        path: 'task',
        data: { title: 'Ship v2', state: 'todo' },
        updatedAt: '2026-03-01T00:00:00Z',
      },
    ],
  });
  const mcp = new MemoryMcpServer({ ownerDid, connectorEntry: entry, store, maxWritesPerMinute: 3 });

  // 1. record_search with recordId and omitted path succeeds
  const single = (await mcp.callTool('record_search', { protocol: TASKS_URI, recordId: 'task-42' })) as {
    record: { id: string; data: { title: string } };
  };
  assert.equal(single.record.id, 'task-42');
  assert.equal(single.record.data.title, 'Ship v2');

  // 2. Atomic batch memory_propose: mid-batch failure commits ZERO items
  await assert.rejects(
    () =>
      mcp.callTool('memory_propose', {
        idempotencyKey: 'atomic-batch',
        items: [
          { content: 'Valid first memory item for atomic test', kind: 'fact' },
          { content: 'no', kind: 'fact' }, // invalid (< 5 chars)
        ],
      }),
    /5-1500/,
  );
  assert.equal((await store.listMemories()).length, 0, 'mid-batch error leaves zero partial writes');

  // 3. Batch memory_propose charges per-item write rate limit and returns concise resultText
  const batchRes = await mcp.callTool('memory_propose', {
    idempotencyKey: 'rate-batch-1',
    items: [
      { content: 'User prefers dark themes across IDEs', kind: 'preference' },
      { content: 'User works in Pacific time zone', kind: 'fact' },
    ],
  });
  const batchText = resultText(batchRes);
  assert.match(batchText, /Staged 2 memories for review in Briand\./);
  assert.doesNotMatch(batchText, /"results"/, 'batch resultText stays compact');

  await assert.rejects(
    () =>
      mcp.callTool('memory_propose', {
        idempotencyKey: 'rate-batch-2',
        items: [
          { content: 'Third item exceeds 3/min quota with fourth', kind: 'fact' },
          { content: 'Fourth item exceeds 3/min quota', kind: 'fact' },
        ],
      }),
    /rate limit/i,
  );
});

test('protocol_list and search clarify unauthorized collections vs empty wallet, and POST /api/connectors/:entryId/modules/grant enforces scope + wallet checks', async () => {
  const ownerDid = 'did:dht:empty-collections-owner';
  const entryRead = {
    ...(await createDefaultLocalConnectorEntry({
      ownerDid,
      clientId: 'read-only-no-collections',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    })),
    grantedScopes: ['memory:read', 'module:read'],
  };
  const entryMemOnly = {
    ...(await createDefaultLocalConnectorEntry({
      ownerDid,
      clientId: 'mem-only-no-collections',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    })),
    grantedScopes: ['memory:read'],
  };
  const store = new InMemoryMcpStore();
  const mcpRead = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entryRead,
    store,
    siteOrigin: 'https://briand.example',
  });
  const mcpMemOnly = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entryMemOnly,
    store,
    siteOrigin: 'https://briand.example',
  });

  // 1. protocol_list({ includeDirectory: false }) explains empty authorized list != empty wallet
  const authOnlyRead = (await mcpRead.callTool('protocol_list', { includeDirectory: false })) as {
    next?: string;
    directoryModules: unknown[];
  };
  assert.deepEqual(authOnlyRead.directoryModules, []);
  assert.match(authOnlyRead.next ?? '', /not mean the owner’s wallet is empty/i);
  assert.match(authOnlyRead.next ?? '', /briand\.example\/\?view=connections/);

  const authOnlyMem = (await mcpMemOnly.callTool('protocol_list', { includeDirectory: false })) as {
    next?: string;
    directoryModules: unknown[];
  };
  assert.deepEqual(authOnlyMem.directoryModules, []);
  assert.match(authOnlyMem.next ?? '', /lacks the module:read scope/i);
  assert.match(authOnlyMem.next ?? '', /Do not tell the user their wallet lacks a collection/i);

  // 2. protocol_list query & module views explain access: "none" means unauthorized for this connection
  const queryRes = (await mcpRead.callTool('protocol_list', { query: 'events' })) as { next?: string };
  assert.match(queryRes.next ?? '', /access "none" means unauthorized for this connection/i);

  const queryMemRes = (await mcpMemOnly.callTool('protocol_list', { query: 'events' })) as { next?: string };
  assert.match(queryMemRes.next ?? '', /lacks module:read/i);

  const detailRead = (await mcpRead.callTool('protocol_list', { module: EVENTS_URI })) as {
    module: { access: string; accessNote?: string };
  };
  assert.equal(detailRead.module.access, 'none');
  assert.match(detailRead.module.accessNote ?? '', /wallet may still contain records/i);

  const detailMem = (await mcpMemOnly.callTool('protocol_list', { module: EVENTS_URI })) as {
    module: { access: string; accessNote?: string };
  };
  assert.equal(detailMem.module.access, 'none');
  assert.match(detailMem.module.accessNote ?? '', /lacks the module:read scope/i);

  // 3. search sets _meta.moduleScopeGranted while keeping top-level body strictly { results }
  const searchRead = (await mcpRead.callTool('search', { query: 'calendar' })) as Record<string, unknown> &
    Record<symbol, { moduleScopeGranted?: boolean }>;
  assert.deepEqual(Object.keys(searchRead), ['results']);
  assert.equal(searchRead[MCP_RESULT_META].moduleScopeGranted, true);

  const searchMem = (await mcpMemOnly.callTool('search', { query: 'calendar' })) as Record<string, unknown> &
    Record<symbol, { moduleScopeGranted?: boolean }>;
  assert.deepEqual(Object.keys(searchMem), ['results']);
  assert.equal(searchMem[MCP_RESULT_META].moduleScopeGranted, false);

  // 4. POST /api/connectors/:entryId/modules/grant enforces scopes, reserved check, and wallet access
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const eventsBundle = PROTOCOL_CATALOG.find(b => b.id === 'events')!;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'grant-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'grant-jobs.sqlite'),
    secret: 'test-grant-ledger-secret-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const origin = 'http://127.0.0.1:5173';
  const auth = new InferenceAuth({ audience: origin, managementVerifier: async () => true });
  const oauthIssuer = new OAuthIssuer({ masterKey: 'test-grant-oauth-master-key-at-least-32-bytes' });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: oauthIssuer.connectController });
  workspace.start();

  const app = express();
  app.use((req, _res, next) => {
    if (req.path.startsWith('/api/')) return express.json()(req, _res, next);
    next();
  });
  app.post('/api/auth/challenge', (req, res) => res.json(auth.challenge(req, res)));
  app.post('/api/auth/session', async (req, res, next) => {
    try {
      res.json(await auth.establish(req, res, req.body));
    } catch (err) {
      next(err);
    }
  });
  const registry = mountRemoteMcpAndOAuthRoutes(app, { auth, oauthIssuer, background: workspace });
  app.use(
    (
      err: { status?: number; message?: string; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'error', code: err.code });
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const { enbox } = await f.acquire();
    const delegateDid = enbox.delegateDid!;
    const signer = await (await enbox.agent.did.get({ didUri: delegateDid }))!.getSigner();
    const mgmtGrant = f.sessionPayload.delegateGrants.find(message => {
      const g = DwnPermissionGrant.parse(message);
      return (
        g.scope.interface === 'Records' &&
        'module' in g.scope &&
        g.scope.module === WORKSPACE_PROTOCOL_URI &&
        g.scope.method === 'Write'
      );
    })!;
    const challenge = await (
      await fetch(`${baseUrl}/api/auth/challenge`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    const proof = await syntheticAccountProof(challenge, delegateDid, { ownerDid: owner, grant: mgmtGrant }, data =>
      signer.sign({ data }),
    );
    const sessionRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(proof),
    });
    assert.equal(sessionRes.status, 200);
    const mgmtToken = ((await sessionRes.json()) as { token: string }).token;

    const memEntry = await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'grant-mem-only',
      displayName: 'Mem Only',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read'],
    });
    const readEntry = await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'grant-read-only',
      displayName: 'Read Only',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read', 'module:read'],
    });

    const postGrant = (entryId: string, body: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/connectors/${entryId}/modules/grant`, {
        method: 'POST',
        headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Reserved module rejected
    assert.equal((await postGrant(readEntry.entryId, { module: WORKSPACE_PROTOCOL_URI, access: 'read' })).status, 400);
    // Scope ceilings enforced
    assert.equal((await postGrant(memEntry.entryId, { module: EVENTS_URI, access: 'read' })).status, 400);
    assert.equal((await postGrant(readEntry.entryId, { module: EVENTS_URI, access: 'write' })).status, 400);
    // Wallet access not yet granted -> 403
    assert.equal((await postGrant(readEntry.entryId, { module: EVENTS_URI, access: 'read' })).status, 403);

    // Approve Events in wallet and seed one event record
    await f.approveModule(eventsBundle);
    await dwn.execute({
      operation: 'commit',
      module: EVENTS_URI,
      path: 'event',
      operationId: 'seed-event-1',
      data: { title: 'Team Sync', startsAt: '2026-12-20T15:00:00Z' },
    });

    // Grant Events read succeeds without bumping grantGeneration
    const okRes = await postGrant(readEntry.entryId, { module: EVENTS_URI, access: 'read' });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      connector: { grantGeneration: number; moduleAccess?: Record<string, string> };
    };
    assert.equal(okJson.connector.grantGeneration, readEntry.grantGeneration);
    assert.equal(okJson.connector.moduleAccess?.[EVENTS_URI], 'read');

    // Subsequent record_search returns the seeded event without access_needed
    const readMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => oauthIssuer.connectController.getConnectorById(readEntry.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });
    const found = (await readMcp.callTool('record_search', { protocol: EVENTS_URI, path: 'event' })) as {
      records: Array<{ data: { title: string } }>;
    };
    assert.equal(found.records.length, 1);
    assert.equal(found.records[0].data.title, 'Team Sync');
  } finally {
    await registry.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    runner.close();
    ledger.close();
    dwn.close();
    oauthIssuer.close();
    await f.close();
  }
});
