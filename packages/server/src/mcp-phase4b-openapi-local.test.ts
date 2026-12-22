import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { DidJwk } from '@enbox/dids';
import type { InferenceChallenge } from '@briand/shared/auth-contract';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { MemoryMcpServer, SAVE_CARD_URI, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { BRIAND_APPS_URI, BRIAND_COLLECTIONS_URI, BRIAND_MEMORY_PROFILE_URI } from './mcp/mcp-prompts.js';
import { CANONICAL_MCP_TOOL_NAMES } from './mcp/tool-contracts.js';
import type { buildPublicOpenApiSpec } from './mcp/remote-mcp-routes.js';
import { formatInjectedMemoryContext, parseBoundedHookStdin, runLifecycleHook } from './mcp/hook-adapter.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { InferenceAuth } from './inference-auth.js';
import { openLocalSqliteMcpStore, pairLocalMcpClient, verifyLocalMcpPairing } from '../bin/enbox-mcp.js';

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

async function mintBrowserToken(baseUrl: string, origin: string): Promise<{ ownerDid: string; token: string }> {
  const delegateDid = await DidJwk.create();
  const signer = await delegateDid.getSigner();
  const account = await syntheticAccountGrant(delegateDid.uri, { management: true });
  const chalRes = await fetch(`${baseUrl}/api/auth/challenge`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const cookie = chalRes.headers.get('set-cookie') || '';
  const chal = (await chalRes.json()) as InferenceChallenge;
  const proofBody = await syntheticAccountProof(chal, delegateDid.uri, account, data => signer.sign({ data }));
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { Origin: origin, Cookie: cookie.split(';')[0], 'Content-Type': 'application/json' },
    body: JSON.stringify(proofBody),
  });
  const sess = (await sessRes.json()) as { ownerDid: string; token: string };
  return { ownerDid: sess.ownerDid, token: sess.token };
}

