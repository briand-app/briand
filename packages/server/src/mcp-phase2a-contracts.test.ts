import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DwnPermissionGrant } from '@enbox/agent';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import { PersistentMcpStagingStore } from './mcp/delegated-dwn-store.js';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { OAuthIssuer, OAUTH_SUPPORTED_SCOPES } from './wallet-oauth/oidc-issuer.js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

const until = async (read: () => boolean, message: () => string) => {
  const deadline = Date.now() + 20_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail(message());
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

test('Plan 01 + 03 + 04: owner consent profiles, HTTP header/method/CORS validation, pure reads & canonical digest idempotency', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true, canonicalStock: true });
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
    executeBackgroundData: async (
      _account: string,
      op: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => dwn.execute(op, opts?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'phase2a-oauth-master-key-at-least-32-bytes' });
  const origin = 'http://127.0.0.1:5173';
  const app = createApp({
    origin,
    auth: new InferenceAuth({ audience: origin }),
    coordinator,
    oauthIssuer: issuer,
    didResolver: f.harness.agent.did,
    dwnRpcClient: f.rpc,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Sign in browser owner with management grant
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
    const { token: mgmtToken } = (await (
      await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(proof),
      })
    ).json()) as { token: string };

    // Register DCR client
    const dcr = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Phase2A Client', redirect_uris: ['http://127.0.0.1:9911/cb'] }),
      })
    ).json()) as { client_id: string };

    const issueToken = async (opts: {
      requestedScope?: string;
      approvedScopes?: string[];
      memoryScopes?: string[];
    }) => {
      const verifier = `verifier-${Math.random().toString(36).slice(2)}-${'x'.repeat(40)}`;
      const tx = (await (
        await fetch(`${baseUrl}/oauth/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: dcr.client_id,
            redirect_uri: 'http://127.0.0.1:9911/cb',
            code_challenge: s256(verifier),
            code_challenge_method: 'S256',
            resource: `${baseUrl}/mcp`,
            ...(opts.requestedScope ? { scope: opts.requestedScope } : {}),
          }),
        })
      ).json()) as { transaction_id: string };
      const pinObj = (await (
        await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/challenge`, {
          headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}` },
        })
      ).json()) as { pin: string };
      const appRes = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/approve`, {
        method: 'POST',
        headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: pinObj.pin,
          owner_did: owner,
          ...(opts.approvedScopes ? { approved_scopes: opts.approvedScopes } : {}),
          ...(opts.memoryScopes ? { allowed_memory_scopes: opts.memoryScopes } : {}),
        }),
      });
      assert.equal(appRes.status, 200);
      const approved = (await appRes.json()) as { code: string; entry_id: string };
      const tokRes = await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: approved.code,
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:9911/cb',
          code_verifier: verifier,
          resource: `${baseUrl}/mcp`,
        }),
      });
      assert.equal(tokRes.status, 200);
      return {
        ...((await tokRes.json()) as { access_token: string; refresh_token?: string; scope: string }),
        entryId: approved.entry_id,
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
          client_id: dcr.client_id,
          resource: `${baseUrl}/mcp`,
        }),
      })
    ).json()) as { access_token: string; scope: string };
    assert.equal(refreshed.scope, 'memory:read');

    // --- Plan 03: Handshake revisions + stateless 2026-07-28 + header/method/CORS/Origin validation ---
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${refreshed.access_token}`,
          'Content-Type': 'application/json',
          'Mcp-Method': 'initialize',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: version } }),
      });
      assert.equal(initRes.status, 200);
      const body = (await initRes.json()) as { id: number; result: { protocolVersion: string } };
      assert.equal(body.id, 0, 'preserves JSON-RPC request id 0');
      assert.equal(body.result.protocolVersion, version);
    }

    // Stateless 2026-07-28 discovery (both modern with _meta and unversioned probe get resultType: complete)
    const discoverRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'server/discover',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    assert.equal(discoverRes.status, 200);
    const discoverBody = (await discoverRes.json()) as {
      id: number;
      result: { resultType: string; supportedVersions: string[] };
    };
    assert.equal(discoverBody.id, 0);
    assert.equal(discoverBody.result.resultType, 'complete');
    assert.ok(discoverBody.result.supportedVersions.includes('2026-07-28'));

    const unversionedDiscoverRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'disc-bare', method: 'server/discover' }),
    });
    assert.equal(unversionedDiscoverRes.status, 200);
    const unversionedDiscoverBody = (await unversionedDiscoverRes.json()) as {
      result: { resultType: string; _meta?: Record<string, unknown> };
    };
    assert.equal(unversionedDiscoverBody.result.resultType, 'complete');
    assert.ok(unversionedDiscoverBody.result._meta?.['io.modelcontextprotocol/serverInfo']);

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
    const badVersionRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2099-01-01',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    });
    assert.equal(badVersionRes.status, 400);
    const badVersionBody = (await badVersionRes.json()) as {
      id: number;
      error: { code: number; data: { requested: string; supported: string[] } };
    };
    assert.equal(badVersionBody.id, 9);
    assert.equal(badVersionBody.error.code, -32022);
    assert.equal(badVersionBody.error.data.requested, '2099-01-01');
    assert.ok(badVersionBody.error.data.supported.includes('2026-07-28'));

    // Mcp-Method and Mcp-Name mismatch return HTTP 400 -32020 HeaderMismatch and invoke zero tools
    const methodMismatch = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
        'Mcp-Method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
    });
    assert.equal(methodMismatch.status, 400);
    assert.equal(
      ((await methodMismatch.json()) as { error: { code: number; data: { reason: string } } }).error.data.reason,
      'HeaderMismatch',
    );

    const nameMismatch = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'memory_propose',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'memory_recall', arguments: { query: 'hi' } },
      }),
    });
    assert.equal(nameMismatch.status, 400);
    assert.equal(((await nameMismatch.json()) as { error: { code: number } }).error.code, -32020);

    // Percent-encoded resource URI in Mcp-Name succeeds
    const encodedResRead = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`,
        'Content-Type': 'application/json',
        'Mcp-Method': 'resources/read',
        'Mcp-Name': encodeURIComponent('briand://collections'),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'resources/read',
        params: { uri: 'briand://collections' },
      }),
    });
    assert.equal(encodedResRead.status, 200);

    // CORS preflight & Origin validation (allow trusted browser host, reject untrusted origin, allow native without Origin)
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
    const badTokRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer not-a-valid-jwt', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(badTokRes.status, 401);
    assert.match(badTokRes.headers.get('www-authenticate') ?? '', /Bearer error="invalid_token", resource_metadata=/);

    // --- Plan 01: Preview-only cannot publish (compound all-of check returns 403 with both scopes) ---
    const previewTok = await issueToken({ approvedScopes: ['apps:manage', 'memory:read'] });
    const pubDeny = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${previewTok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: 'app_build',
          arguments: {
            request: 'Build a tracker',
            modules: [f.stockBundle.definition.module],
            publish: true,
            idempotencyKey: 'no-publish',
          },
        },
      }),
    });
    assert.equal(pubDeny.status, 403);
    assert.match(pubDeny.headers.get('www-authenticate') ?? '', /scope="apps:manage apps:publish"/);

    // --- Plan 01: Sync-only connection writes ZERO structured capture follow-ups ---
    const syncOnlyTok = await issueToken({
      approvedScopes: ['conversation:sync', 'memory:read'],
      memoryScopes: ['fact', 'session'],
    });
    const jobsBeforeSync = ledger.list(owner).length;
    const syncRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${syncOnlyTok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'conversation_sync',
          arguments: {
            externalId: 'sync-only-thread-1',
            title: 'Sync only thread',
            messages: [{ id: 'm1', role: 'user', content: 'Please add AAPL and MSFT to my watchlist.' }],
          },
        },
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as { result: { structuredContent: { jobId: string } } };
    await until(
      () => ledger.get(owner, syncBody.result.structuredContent.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, syncBody.result.structuredContent.jobId)),
    );
    const newCaptureJobs = ledger
      .list(owner)
      .slice(0, ledger.list(owner).length - jobsBeforeSync)
      .filter(j => j.kind === 'capture.records');
    assert.equal(newCaptureJobs.length, 0, 'sync-only connection spawns zero capture.records follow-up jobs');

    // --- Plan 04: Pure read miss for read-only caller omits module_install & creates zero jobs ---
    const readOnlyTok = await issueToken({ approvedScopes: ['module:read', 'memory:read'] });
    const jobsBeforeRead = ledger.list(owner).length;
    const missRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${readOnlyTok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'record_search', arguments: { protocol: f.stockBundle.definition.module, path: 'watchlist' } },
      }),
    });
    assert.equal(missRes.status, 200);
    const miss = ((await missRes.json()) as { result: { structuredContent: Record<string, unknown> } }).result
      .structuredContent;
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
    // Revoke the single module without bumping grantGeneration
    const revokedMod = issuer.connectController.revokeConnectorModule(
      owner,
      writerEntry.entryId,
      f.stockBundle.definition.module,
    )!;
    assert.equal(revokedMod.grantGeneration, writerEntry.grantGeneration);
    const prepAfterRevoke = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${writerTok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'record_prepare',
          arguments: {
            protocol: f.stockBundle.definition.module,
            path: 'watchlist',
            data: { name: 'Blocked after module revoke' },
            sourceText: 'Save watchlist Blocked after module revoke.',
            idempotencyKey: 'blocked-after-single-revoke',
          },
        },
      }),
    });
    assert.equal(prepAfterRevoke.status, 200);
    const prepJobId = ((await prepAfterRevoke.json()) as { result: { structuredContent: { jobId: string } } }).result
      .structuredContent.jobId;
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
    const missingKeyInstall = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${writerTok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: { name: 'module_install', arguments: { protocol: f.stockBundle.definition.module, access: 'read' } },
      }),
    });
    assert.equal(missingKeyInstall.status, 200);
    assert.equal(((await missingKeyInstall.json()) as { result: { isError: boolean } }).result.isError, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await runner.close();
    app.locals.closeInference();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Plan 04: canonical payload digest detects changed text, appended items, shorter batches & ignores key order (memory + SQLite)', async () => {
  const store = new InMemoryMcpStore();
  const entry = {
    entryId: 'conn-idem',
    ownerDid: 'did:dht:owner-idem',
    parentSpiffeId: 'spiffe://enbox.id/owner/hash/coordinator',
    spiffeId: 'spiffe://enbox.id/owner/hash/connector/idem-client',
    clientId: 'idem-client',
    displayName: 'Idem Client',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['fact', 'preference', 'decision', 'constraint'] as const,
    grantedScopes: ['memory:read', 'memory:propose'],
    allowedCapabilities: ['inference', 'validator'] as const,
    fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] as const },
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const mcp = new MemoryMcpServer({
    ownerDid: entry.ownerDid,
    connectorEntry: entry as any,
    store,
  });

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
  assert.equal(store.memories.length, 2);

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
  assert.equal(store.memories.length, 2, 'zero additional records mutated on conflicting batch replays');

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
});
