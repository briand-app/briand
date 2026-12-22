import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import {
  fuseRecallRankings,
  isTemporallyActive,
  recallMemoriesDetailed,
  selectCoreMemories,
  type MemoryRecord,
} from '@briand/shared/memory';
import { parseTemporalBound } from '@briand/shared/record-temporal';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { MemorySemanticIndex, OpenRouterEmbeddingProvider, type MemoryEmbeddingProvider } from './memory-embeddings.js';
import { MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { BRIAND_SKILL_URI, MCP_SKILLS_EXTENSION } from './mcp/mcp-skills.js';
import {
  buildElicitationInputRequests,
  MCP_TASKS_EXTENSION,
  signMrtrRequestState,
  verifyMrtrRequestState,
} from './mcp/mcp-tasks.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';

const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const MASTER_KEY = 'mcp-next-gen-test-master-key-32-bytes!!';

test('Item 1: temporal validity, stemming/concept clusters, coreContext brief, and RRF conflict preservation', async () => {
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

  // Offline concept clustering connects "weekend dinner plans" -> "Vegetarian, lives in Wynwood"
  const recalled = recallMemoriesDetailed('weekend dinner plans', memories, 6, { nowIso });
  assert.ok(
    recalled.memories.some(m => m.id === 'm-diet'),
    'concept cluster matches dining/location query',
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
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, EVENTS_URI, TASKS_URI],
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

  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store,
    semanticIndex,
    now: () => Date.parse('2026-12-21T16:00:00Z'),
  });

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
});

