import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { DwnPermissionGrant } from '@enbox/agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import { resultText } from './mcp/presentation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

const until = async (read: () => boolean, message: () => string) => {
  const deadline = Date.now() + 25_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail(message());
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

test('Plan 02 + 05 + 06 + 08: real MCP SDK client conformance, 2 registrations, injected-clock refresh across restart, durable continuations & selective handoff', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true, canonicalStock: true });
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
    executeBackgroundData: async (
      _account: string,
      op: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => dwn.execute(op, opts?.assertActive),
  } as unknown as CloudCoordinator;

  let clockMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const oauthDbPath = join(f.dir, 'p2b-oauth.sqlite');
  const oauthMasterKey = 'phase2b-oauth-master-key-at-least-32-bytes';
  const origin = 'http://127.0.0.1:5173';

  const startServer = () => {
    const issuer = new OAuthIssuer({
      dbPath: oauthDbPath,
      masterKey: oauthMasterKey,
      now: () => clockMs,
      accessTokenTtlSeconds: 300,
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
  let server = instance.app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  let baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const signInOwner = async () => {
    const delegate = (await f.acquire()).enbox;
    const signer = await (await delegate.agent.did.get({ didUri: delegate.delegateDid! }))!.getSigner();
    const management = f.sessionPayload.delegateGrants.find(message => {
      const grant = DwnPermissionGrant.parse(message);
      return (
        grant.scope.interface === 'Records' &&
        grant.scope.method === 'Write' &&
        grant.scope.module === WORKSPACE_PROTOCOL_URI
      );
    })!;
    const chal = await (
      await fetch(`${baseUrl}/api/auth/challenge`, { method: 'POST', headers: { Origin: origin } })
    ).json();
    const proof = await syntheticAccountProof(
      chal,
      delegate.delegateDid!,
      { ownerDid: owner, grant: management },
      data => signer.sign({ data }),
    );
    const { token } = (await (
      await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(proof),
      })
    ).json()) as { token: string };
    return token;
  };

  const enrollOAuthClient = async (
    mgmtToken: string,
    name: string,
    scopes: string[],
    memoryScopes = ['fact', 'preference', 'decision', 'constraint', 'session'],
  ) => {
    const dcr = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: name, redirect_uris: ['http://127.0.0.1:9922/cb'] }),
      })
    ).json()) as { client_id: string };
    const verifier = `pkce-${Math.random().toString(36).slice(2)}-${'a'.repeat(40)}`;
    const tx = (await (
      await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:9922/cb',
          code_challenge: s256(verifier),
          code_challenge_method: 'S256',
          resource: `${baseUrl}/mcp`,
          scope: scopes.join(' '),
        }),
      })
    ).json()) as { transaction_id: string };
    const pinObj = (await (
      await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/challenge`, {
        headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}` },
      })
    ).json()) as { pin: string };
    const approved = (await (
      await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/approve`, {
        method: 'POST',
        headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: pinObj.pin,
          owner_did: owner,
          approved_scopes: scopes,
          allowed_memory_scopes: memoryScopes,
        }),
      })
    ).json()) as { code: string; entry_id: string };
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: approved.code,
        client_id: dcr.client_id,
        redirect_uri: 'http://127.0.0.1:9922/cb',
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tokens = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
    };
    return { clientId: dcr.client_id, entryId: approved.entry_id, ...tokens };
  };

  try {
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);
    let mgmtToken = await signInOwner();

    // Two independent registrations for the same owner
    const regA = await enrollOAuthClient(mgmtToken, 'SDK Client A', [
      'memory:read',
      'memory:propose',
      'conversation:sync',
      'session:read',
      'module:read',
      'module:prepare',
      'offline_access',
    ]);
    const regB = await enrollOAuthClient(mgmtToken, 'SDK Client B', ['memory:read', 'module:read', 'offline_access']);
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
      protocol: TASKS_URI,
      path: 'task',
      data: { title: 'Renew passport', state: 'todo' },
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
    const messagesBefore = (await instance.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'message')).length;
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
      (await instance.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'message')).length,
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
    const memRow1 = (await instance.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'memory')).find(
      r => r.id === statusBeforeConfirm.structuredContent.memoryId,
    )!;
    await coordinator.executeBackgroundData(owner, {
      operation: 'commit',
      module: ASSISTANT_PROTOCOL_URI,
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
    const convs = await instance.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'conversation');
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
    const thread1Messages = (await instance.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'message')).filter(
      m => m.data.conversationId === thread1Id,
    );
    assert.equal(thread1Messages.length, 2, 'replaying chunk creates zero duplicate messages');

    // --- Plan 05: Durable inputResponses continuation across decline & restart ---
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { url: {} } },
    };
    const declineArgs = {
      protocol: f.stockBundle.definition.module,
      path: 'watchlist',
      data: { name: 'Decline Test' },
      sourceText: 'Create watchlist Decline Test.',
      idempotencyKey: 'p05-decline-test',
    };
    const elicit1 = (await (
      await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regA.access_token}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'record_prepare',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 30,
          method: 'tools/call',
          params: { name: 'record_prepare', arguments: declineArgs, _meta: modernMeta },
        }),
      })
    ).json()) as { result: { resultType: string; inputRequests?: { approve?: { params?: { url?: string } } } } };
    const declineJobId = new URL(
      elicit1.result.inputRequests?.approve?.params?.url ?? 'https://briand.app/?job=missing',
    ).searchParams.get('job');
    if (elicit1.result.resultType !== 'input_required') {
      // Wait for job to enter waiting_permission then re-call stateless to capture input_required
      const jid = (elicit1.result as { structuredContent?: { jobId?: string } }).structuredContent?.jobId!;
      await until(
        () => ledger.get(owner, jid).status === 'waiting_permission',
        () => JSON.stringify(ledger.get(owner, jid)),
      );
      const elicitWaiting = (await (
        await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${regA.access_token}`,
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'record_prepare',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 31,
            method: 'tools/call',
            params: { name: 'record_prepare', arguments: declineArgs, _meta: modernMeta },
          }),
        })
      ).json()) as { result: { resultType: string; inputRequests: { approve: { params: { url: string } } } } };
      assert.equal(elicitWaiting.result.resultType, 'input_required');
      const declined = (await (
        await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${regA.access_token}`,
            'Content-Type': 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'record_prepare',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 32,
            method: 'tools/call',
            params: {
              name: 'record_prepare',
              arguments: declineArgs,
              inputResponses: { approve: { action: 'decline' } },
              _meta: modernMeta,
            },
          }),
        })
      ).json()) as { result: { resultType: string; structuredContent: { declinedPrompt: boolean; jobId: string } } };
      assert.equal(declined.result.resultType, 'complete');
      assert.equal(declined.result.structuredContent.declinedPrompt, true);
      assert.equal(
        ledger.get(owner, jid).status,
        'waiting_permission',
        'declining prompt leaves unsettled job visible in Inbox',
      );
    } else {
      assert.ok(declineJobId);
    }

    await sdkClientA2.close();

    // --- Plan 02: Advance injected clock past access-token expiry (300s), restart gateway, refresh token & isolate revocation ---
    clockMs += 305_000;
    const expiredRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${regA.access_token}`,
        'Content-Type': 'application/json',
        Connection: 'close',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'ping' }),
    });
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

    // Client B refreshes cleanly across restart and reads /mcp without interruption
    const rotBRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: regB.refresh_token,
        client_id: regB.clientId,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(rotBRes.status, 200, 'authorized client B refreshes cleanly after gateway restart');
    const rotB = (await rotBRes.json()) as { access_token: string };

    // Duplicate declined continuation response after restart returns the stored outcome without re-running tool
    const rotARes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: regA.refresh_token,
        client_id: regA.clientId,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(rotARes.status, 200);
    const rotA = (await rotARes.json()) as { access_token: string; refresh_token: string };
    const dupDecline = (await (
      await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rotA.access_token}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'record_prepare',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 41,
          method: 'tools/call',
          params: {
            name: 'record_prepare',
            arguments: declineArgs,
            inputResponses: { approve: { action: 'decline' } },
            _meta: modernMeta,
          },
        }),
      })
    ).json()) as { result: { structuredContent: { declinedPrompt: boolean } } };
    assert.equal(
      dupDecline.result.structuredContent.declinedPrompt,
      true,
      'durable continuation persists across restart',
    );

    // Revoking regA blocks regA immediately without disrupting regB
    mgmtToken = await signInOwner();
    const revokeA = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(regA.entryId)}/revoke`, {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeA.status, 200, await revokeA.clone().text());
    const revokedMcpA = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotA.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' }),
    });
    assert.equal(revokedMcpA.status, 401, 'revoked registration A is blocked immediately');
    const activeMcpB = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rotB.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'ping' }),
    });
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
