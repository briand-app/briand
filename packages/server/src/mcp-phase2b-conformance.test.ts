import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from './app.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import { resultText } from './mcp/presentation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { until } from './test-support/background-workspace-harness.js';
import { startHttpServer } from './test-support/http-test-harness.js';
import {
  completeBrowserOAuthFlow,
  DEFAULT_TEST_ORIGIN,
  postMcpRpc,
  registerTestDcrClient,
  signInOwnerManagement,
} from './test-support/mcp-http-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

test('Plan 02 + 06 + 08: real MCP SDK client conformance, 2 registrations, injected-clock refresh across restart, and isolated revocation', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p2b-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p2b-jobs.sqlite'),
    secret: 'phase2b-conformance-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => undefined,
    resolveOwnerEnclaveKey: async () => undefined,
    executeBackgroundData: async (
      _account: string,
      op: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => dwn.execute(op, opts?.assertActive),
  } as unknown as CloudCoordinator;

  let clockMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const oauthDbPath = join(f.dir, 'p2b-oauth.sqlite');
  const oauthMasterKey = 'phase2b-oauth-master-key-at-least-32-bytes';
  const origin = DEFAULT_TEST_ORIGIN;

  const startServer = () => {
    const issuer = new OAuthIssuer({
      dbPath: oauthDbPath,
      masterKey: oauthMasterKey,
      now: () => clockMs,
      accessTokenTtlSeconds: 300,
      didResolver: f.harness.agent.did,
    });
    const app = createApp({
      origin,
      auth: new InferenceAuth({ audience: origin }),
      coordinator,
      oauthIssuer: issuer,
      didResolver: f.harness.agent.did,
      dwnRpcClient: f.rpc,
    });
    return { issuer, app, workspace: app.locals.backgroundWorkspace as BackgroundWorkspace };
  };

  let instance = startServer();
  const started = await startHttpServer(instance.app);
  let { server, baseUrl } = started;

  const enrollOAuthClient = async (
    name: string,
    scopes: string[],
    memoryScopes: ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint', 'session'],
  ) => {
    const redirectUri = 'http://127.0.0.1:9922/cb';
    const clientId = await registerTestDcrClient(baseUrl, name, redirectUri);
    const enrolled = await completeBrowserOAuthFlow({
      baseUrl,
      harness: f.harness,
      ownerDid: owner,
      clientId,
      redirectUri,
      requestedScope: scopes.join(' '),
      approvedScopes: scopes,
      memoryScopes,
    });
    return {
      clientId,
      entryId: enrolled.entryId,
      access_token: enrolled.access_token!,
      refresh_token: enrolled.refresh_token!,
      expires_in: enrolled.expires_in!,
      scope: enrolled.scope!,
    };
  };

  try {
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

    // Two independent registrations for the same owner via browser OAuth + @enbox/connect
    const regA = await enrollOAuthClient('SDK Client A', [
      'memory:read',
      'memory:propose',
      'conversation:sync',
      'session:read',
      'module:read',
      'module:prepare',
      'offline_access',
    ]);
    const regB = await enrollOAuthClient('SDK Client B', ['memory:read', 'module:read', 'offline_access']);
    assert.equal(regA.expires_in, 300, 'access token lifetime honors short configurable TTL without 30-day floor');

    // --- Plan 06: Real @modelcontextprotocol/sdk Client over StreamableHTTPClientTransport ---
    const transportA = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${regA.access_token}` } },
    });
    const sdkClientA = new Client({ name: 'conformance-client-a', version: '1.0.0' });
    await sdkClientA.connect(transportA);
    const listedTools = await sdkClientA.listTools();
    assert.ok(listedTools.tools.some(t => t.name === 'record_prepare'));
    assert.ok(listedTools.tools.some(t => t.name === 'memory_propose'));
    const listedPrompts = await sdkClientA.listPrompts();
    assert.ok(listedPrompts.prompts.some(p => p.name === 'save-to-briand'));
    const listedResources = await sdkClientA.listResources();
    assert.ok(listedResources.resources.some(r => r.uri === 'briand://collections'));

    // Duplicate record_prepare after disconnect yields ONE independently decrypted DWN record
    const taskArgs = {
      items: [{ protocol: TASKS_URI, path: 'task', data: { title: 'Renew passport', state: 'todo' } }],
      sourceText: 'Add a task to renew passport.',
      idempotencyKey: 'sdk-renew-passport',
    };
    const firstPrep = (await sdkClientA.callTool({ name: 'record_prepare', arguments: taskArgs })) as unknown as {
      structuredContent: { jobId: string };
    };
    const firstJobId = firstPrep.structuredContent.jobId;
    await sdkClientA.close();

    // Reconnect after disconnect and replay the identical request
    const transportA2 = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${regA.access_token}` } },
    });
    const sdkClientA2 = new Client({ name: 'conformance-client-a-reconnect', version: '1.0.0' });
    await sdkClientA2.connect(transportA2);
    const secondPrep = (await sdkClientA2.callTool({ name: 'record_prepare', arguments: taskArgs })) as unknown as {
      structuredContent: { jobId: string };
    };
    assert.equal(
      secondPrep.structuredContent.jobId,
      firstJobId,
      'duplicate request after disconnect maps to the same job',
    );

    // Approve & verify single independently decrypted record in DWN
    await until(
      () => ledger.get(owner, firstJobId).status === 'waiting_permission',
      () => JSON.stringify(ledger.get(owner, firstJobId)),
    );
    await instance.workspace.authorizeJob(owner, firstJobId, [TASKS_URI], 'write');
    await until(
      () => ledger.get(owner, firstJobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, firstJobId)),
    );
    const taskRows = await instance.workspace.capture.records(owner, TASKS_URI, 'task');
    assert.equal(taskRows.length, 1, 'duplicate request after disconnect creates exactly one decrypted record');
    assert.equal(taskRows[0].data.title, 'Renew passport');

    // --- Plan 08: Two proposed decisions create ZERO conversation messages & distinguish saved_for_review vs confirmed ---
    const messagesBefore = (await instance.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).length;
    const batchProposed = (await sdkClientA2.callTool({
      name: 'memory_propose',
      arguments: {
        idempotencyKey: 'two-decisions-1',
        items: [
          { content: 'Chose PostgreSQL for analytics.', kind: 'decision', category: 'project' },
          { content: 'Prefer dark mode on desktop.', kind: 'preference', category: 'preference' },
        ],
      },
    })) as unknown as { content: Array<{ text: string }>; structuredContent: { results: Array<{ jobId: string }> } };
    assert.equal(batchProposed.structuredContent.results.length, 2);
    const [memJob1, memJob2] = batchProposed.structuredContent.results.map(r => r.jobId);
    assert.ok(batchProposed.content[0].text.includes(memJob1), 'text-only host sees first item jobId');
    assert.ok(batchProposed.content[0].text.includes(memJob2), 'text-only host sees second item jobId');
    await until(
      () => ledger.get(owner, memJob1).status === 'succeeded' && ledger.get(owner, memJob2).status === 'succeeded',
      () => 'memory jobs finish',
    );
    assert.equal(
      (await instance.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).length,
      messagesBefore,
      'proposed decisions create zero conversation messages',
    );

    const statusBeforeConfirm = (await sdkClientA2.callTool({
      name: 'job_status',
      arguments: { jobId: memJob1 },
    })) as unknown as {
      content: Array<{ text: string }>;
      structuredContent: { memoryState: string; memoryId: string; reviewUrl?: string };
    };
    assert.equal(statusBeforeConfirm.structuredContent.memoryState, 'saved_for_review');
    assert.ok(
      statusBeforeConfirm.structuredContent.reviewUrl?.includes(statusBeforeConfirm.structuredContent.memoryId),
    );
    assert.match(
      resultText(statusBeforeConfirm.structuredContent as Record<string, unknown>),
      /Saved for owner review/,
    );

    // Owner confirms memory 1 in DWN -> job_status now distinguishes confirmed with citationUrl
    const memRow1 = (await instance.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).find(
      r => r.id === statusBeforeConfirm.structuredContent.memoryId,
    )!;
    await coordinator.executeBackgroundData(owner, {
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'confirm-mem-1',
      recordId: memRow1.id,
      expectedDataCid: memRow1.dataCid,
      data: { ...memRow1.data, status: 'confirmed' },
    });
    const statusAfterConfirm = (await sdkClientA2.callTool({
      name: 'job_status',
      arguments: { jobId: memJob1 },
    })) as unknown as {
      structuredContent: { memoryState: string; citationUrl?: string };
    };
    assert.equal(statusAfterConfirm.structuredContent.memoryState, 'confirmed');
    assert.ok(
      statusAfterConfirm.structuredContent.citationUrl?.includes(
        `?view=memory&memory=${encodeURIComponent(memRow1.id)}`,
      ),
    );

    // --- Plan 08: Identically titled threads stay distinct; replayed chunk creates zero duplicates ---
    const syncThread1 = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        title: 'Weekly Sync',
        idempotencyKey: 'thread-key-1',
        messages: [{ id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' }],
      },
    })) as unknown as { structuredContent: { jobId: string; externalId: string } };
    const syncThread2 = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        title: 'Weekly Sync',
        idempotencyKey: 'thread-key-2',
        messages: [{ id: 'msg-1', role: 'user', content: 'Second weekly sync agenda.' }],
      },
    })) as unknown as { structuredContent: { jobId: string; externalId: string } };
    assert.notEqual(
      syncThread1.structuredContent.externalId,
      syncThread2.structuredContent.externalId,
      'identically titled threads receive distinct IDs',
    );
    await until(
      () =>
        ledger.get(owner, syncThread1.structuredContent.jobId).status === 'succeeded' &&
        ledger.get(owner, syncThread2.structuredContent.jobId).status === 'succeeded',
      () => 'sync threads finish',
    );
    const convs = await instance.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'conversation');
    assert.equal(convs.length, 2, 'two identically titled threads remain two distinct DWN conversations');

    // Replay chunk with duplicate message ID -> zero duplicate message written
    const replayChunk = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        externalId: syncThread1.structuredContent.externalId,
        title: 'Weekly Sync',
        messages: [
          { id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' },
          { id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' },
          { id: 'msg-2', role: 'assistant', content: 'Noted the agenda.' },
        ],
      },
    })) as unknown as { structuredContent: { jobId: string; acceptedCount: number; duplicateCount: number } };
    assert.equal(replayChunk.structuredContent.duplicateCount, 1);
    await until(
      () => ledger.get(owner, replayChunk.structuredContent.jobId).status === 'succeeded',
      () => 'chunk replay finishes',
    );
    const thread1Id = (ledger.get(owner, syncThread1.structuredContent.jobId).result as { conversationId: string })
      .conversationId;
    const thread1Messages = (await instance.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).filter(
      m => m.data.conversationId === thread1Id,
    );
    assert.equal(thread1Messages.length, 2, 'replaying chunk creates zero duplicate messages');

    await sdkClientA2.close();

    // --- Plan 02: Advance injected clock past access-token expiry (300s), restart gateway, refresh token & isolate revocation ---
    clockMs += 305_000;
    const expiredRes = await postMcpRpc(
      baseUrl,
      regA.access_token,
      'ping',
      {},
      { id: 40, headers: { Connection: 'close' } },
    );
    assert.equal(expiredRes.status, 401, 'expired short-lived access token rejected after clock advance');

    // Simulate gateway restart on the same SQLite DBs and same port so resource indicator stays identical
    const port = (server.address() as { port: number }).port;
    const closeServer = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closeServer;
    await new Promise(resolve => setTimeout(resolve, 50));
    instance.app.locals.closeInference();
    instance.issuer.close();
    instance = startServer();
    server = instance.app.listen(port, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${port}`;

    // Both clients refresh cleanly across restart
    const refreshClient = async (refreshToken: string, clientId: string) => {
      const res = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
          resource: `${baseUrl}/mcp`,
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as { access_token: string; refresh_token: string };
    };
    const rotB = await refreshClient(regB.refresh_token, regB.clientId);
    const rotA = await refreshClient(regA.refresh_token, regA.clientId);

    // Revoking regA blocks regA immediately without disrupting regB
    const mgmtToken = await signInOwnerManagement(baseUrl, f, origin);
    const revokeA = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(regA.entryId)}/revoke`, {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeA.status, 200, await revokeA.clone().text());
    const revokedMcpA = await postMcpRpc(baseUrl, rotA.access_token, 'ping', {}, { id: 42 });
    assert.equal(revokedMcpA.status, 401, 'revoked registration A is blocked immediately');
    const activeMcpB = await postMcpRpc(baseUrl, rotB.access_token, 'ping', {}, { id: 43 });
    assert.equal(activeMcpB.status, 200, 'registration B keeps working uninterrupted after revoking A');
  } finally {
    const closeFinal = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closeFinal;
    await runner.close();
    instance.app.locals.closeInference();
    instance.issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});