test('Item 2: SEP-2640 skills, SEP-2663 tasks, MRTR requestState + form elicitation, and SessionStart coreContext fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-nextgen-ext-'));
  const issuer = new OAuthIssuer({ dbPath: join(dir, 'oauth.sqlite'), masterKey: MASTER_KEY });
  const owner = 'did:dht:tasks-owner';
  const dbPath = join(dir, 'jobs.sqlite');
  const jobs = new BackgroundJobLedger({ path: dbPath, secret: MASTER_KEY });
  const runner = new BackgroundJobRunner(jobs);
  runner.register('apps.build', async () => ({
    result: { ok: true },
  }));
  runner.register('capture.records', async () => ({
    result: { ok: true },
  }));
  const jobRunner = {
    register: (
      kind: Parameters<BackgroundJobRunner['register']>[0],
      handler: Parameters<BackgroundJobRunner['register']>[1],
    ) => runner.register(kind, handler),
    start: () => {},
    tick: () => {},
    cancel: (ownerDid: string, jobId: string) => runner.cancel(ownerDid, jobId),
    close: () => runner.close(),
  };
  const fakeCoordinator = { jobs, jobRunner, close: () => {} } as unknown as CloudCoordinator;
  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    oauthIssuer: issuer,
    coordinator: fakeCoordinator,
    inference: {
      model: 'fixture',
      generate: async () => ({
        content: '{}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
      run: async () => {
        throw new Error('unused');
      },
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Mint two connectors: one full-scope, one read-only (no apps:manage)
    const connA = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'ext-client-a',
      displayName: 'Ext Client A',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI, EVENTS_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'module:read', 'module:prepare', 'apps:manage'],
    });
    const connB = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'ext-client-b',
      displayName: 'Ext Client B',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const mintToken = async (entry: typeof connA, scope: string) => {
      const minted = await issuer.mintConnectorAccessToken({ entry, resource: `${baseUrl}/mcp`, scope });
      return minted.accessToken;
    };
    const tokA = await mintToken(connA, 'memory:read module:read module:prepare apps:manage');
    const tokB = await mintToken(connB, 'memory:read module:read');

    const statelessPost = async (
      token: string,
      method: string,
      params: Record<string, unknown>,
      caps: Record<string, unknown> = {},
      mcpName?: string,
    ) => {
      const r = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': method,
          ...(mcpName ? { 'Mcp-Name': mcpName } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': caps,
            },
          },
        }),
      });
      return r.json() as Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }>;
    };

    // 1. Capabilities advertise SEP-2640 skills and SEP-2663 tasks
    const discover = await statelessPost(tokA, 'server/discover', {});
    const exts = (discover.result?.capabilities as { extensions?: Record<string, unknown> })?.extensions ?? {};
    assert.ok(MCP_SKILLS_EXTENSION in exts, 'advertises io.modelcontextprotocol/skills');
    assert.ok(MCP_TASKS_EXTENSION in exts, 'advertises io.modelcontextprotocol/tasks');

    // 2. skills/list, skills/get, unknown skill -32602, and skill:// resource read with matching SHA-256
    const skillsList = await statelessPost(tokA, 'skills/list', {});
    assert.equal(skillsList.result?.cacheScope, 'public');
    const skillEntry = ((skillsList.result?.skills as Array<{
      uri: string;
      frontmatter: { name: string };
      resources: Array<{ uri: string; digest: string; size: number }>;
    }>) ?? [])[0]!;
    assert.equal(skillEntry.uri, BRIAND_SKILL_URI);
    assert.equal(skillEntry.frontmatter.name, 'briand');
    const skillGet = await statelessPost(tokA, 'skills/get', { uri: BRIAND_SKILL_URI }, {}, BRIAND_SKILL_URI);
    assert.deepEqual(skillGet.result?.skill, skillEntry);
    const badSkill = await statelessPost(
      tokA,
      'skills/get',
      { uri: 'skill://briand/missing.md' },
      {},
      'skill://briand/missing.md',
    );
    assert.equal(badSkill.error?.code, -32602);
    const skillRes = await statelessPost(tokA, 'resources/read', { uri: BRIAND_SKILL_URI }, {}, BRIAND_SKILL_URI);
    assert.equal(skillRes.result?.cacheScope, 'public');
    const skillContent = ((skillRes.result?.contents as Array<{ mimeType: string; text: string }>) ?? [])[0]!;
    assert.equal(skillContent.mimeType, 'text/markdown');
    assert.equal(skillContent.text, BRIAND_AGENT_SKILL_MD);
    assert.equal(
      skillEntry.resources[0]?.digest,
      `sha256:${createHash('sha256').update(skillContent.text, 'utf8').digest('hex')}`,
    );
    assert.equal(skillEntry.resources[0]?.size, Buffer.byteLength(skillContent.text, 'utf8'));

    // 3. SEP-2663 tasks lifecycle: working/input_required, tasks/update answer + scope check, cross-connector 404, cooperative cancel
    const buildJob = jobs.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Make an events view',
      input: { request: 'Make an events view', modules: [EVENTS_URI] },
      idempotencyKey: 'nextgen-build-1',
      origin: {
        channel: 'mcp',
        actorId: connA.spiffeId,
        grantGeneration: connA.grantGeneration,
        lineageGeneration: connA.grantGeneration,
        grantedScopes: ['apps:manage'],
      },
    });
    const buildLease = jobs.claim(30_000, ['apps.build'])!;
    assert.equal(buildLease.job.id, buildJob.id);
    jobs.wait(
      buildLease,
      'waiting_review',
      { code: 'APP_CLARIFICATION_REQUIRED', message: 'Light or dark default?' },
      { question: 'Light or dark default?', questionRound: 1 },
    );

    const taskGot = await statelessPost(tokA, 'tasks/get', { taskId: buildJob.id });
    const taskObj = taskGot.result?.task as {
      taskId: string;
      status: string;
      inputRequests?: { answer?: { params?: { mode?: string } } };
    };
    assert.equal(taskObj.taskId, buildJob.id);
    assert.equal(taskObj.status, 'input_required');
    assert.equal(taskObj.inputRequests?.answer?.params?.mode, 'form');

    // Cross-connector tasks/get and nonexistent taskId both denied cleanly (-32602, never 500)
    const crossTask = await statelessPost(tokB, 'tasks/get', { taskId: buildJob.id });
    assert.equal(crossTask.error?.code, -32602);
    const missingTask = await statelessPost(tokA, 'tasks/get', { taskId: 'job-does-not-exist' });
    assert.equal(missingTask.error?.code, -32602);

    // Owner-only approval job returns URL elicitation and tasks/update(accept) NEVER approves it
    const permJob = jobs.enqueue({
      ownerDid: owner,
      kind: 'capture.records',
      title: 'Save events',
      input: { items: [] },
      idempotencyKey: 'nextgen-perm-1',
      origin: {
        channel: 'mcp',
        actorId: connA.spiffeId,
        grantGeneration: connA.grantGeneration,
        lineageGeneration: connA.grantGeneration,
        grantedScopes: ['module:prepare'],
      },
    });
    const permLease = jobs.claim(30_000, ['capture.records'])!;
    assert.equal(permLease.job.id, permJob.id);
    jobs.wait(
      permLease,
      'waiting_permission',
      { code: 'MODULE_PERMISSION_REQUIRED', message: 'Allow Events write access.' },
      { permissionRequest: { modules: [EVENTS_URI], access: 'write' } },
    );
    await statelessPost(tokA, 'tasks/update', {
      taskId: permJob.id,
      inputResponses: { approve: { action: 'accept' } },
    });
    assert.equal(
      jobs.get(owner, permJob.id).status,
      'waiting_permission',
      'tasks/update must never approve wallet permissions',
    );

    // tasks/update with form answer advances clarification job back to queued
    const ansRes = await statelessPost(tokA, 'tasks/update', {
      taskId: buildJob.id,
      inputResponses: { answer: { action: 'accept', content: { answer: 'Dark theme please' } } },
    });
    assert.ok(ansRes.result);
    assert.equal(jobs.get(owner, buildJob.id).status, 'queued');

    // Cooperative cancel transitions to cancelled and stays idempotent on repeat
    await statelessPost(tokA, 'tasks/cancel', { taskId: buildJob.id });
    assert.equal(jobs.get(owner, buildJob.id).status, 'cancelled');
    const repeatCancel = await statelessPost(tokA, 'tasks/cancel', { taskId: buildJob.id });
    assert.ok(repeatCancel.result);

    // Stateless tools/call with io.modelcontextprotocol/tasks returns resultType: "task"
    const taskCall = await statelessPost(
      tokA,
      'tools/call',
      {
        name: 'job_status',
        arguments: { jobId: permJob.id, waitSeconds: 0 },
      },
      { extensions: { [MCP_TASKS_EXTENSION]: {} } },
      'job_status',
    );
    assert.equal(taskCall.result?.resultType, 'task');
    assert.equal((taskCall.result?.task as { status: string }).status, 'input_required');

    // 4. MRTR requestState signing + tamper check + waiting_configuration never elicits
    const signed = signMrtrRequestState('secret-1', {
      continuationKey: 'ck-1',
      jobId: 'j-1',
      decisionType: 'clarification',
      decisionRound: '1:abc',
    });
    assert.deepEqual(verifyMrtrRequestState('secret-1', signed)?.jobId, 'j-1');
    assert.equal(verifyMrtrRequestState('secret-1', `${signed}x`), undefined);
    assert.equal(verifyMrtrRequestState('other-secret', signed), undefined);
    assert.equal(
      buildElicitationInputRequests({ status: 'waiting_configuration', approvalUrl: 'https://briand.app/?job=1' }),
      undefined,
    );
    const reviewWithQuestion = buildElicitationInputRequests({
      status: 'waiting_review',
      question: 'Should not become form',
      reviewIds: ['rev-1'],
      approvalUrl: 'https://briand.app/?job=2',
    });
    assert.equal(reviewWithQuestion?.approve?.params.mode, 'url');

    // MRTR input_required emits signed requestState and rejects tampered token
    const elicitCall = await statelessPost(
      tokA,
      'tools/call',
      { name: 'job_status', arguments: { jobId: permJob.id, waitSeconds: 0 } },
      { elicitation: { url: {} } },
      'job_status',
    );
    assert.equal(elicitCall.result?.resultType, 'input_required');
    assert.equal(typeof elicitCall.result?.requestState, 'string');
    const tamperedRetry = await statelessPost(
      tokA,
      'tools/call',
      {
        name: 'job_status',
        arguments: { jobId: permJob.id, waitSeconds: 0 },
        requestState: `${String(elicitCall.result?.requestState)}tampered`,
        inputResponses: { approve: { action: 'accept' } },
      },
      { elicitation: { url: {} } },
      'job_status',
    );
    assert.equal((tamperedRetry.result?.structuredContent as { error?: string })?.error, 'STALE_CONTINUATION');

    // MRTR form-mode elicitation emits signed requestState and rejects stale answer after round advances
    const formJob = jobs.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Make a layout view',
      input: { request: 'Make a layout view', modules: [EVENTS_URI] },
      idempotencyKey: 'nextgen-form-mrtr-1',
      origin: {
        channel: 'mcp',
        actorId: connA.spiffeId,
        grantGeneration: connA.grantGeneration,
        lineageGeneration: connA.grantGeneration,
        grantedScopes: ['apps:manage'],
      },
    });
    const formLease1 = jobs.claim(30_000, ['apps.build'])!;
    assert.equal(formLease1.job.id, formJob.id);
    jobs.wait(
      formLease1,
      'waiting_review',
      { code: 'APP_CLARIFICATION_REQUIRED', message: 'Which layout?' },
      { question: 'Which layout?', questionRound: 1 },
    );
    const formElicit = await statelessPost(
      tokA,
      'tools/call',
      { name: 'job_status', arguments: { jobId: formJob.id, waitSeconds: 0 } },
      { elicitation: { form: {} } },
      'job_status',
    );
    assert.equal(formElicit.result?.resultType, 'input_required');
    assert.equal(typeof formElicit.result?.requestState, 'string');
    const formInputReqs = formElicit.result?.inputRequests as { answer?: { params?: { mode?: string } } };
    assert.equal(formInputReqs?.answer?.params?.mode, 'form');

    // Advance the job to question round 2 before replaying the round 1 continuation
    jobs.answer(owner, formJob.id, 'Grid', { expectedRound: 1 });
    const formLease2 = jobs.claim(30_000, ['apps.build'])!;
    assert.equal(formLease2.job.id, formJob.id);
    jobs.wait(
      formLease2,
      'waiting_review',
      { code: 'APP_CLARIFICATION_REQUIRED', message: 'Which font?' },
      { question: 'Which font?', questionRound: 2 },
    );
    const staleFormReply = await statelessPost(
      tokA,
      'tools/call',
      {
        name: 'job_status',
        arguments: { jobId: formJob.id, waitSeconds: 0 },
        requestState: formElicit.result?.requestState,
        inputResponses: { answer: { action: 'accept', content: { answer: 'List' } } },
      },
      { elicitation: { form: {} } },
      'job_status',
    );
    assert.equal(
      (staleFormReply.result?.structuredContent as { staleContinuation?: boolean })?.staleContinuation,
      true,
    );
    const stillRound2 = jobs.get(owner, formJob.id);
    assert.equal(stillRound2.status, 'waiting_review');
    assert.equal((stillRound2.result as { question?: string } | undefined)?.question, 'Which font?');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    app.locals.closeInference();
    issuer.close();
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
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