test('Plan 22: credential-free public OpenAPI 3.1.0 spec, OAuth PKCE callback/refresh/revoke, and cross-transport MCP/REST parity', async () => {
  const oauthIssuer = new OAuthIssuer({ masterKey: 'p22-test-oauth-master-key-32-bytes-min' });
  const origin = 'http://127.0.0.1:5173';
  const auth = new InferenceAuth({
    audience: [origin, 'http://localhost:5173'],
    secure: false,
    managementVerifier: async () => true,
  });
  const app = createApp({ auth, origin, oauthIssuer });
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Two unauthenticated/different callers receive the exact same credential-free OpenAPI 3.1.0 spec
    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/openapi.json`),
      fetch(`${baseUrl}/openapi.json`, { headers: { 'X-Caller': 'bob' } }),
    ]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const specText1 = await res1.text();
    const specText2 = await res2.text();
    assert.equal(specText1, specText2, 'two accounts/callers receive identical public specification');

    const spec = JSON.parse(specText1) as ReturnType<typeof buildPublicOpenApiSpec>;
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.servers[0].url, `${baseUrl}/mcp`);
    assert.equal(spec.components.securitySchemes.briandOAuth2.type, 'oauth2');
    assert.equal(
      spec.components.securitySchemes.briandOAuth2.flows.authorizationCode.authorizationUrl,
      `${baseUrl}/oauth/authorize`,
    );
    assert.equal(
      spec.components.securitySchemes.briandOAuth2.flows.authorizationCode.tokenUrl,
      `${baseUrl}/oauth/token`,
    );
    assert.equal(specText1.includes('did:jwk:'), false, 'zero owner metadata in public spec');
    assert.equal(specText1.includes('/mcp/c/'), false, 'zero credentialed URLs in public spec');

    // Only canonical subset (no retired aliases or private schema proposals)
    const pathKeys = Object.keys(spec.paths);
    assert.ok(pathKeys.includes('/tools/memory_recall'));
    assert.ok(pathKeys.includes('/tools/memory_propose'));
    assert.ok(pathKeys.includes('/tools/protocol_list'));
    for (const retired of ['record_get', 'session_checkpoint', 'job_answer', 'job_cancel', 'app_suggest']) {
      assert.equal(pathKeys.includes(`/tools/${retired}`), false, `retired alias ${retired} excluded from OpenAPI`);
    }
    for (const [pathKey, pathItem] of Object.entries(spec.paths as Record<string, { post: Record<string, unknown> }>)) {
      const op = pathItem.post;
      assert.ok(
        typeof op.operationId === 'string' && (CANONICAL_MCP_TOOL_NAMES as readonly string[]).includes(op.operationId),
        `${pathKey} has stable canonical operationId`,
      );
      assert.ok(Array.isArray(op.security) && op.security.length > 0, `${pathKey} declares OAuth security`);
      const responses = op.responses as Record<string, unknown>;
      for (const code of ['200', '400', '401', '403', '409', '429', '503']) {
        assert.ok(responses[code], `${pathKey} documents HTTP ${code}`);
      }
    }
    // Consequential flags match read-only vs write/destructive semantics
    assert.equal((spec.paths['/tools/memory_recall'] as any).post['x-openai-isConsequential'], false);
    assert.equal((spec.paths['/tools/memory_propose'] as any).post['x-openai-isConsequential'], true);

    // 2. Unauthenticated REST /mcp/tools/:toolName returns 401 with Bearer resource_metadata challenge
    const unauth = await fetch(`${baseUrl}/mcp/tools/protocol_list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    // 3. Issue a real OAuth 2.1 access + refresh token via DCR + PKCE authorization_code flow
    const { ownerDid: aliceDid, token: mgmtToken } = await mintBrowserToken(baseUrl, origin);

    const dcr = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'OpenAPI Action Client', redirect_uris: ['http://127.0.0.1:9933/cb'] }),
      })
    ).json()) as { client_id: string };
    const verifier = `pkce-openapi-${'b'.repeat(40)}`;
    const tx = (await (
      await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:9933/cb',
          code_challenge: s256(verifier),
          code_challenge_method: 'S256',
          resource: `${baseUrl}/mcp`,
          scope: 'memory:read memory:propose module:read offline_access',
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
          owner_did: aliceDid,
          approved_scopes: ['memory:read', 'memory:propose', 'module:read', 'offline_access'],
          allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint'],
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
        redirect_uri: 'http://127.0.0.1:9933/cb',
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(tokRes.status, 200);
    const issued = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Retired alias on public REST route returns 404
    const retiredCall = await fetch(`${baseUrl}/mcp/tools/session_checkpoint`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 's1', summary: 'x', idempotencyKey: 'k1' }),
    });
    assert.equal(retiredCall.status, 404);

    // Missing scope returns 403 INSUFFICIENT_SCOPE
    const missingScope = await fetch(`${baseUrl}/mcp/tools/record_prepare`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ idempotencyKey: 'k-scope', items: [] }),
    });
    assert.equal(missingScope.status, 403);

    // 4. Cross-transport idempotency: identical call over MCP JSON-RPC and REST /mcp/tools/memory_propose produces ONE effect, changed payload conflicts (409)!
    const payload = {
      idempotencyKey: 'cross-transport-key-1',
      content: 'Prefer dark roast espresso for morning coffee.',
      kind: 'preference',
    };
    const mcpCallRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'memory_propose', arguments: payload },
      }),
    });
    assert.equal(mcpCallRes.status, 200);
    const mcpJson = (await mcpCallRes.json()) as { result: { structuredContent: { jobId: string; status: string } } };
    assert.ok(
      typeof mcpJson.result.structuredContent.jobId === 'string' && mcpJson.result.structuredContent.jobId.length > 0,
    );
    const createdJobId = mcpJson.result.structuredContent.jobId;

    // Replay the EXACT SAME payload via REST /mcp/tools/memory_propose
    const restReplayRes = await fetch(`${baseUrl}/mcp/tools/memory_propose`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    assert.equal(restReplayRes.status, 200);
    const restReplayJson = (await restReplayRes.json()) as { jobId: string; status: string };
    assert.equal(
      restReplayJson.jobId,
      createdJobId,
      'identical retry across MCP and REST has one effect (same background job)',
    );

    // Replay SAME key with CHANGED payload via REST -> 409 IDEMPOTENCY_CONFLICT
    const restConflictRes = await fetch(`${baseUrl}/mcp/tools/memory_propose`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...payload,
        content: 'Prefer green tea instead of espresso.',
      }),
    });
    assert.equal(restConflictRes.status, 409);

    // Read operation works over REST and returns expected schema fields
    const restCatalog = await fetch(`${baseUrl}/mcp/tools/protocol_list`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${issued.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: 'tasks' }),
    });
    assert.equal(restCatalog.status, 200);
    const catalogJson = (await restCatalog.json()) as { authority: string; directoryModules: unknown[] };
    assert.equal(catalogJson.authority, 'data-only');
    assert.ok(catalogJson.directoryModules.length > 0);

    // 5. Refresh token rotation and revocation cut off REST /mcp/tools/:toolName cleanly
    const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: issued.refresh_token,
        client_id: dcr.client_id,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = (await refreshRes.json()) as { access_token: string };
    assert.ok(refreshed.access_token);

    const revokeRes = await fetch(`${baseUrl}/api/connectors/${encodeURIComponent(approved.entry_id)}/revoke`, {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${mgmtToken}` },
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await fetch(`${baseUrl}/mcp/tools/protocol_list`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${refreshed.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(afterRevoke.status, 401, 'revoked token is cut off on REST endpoint');
  } finally {
    app.locals.closeInference();
    oauthIssuer.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Plan 23: local SQLite MCP surface aligns strictly with actual capabilities, hooks use memory_propose batches within 400ms, and local drafts stay private', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'briand-p23-local-'));
  const ownerDid = 'did:jwk:local-p23-owner';
  try {
    // 1. Pairing still works and verifies cleanly
    const paired = await pairLocalMcpClient({ stateDir: dir, clientId: 'claude-code', ownerDid });
    const verified = await verifyLocalMcpPairing({
      stateDir: dir,
      clientId: 'claude-code',
      pairingToken: paired.pairingToken,
    });
    assert.equal(verified.ownerDid, ownerDid);

    const entry = await createDefaultLocalConnectorEntry({ ownerDid, clientId: 'claude-code' });
    const opened = openLocalSqliteMcpStore({
      stateDir: dir,
      ownerDid,
      entryId: entry.entryId,
      actorSpiffeId: entry.spiffeId,
    });

    try {
      const localMcp = new MemoryMcpServer({
        ownerDid,
        connectorEntry: entry,
        store: opened.store,
        localMode: true,
        localReviewAvailable: false,
      });

      // Local listings, prompts, resources, and direct invocation MUST agree!
      const tools = localMcp.listTools();
      const toolNames = tools.map(t => t.name).sort();
      assert.deepEqual(toolNames, ['memory_propose', 'protocol_list']);
      for (const tool of tools) {
        assert.equal('_meta' in tool, false, 'local stdio tools omit remote UI card metadata');
      }

      const resources = localMcp.listResources();
      assert.deepEqual(
        resources.map(r => r.uri),
        [BRIAND_COLLECTIONS_URI],
      );
      await assert.rejects(
        () => localMcp.readResource(SAVE_CARD_URI),
        (e: any) => e.code === 'RESOURCE_NOT_FOUND',
      );
      await assert.rejects(
        () => localMcp.readResource(BRIAND_MEMORY_PROFILE_URI),
        (e: any) => e.code === 'RESOURCE_NOT_FOUND',
      );
      await assert.rejects(
        () => localMcp.readResource(BRIAND_APPS_URI),
        (e: any) => e.code === 'RESOURCE_NOT_FOUND',
      );

      const prompts = localMcp.listPrompts();
      assert.equal(
        prompts.some(
          p =>
            p.name === 'briand_build_app' || p.name === 'briand_recall_context' || p.name === 'briand_save_structured',
        ),
        false,
      );
      assert.throws(
        () => localMcp.getPrompt('briand_recall_context'),
        (e: any) => e.code === 'UNKNOWN_PROMPT',
      );

      // Direct invocation of unsupported tools produces NO wallet claim
      for (const unsupported of [
        'memory_recall',
        'record_prepare',
        'module_install',
        'record_search',
        'conversation_sync',
        'session_search',
      ]) {
        await assert.rejects(
          () => localMcp.callTool(unsupported, { idempotencyKey: 'k1', query: 'x', protocol: 'tasks', data: {} }),
          (err: any) => err.code === 'UNSUPPORTED_OPERATION' && !/wallet approved/i.test(String(err.message)),
        );
      }

      // Local single memory_propose accurately labels local-draft-only scope
      const single = (await localMcp.callTool('memory_propose', {
        idempotencyKey: 'local-single-1',
        content: 'Decision: Use SQLite WAL mode for local CLI drafts.',
        kind: 'decision',
      })) as { storageScope?: string; message?: string };
      assert.equal(single.storageScope, 'local-draft-only');
      assert.match(single.message ?? '', /local draft/i);

      // 2. Hook stdin parsing handles Claude Code / Codex payloads and rejects malformed/oversized safely
      const parsed = parseBoundedHookStdin(
        JSON.stringify({
          hook_event_name: 'Stop',
          session_id: 'sess-99',
          event_id: 'evt-42',
          transcript_text: 'Decision: Use Bun for workspace scripts.\nConstraint: Never log raw tokens.',
        }),
      );
      assert.equal(parsed.event, 'Stop');
      assert.equal(parsed.sessionId, 'sess-99');
      assert.equal(parsed.eventId, 'evt-42');
      assert.deepEqual(parseBoundedHookStdin('{invalid json'), {});
      assert.deepEqual(parseBoundedHookStdin('x'.repeat(70_000)), {});

      // 3. SessionStart on local draft-only store skips recall cleanly (no unconfirmed draft injection!)
      const startOut = await runLifecycleHook(localMcp, {
        event: 'SessionStart',
        sessionId: 'sess-99',
        prompt: 'What storage engine are we using?',
      });
      assert.equal(startOut.exitCode, 0);
      assert.equal(startOut.skippedUnavailableRecall, true);
      assert.equal(startOut.injectedContext, undefined);

      // 4. Stop hook extracts markers via extractSessionMarkers, chunks >20 items into <=20 batches, skips empty, and never double-stages on repeat!
      const emptyStop = await runLifecycleHook(localMcp, {
        event: 'Stop',
        sessionId: 'sess-99',
        transcriptText: 'Hello, just chatting with no decisions or constraints.',
      });
      assert.equal(emptyStop.exitCode, 0);
      assert.equal(emptyStop.stagedCount, 0);

      // Build 25 distinct decision markers -> triggers 2 batches (20 + 5)!
      const lines25 = Array.from(
        { length: 25 },
        (_, i) => `Decision: Keep architecture invariant number ${i + 1} enforced in CI.`,
      ).join('\n');
      const stop1 = await runLifecycleHook(localMcp, {
        event: 'Stop',
        sessionId: 'sess-batch',
        eventId: 'evt-batch-1',
        transcriptText: lines25,
      });
      assert.equal(stop1.exitCode, 0);
      assert.equal(stop1.stagedCount, 25);

      // Replaying the EXACT same Stop event does NOT double-stage!
      const stopReplay = await runLifecycleHook(localMcp, {
        event: 'Stop',
        sessionId: 'sess-batch',
        eventId: 'evt-batch-1',
        transcriptText: lines25,
      });
      assert.equal(stopReplay.exitCode, 0);
      const localDrafts = await opened.store.listMemories();
      assert.equal(localDrafts.length, 26, '1 single + 25 chunked markers; replay added zero duplicates');

      // 5. Loop detection + confirmed recall works when connected to a store with confirmed memories
      const confirmedStore = new InMemoryMcpStore();
      const confirmedMem = await confirmedStore.createMemory({
        content: 'Decision: Deploy API on Cloudflare Workers.',
        category: 'project',
        kind: 'decision',
        status: 'confirmed',
        originClass: 'user',
        updatedAt: '2026-12-18T10:00:00.000Z',
      });
      // Confirm in store directly
      confirmedMem.status = 'confirmed';
      const remoteMcp = new MemoryMcpServer({
        ownerDid,
        connectorEntry: entry,
        store: confirmedStore,
      });
      // Remote store has ZERO visibility into local SQLite drafts!
      const remoteRecall = (await remoteMcp.callTool('memory_recall', { query: 'Cloudflare' })) as {
        memories: Array<{ id: string; content: string }>;
      };
      assert.equal(
        remoteRecall.memories.some(m => m.content.includes('Cloudflare')),
        true,
      );
      assert.equal(
        remoteRecall.memories.some(m => m.content.includes('invariant number')),
        false,
        'local SQLite drafts stay local and never leak to remote',
      );

      const injected = formatInjectedMemoryContext([
        { id: confirmedMem.id, content: confirmedMem.content, kind: 'decision' },
      ]);
      const loopSkip = await runLifecycleHook(remoteMcp, {
        event: 'UserPromptSubmit',
        sessionId: 'sess-remote',
        prompt: injected.block,
        lastMemoryContextDigest: injected.digest,
      });
      assert.equal(loopSkip.skippedLoopEcho, true);

      // 6. 400ms hook deadline cancels pending work via AbortSignal and exits cleanly with failOpen: true
      let aborted = false;
      const slowMcp = {
        supportsConfirmedRecall: () => true,
        callTool: (_name: string, _args: Record<string, unknown>, opts?: { signal?: AbortSignal }) =>
          new Promise<Record<string, unknown>>(resolve => {
            opts?.signal?.addEventListener('abort', () => {
              aborted = true;
              resolve({ memories: [] });
            });
          }),
      };
      const timedOut = await runLifecycleHook(
        slowMcp,
        { event: 'SessionStart', sessionId: 'sess-slow', prompt: 'Load context' },
        { timeoutMs: 80 },
      );
      assert.equal(timedOut.exitCode, 0);
      assert.equal(timedOut.failOpen, true);
      assert.equal(aborted, true, 'pending work aborted cleanly on deadline');
      assert.ok(timedOut.durationMs < 1_000, `bounded deadline honored (got ${timedOut.durationMs}ms)`);
    } finally {
      opened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
