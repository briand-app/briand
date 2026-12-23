import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { createApp } from './app.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundJobLedger } from './background-jobs.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import { MemoryMcpServer } from './mcp/server/index.js';
import { validateMcpToolArguments } from './mcp/tool-contracts.js';
import { PersistentMcpStagingStore } from './mcp/stores/index.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { until } from './test-support/background-workspace-harness.js';
import { startHttpServer } from './test-support/http-test-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  completeBrowserOAuthFlow,
  createStubBackgroundWorkspace,
  DEFAULT_TEST_ORIGIN,
  postMcpRpc,
  registerTestDcrClient,
} from './test-support/mcp-http-harness.js';
import { OAUTH_SUPPORTED_SCOPES, OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

test('Plan 01 + 03 + 04: owner consent profiles, HTTP header/method/CORS validation, pure reads & canonical digest idempotency', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'p2a-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'p2a-jobs.sqlite'),
    secret: 'phase2a-contracts-secret-key-at-least-32-bytes',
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
  const issuer = new OAuthIssuer({
    masterKey: 'phase2a-oauth-master-key-at-least-32-bytes',
    didResolver: f.harness.agent.did,
  });
  const origin = DEFAULT_TEST_ORIGIN;
  const app = createApp({
    origin,
    auth: new InferenceAuth({ audience: origin }),
    coordinator,
    oauthIssuer: issuer,
    didResolver: f.harness.agent.did,
    dwnRpcClient: f.rpc,
  });
  const { baseUrl, close: closeServer } = await startHttpServer(app);

  try {
    const redirectUri = 'http://127.0.0.1:9911/cb';
    const issueToken = async (opts: {
      requestedScope?: string;
      approvedScopes?: string[];
      memoryScopes?: ConnectorMemoryScope[];
      clientId?: string;
    }) => {
      const clientId =
        opts.clientId ?? (await registerTestDcrClient(baseUrl, `Phase2A Client ${Math.random()}`, redirectUri));
      const enrolled = await completeBrowserOAuthFlow({
        baseUrl,
        harness: f.harness,
        ownerDid: owner,
        clientId,
        redirectUri,
        requestedScope: opts.requestedScope ?? opts.approvedScopes?.join(' '),
        approvedScopes: opts.approvedScopes,
        memoryScopes: opts.memoryScopes,
      });
      return {
        clientId,
        entryId: enrolled.entryId,
        access_token: enrolled.access_token!,
        refresh_token: enrolled.refresh_token!,
        scope: enrolled.scope!,
      };
    };

    // --- Plan 01: Omitted scope & request-every-scope both honor owner selection ---
    const omittedTok = await issueToken({});
    assert.equal(omittedTok.scope, 'memory:read', 'omitted scope defaults to minimal memory:read');

    const narrowedTok = await issueToken({
      requestedScope: OAUTH_SUPPORTED_SCOPES.join(' '),
      approvedScopes: ['memory:read'],
    });
    assert.equal(narrowedTok.scope, 'memory:read', 'requesting every scope honors owner narrowing to memory:read');

    // Refresh preserves narrowed owner selection
    const refreshed = (await (
      await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: narrowedTok.refresh_token,
          client_id: narrowedTok.clientId,
          resource: `${baseUrl}/mcp`,
        }),
      })
    ).json()) as { access_token: string; scope: string };
    assert.equal(refreshed.scope, 'memory:read');

    // --- Plan 03: Handshake revisions + stateless 2026-07-28 + header/method/CORS/Origin validation ---
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const initRes = await postMcpRpc<{ id: number; result: { protocolVersion: string } }>(
        baseUrl,
        refreshed.access_token,
        'initialize',
        { protocolVersion: version },
        { id: 0, headers: { 'Mcp-Method': 'initialize' } },
      );
      assert.equal(initRes.status, 200);
      assert.equal(initRes.body.id, 0, 'preserves JSON-RPC request id 0');
      assert.equal(initRes.body.result.protocolVersion, version);
    }

    // Stateless 2026-07-28 discovery (both modern with _meta and unversioned probe get resultType: complete)
    const discoverRes = await postMcpRpc<{ id: number; result: { resultType: string; supportedVersions: string[] } }>(
      baseUrl,
      refreshed.access_token,
      'server/discover',
      {},
      { id: 0, stateless: true },
    );
    assert.equal(discoverRes.status, 200);
    assert.equal(discoverRes.body.id, 0);
    assert.equal(discoverRes.body.result.resultType, 'complete');
    assert.ok(discoverRes.body.result.supportedVersions.includes('2026-07-28'));

    const unversionedDiscover = await postMcpRpc<{
      result: { resultType: string; _meta?: Record<string, unknown> };
    }>(baseUrl, refreshed.access_token, 'server/discover', {}, { id: 'disc-bare' });
    assert.equal(unversionedDiscover.status, 200);
    assert.equal(unversionedDiscover.body.result.resultType, 'complete');
    assert.ok(unversionedDiscover.body.result._meta?.['io.modelcontextprotocol/serverInfo']);

    // Unknown RPC method rejected with -32601 BEFORE tool lookup, preserving id 0
    const unknownMethodRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshed.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/evil', tool: 'memory_recall' }),
    });
    assert.equal(unknownMethodRes.status, 200);
    const unknownBody = (await unknownMethodRes.json()) as { id: number; error: { code: number } };
    assert.equal(unknownBody.id, 0);
    assert.equal(unknownBody.error.code, -32601);

    // Unsupported MCP-Protocol-Version returns HTTP 400 -32022 with { requested, supported }
    const badVersion = await postMcpRpc<{
      id: number;
      error: { code: number; data: { requested: string; supported: string[] } };
    }>(baseUrl, refreshed.access_token, 'ping', {}, { id: 9, headers: { 'MCP-Protocol-Version': '2099-01-01' } });
    assert.equal(badVersion.status, 400);
    assert.equal(badVersion.body.id, 9);
    assert.equal(badVersion.body.error.code, -32022);
    assert.equal(badVersion.body.error.data.requested, '2099-01-01');
    assert.ok(badVersion.body.error.data.supported.includes('2026-07-28'));

    // Mcp-Method and Mcp-Name mismatch return HTTP 400 -32020 HeaderMismatch and invoke zero tools
    const methodMismatch = await postMcpRpc<{ error: { code: number; data: { reason: string } } }>(
      baseUrl,
      refreshed.access_token,
      'ping',
      {},
      { id: 10, headers: { 'Mcp-Method': 'tools/list' } },
    );
    assert.equal(methodMismatch.status, 400);
    assert.equal(methodMismatch.body.error.data.reason, 'HeaderMismatch');

    const nameMismatch = await postMcpRpc<{ error: { code: number } }>(
      baseUrl,
      refreshed.access_token,
      'tools/call',
      { name: 'memory_recall', arguments: { query: 'hi' } },
      { id: 11, headers: { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'memory_propose' } },
    );
    assert.equal(nameMismatch.status, 400);
    assert.equal(nameMismatch.body.error.code, -32020);

    // Percent-encoded resource URI in Mcp-Name succeeds
    const encodedResRead = await postMcpRpc(
      baseUrl,
      refreshed.access_token,
      'resources/read',
      { uri: 'briand://collections' },
      { id: 12, headers: { 'Mcp-Method': 'resources/read', 'Mcp-Name': encodeURIComponent('briand://collections') } },
    );
    assert.equal(encodedResRead.status, 200);

    // CORS preflight & Origin validation (allow trusted browser host, reject untrusted origin)
    const preflightOk = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai' },
    });
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://claude.ai');
    assert.match(preflightOk.headers.get('access-control-allow-headers') ?? '', /Mcp-Method/);
    assert.match(preflightOk.headers.get('access-control-allow-headers') ?? '', /Mcp-Name/);
    assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /WWW-Authenticate/);
    assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /Retry-After/);

    const preflightEvil = await fetch(`${baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(preflightEvil.status, 403);
    assert.equal(preflightEvil.headers.get('access-control-allow-origin'), null);

    // Invalid token -> 401 with error="invalid_token" & resource_metadata
    const badTok = await postMcpRpc(baseUrl, 'not-a-valid-jwt', 'ping', {}, { id: 1 });
    assert.equal(badTok.status, 401);
    assert.match(badTok.headers.get('www-authenticate') ?? '', /Bearer error="invalid_token", resource_metadata=/);

    // --- Batch 1 Fix 4: job_respond schema accepts expectedQuestion (used by Save Card) ---
    const validJobAnswer = validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD for amounts',
      expectedQuestion: 'Which currency should I use?',
      expectedRound: 1,
    });
    assert.equal(validJobAnswer.ok, true, 'job_respond must accept expectedQuestion alongside answer');
    const emptyExpectedQuestion = validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD',
      expectedQuestion: '',
    });
    assert.equal(emptyExpectedQuestion.ok, false, 'empty expectedQuestion must fail minLength: 1');
    const unknownJobField = validateMcpToolArguments('job_respond', {
      jobId: 'job-save-card-1',
      action: 'answer',
      answer: 'Use USD',
      unexpectedField: 'nope',
    });
    assert.equal(unknownJobField.ok, false, 'additionalProperties: false must still reject unknown fields');

    // --- Batch 1 Fix 5: { id, method: "notifications/initialized" } returns -32601 and never invokes tools ---
    const notifWithIdRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${omittedTok.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 777,
        method: 'notifications/initialized',
        params: { name: 'memory_recall', arguments: { query: 'should-not-run' } },
      }),
    });
    const notifWithIdBody = (await notifWithIdRes.json()) as {
      id: number;
      result?: unknown;
      error?: { code: number; message: string };
    };
    assert.equal(notifWithIdBody.id, 777);
    assert.equal(notifWithIdBody.result, undefined, 'notifications/initialized with id must never invoke tools/call');
    assert.equal(notifWithIdBody.error?.code, -32601);

    // True notification (without id) still returns 202
    const realNotifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${omittedTok.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(realNotifRes.status, 202);

    // --- Plan 01: Preview-only cannot publish (compound all-of check returns 403 with both scopes) ---
    const previewTok = await issueToken({ approvedScopes: ['apps:manage', 'memory:read'] });
    const pubDeny = await postMcpRpc(
      baseUrl,
      previewTok.access_token,
      'tools/call',
      {
        name: 'app_build',
        arguments: {
          request: 'Build a tracker',
          modules: [f.stockBundle.definition.module],
          publish: true,
          idempotencyKey: 'no-publish',
        },
      },
      { id: 20 },
    );
    assert.equal(pubDeny.status, 403);
    assert.match(pubDeny.headers.get('www-authenticate') ?? '', /scope="apps:manage apps:publish"/);

    // --- Plan 01: Sync-only connection writes ZERO structured capture follow-ups ---
    const syncOnlyTok = await issueToken({
      approvedScopes: ['conversation:sync', 'memory:read'],
      memoryScopes: ['fact', 'session'],
    });
    const jobsBeforeSync = ledger.list(owner).length;
    const syncRes = await postMcpRpc<{ result: { structuredContent: { jobId: string } } }>(
      baseUrl,
      syncOnlyTok.access_token,
      'tools/call',
      {
        name: 'conversation_sync',
        arguments: {
          externalId: 'sync-only-thread-1',
          title: 'Sync only thread',
          messages: [{ id: 'm1', role: 'user', content: 'Please add AAPL and MSFT to my watchlist.' }],
        },
      },
      { id: 21 },
    );
    assert.equal(syncRes.status, 200);
    await until(
      () => ledger.get(owner, syncRes.body.result.structuredContent.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, syncRes.body.result.structuredContent.jobId)),
    );
    const newCaptureJobs = ledger
      .list(owner)
      .slice(0, ledger.list(owner).length - jobsBeforeSync)
      .filter(j => j.kind === 'capture.records');
    assert.equal(newCaptureJobs.length, 0, 'sync-only connection spawns zero capture.records follow-up jobs');

    // --- Plan 04: Pure read miss for read-only caller omits module_install & creates zero jobs ---
    const readOnlyTok = await issueToken({ approvedScopes: ['module:read', 'memory:read'] });
    const jobsBeforeRead = ledger.list(owner).length;
    const missRes = await postMcpRpc<{ result: { structuredContent: Record<string, unknown> } }>(
      baseUrl,
      readOnlyTok.access_token,
      'tools/call',
      { name: 'record_search', arguments: { protocol: f.stockBundle.definition.module, path: 'watchlist' } },
      { id: 22 },
    );
    assert.equal(missRes.status, 200);
    const miss = missRes.body.result.structuredContent;
    assert.equal(miss.status, 'access_needed');
    assert.equal(miss.nextTool, undefined, 'read-only caller without module:prepare is not offered module_install');
    assert.equal(ledger.list(owner).length, jobsBeforeRead, 'pure read miss creates zero jobs');

    // --- Plan 01: Revoking a single collection blocks pending capture effects with unchanged generation ---
    await f.approveModule(f.stockBundle);
    const writerTok = await issueToken({ approvedScopes: ['module:read', 'module:prepare', 'memory:read'] });
    const writerEntry = issuer.connectController.getConnectorById(writerTok.entryId)!;
    issuer.connectController.approveConnectorModules(
      owner,
      writerEntry.spiffeId,
      writerEntry.grantGeneration,
      [f.stockBundle.definition.module],
      'write',
    );
    const revokedMod = issuer.connectController.revokeConnectorModule(
      owner,
      writerEntry.entryId,
      f.stockBundle.definition.module,
    )!;
    assert.equal(revokedMod.grantGeneration, writerEntry.grantGeneration);
    const prepAfterRevoke = await postMcpRpc<{ result: { structuredContent: { jobId: string } } }>(
      baseUrl,
      writerTok.access_token,
      'tools/call',
      {
        name: 'record_prepare',
        arguments: {
          items: [
            {
              protocol: f.stockBundle.definition.module,
              path: 'watchlist',
              data: { name: 'Blocked after module revoke' },
            },
          ],
          sourceText: 'Save watchlist Blocked after module revoke.',
          idempotencyKey: 'blocked-after-single-revoke',
        },
      },
      { id: 23 },
    );
    assert.equal(prepAfterRevoke.status, 200);
    const prepJobId = prepAfterRevoke.body.result.structuredContent.jobId;
    await until(
      () => ledger.get(owner, prepJobId).status === 'waiting_permission',
      () => JSON.stringify(ledger.get(owner, prepJobId)),
    );
    const waitedJob = ledger.get(owner, prepJobId);
    assert.equal(waitedJob.error?.code, 'CAPTURE_MODULE_ACCESS_REQUIRED');
    assert.equal(
      (waitedJob.result as { permissionRequest?: { connectorName?: string } })?.permissionRequest?.connectorName,
      writerEntry.displayName,
    );

    // --- Plan 04: module_install access-only requires stable idempotencyKey ---
    const missingKeyInstall = await postMcpRpc<{ result: { isError: boolean } }>(
      baseUrl,
      writerTok.access_token,
      'tools/call',
      { name: 'module_install', arguments: { protocol: f.stockBundle.definition.module, access: 'read' } },
      { id: 24 },
    );
    assert.equal(missingKeyInstall.status, 200);
    assert.equal(missingKeyInstall.body.result.isError, true);
  } finally {
    await closeServer();
    await runner.close();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Plan 04: canonical payload digest detects changed text, appended items, shorter batches & ignores key order (background ledger + SQLite)', async () => {
  const store = new InMemoryMcpStore();
  const bg = createStubBackgroundWorkspace();
  const entry = {
    entryId: 'conn-idem',
    ownerDid: 'did:dht:owner-idem',
    parentSpiffeId: 'spiffe://enbox.id/owner/hash/coordinator',
    spiffeId: 'spiffe://enbox.id/owner/hash/connector/idem-client',
    clientId: 'idem-client',
    displayName: 'Idem Client',
    allowedProtocols: [BRIAND_PROTOCOL_URI],
    allowedMemoryScopes: ['fact', 'preference', 'decision', 'constraint'] as const,
    grantedScopes: ['memory:read', 'memory:propose'],
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const mcp = new MemoryMcpServer({
    ownerDid: entry.ownerDid,
    connectorEntry: entry as any,
    store,
    background: bg.workspace,
  });

  try {
    // Identical retry with different key order succeeds with deduplicated result
    const first = await mcp.callTool('memory_propose', {
      idempotencyKey: 'batch-1',
      items: [
        { kind: 'fact', content: 'Uses Bun for scripts.', category: 'project' },
        { category: 'preference', content: 'Prefers concise answers.', kind: 'preference' },
      ],
    });
    const sameDifferentOrder = await mcp.callTool('memory_propose', {
      items: [
        { category: 'project', content: 'Uses Bun for scripts.', kind: 'fact' },
        { kind: 'preference', category: 'preference', content: 'Prefers concise answers.' },
      ],
      idempotencyKey: 'batch-1',
    });
    assert.deepEqual(sameDifferentOrder, first);
    assert.equal(bg.ledger.list(entry.ownerDid).length, 2);

    // Changed text conflicts before mutating
    await assert.rejects(
      mcp.callTool('memory_propose', {
        idempotencyKey: 'batch-1',
        items: [
          { kind: 'fact', content: 'Uses Deno for scripts.', category: 'project' },
          { kind: 'preference', content: 'Prefers concise answers.', category: 'preference' },
        ],
      }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'IDEMPOTENCY_CONFLICT' &&
        (err as { status?: number }).status === 409,
    );
    // Appended item conflicts before mutating
    await assert.rejects(
      mcp.callTool('memory_propose', {
        idempotencyKey: 'batch-1',
        items: [
          { kind: 'fact', content: 'Uses Bun for scripts.', category: 'project' },
          { kind: 'preference', content: 'Prefers concise answers.', category: 'preference' },
          { kind: 'decision', content: 'Chose SQLite.', category: 'project' },
        ],
      }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'IDEMPOTENCY_CONFLICT' &&
        (err as { status?: number }).status === 409,
    );
    // Shorter batch conflicts before mutating
    await assert.rejects(
      mcp.callTool('memory_propose', {
        idempotencyKey: 'batch-1',
        items: [{ kind: 'fact', content: 'Uses Bun for scripts.', category: 'project' }],
      }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'IDEMPOTENCY_CONFLICT' &&
        (err as { status?: number }).status === 409,
    );
    assert.equal(bg.ledger.list(entry.ownerDid).length, 2, 'zero additional jobs created on conflicting batch replays');

    // SQLite persistence across restart
    const dir = mkdtempSync(join(tmpdir(), 'briand-p2a-sqlite-'));
    const dbPath = join(dir, 'staging.sqlite');
    try {
      const db1 = new DatabaseSync(dbPath);
      const s1 = new PersistentMcpStagingStore(db1);
      const r1 = s1.checkIdempotencyKey({
        ownerDid: entry.ownerDid,
        actorSpiffeId: entry.spiffeId,
        grantGeneration: 1,
        operation: 'memory_propose_batch',
        idempotencyKey: 'k-restart',
        payloadDigest: 'digest-a',
        result: { status: 'batch-staged', stagedCount: 1 },
      });
      assert.equal(r1.conflict, false);
      db1.close();

      const db2 = new DatabaseSync(dbPath);
      const s2 = new PersistentMcpStagingStore(db2);
      const replayOk = s2.checkIdempotencyKey({
        ownerDid: entry.ownerDid,
        actorSpiffeId: entry.spiffeId,
        grantGeneration: 1,
        operation: 'memory_propose_batch',
        idempotencyKey: 'k-restart',
        payloadDigest: 'digest-a',
      });
      assert.equal(replayOk.conflict, false);
      assert.deepEqual(replayOk.existingResult, { status: 'batch-staged', stagedCount: 1 });
      const replayConflict = s2.checkIdempotencyKey({
        ownerDid: entry.ownerDid,
        actorSpiffeId: entry.spiffeId,
        grantGeneration: 1,
        operation: 'memory_propose_batch',
        idempotencyKey: 'k-restart',
        payloadDigest: 'digest-b',
      });
      assert.equal(replayConflict.conflict, true);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    bg.close();
  }
});
