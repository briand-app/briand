import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestAppServer, mintBrowserToken, pkceChallenge } from './test-support/http-test-harness.js';
import { CANONICAL_MCP_TOOL_NAMES } from './mcp/tool-contracts.js';
import type { buildPublicOpenApiSpec } from './mcp/remote-mcp-routes.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

test('Plan 22: credential-free public OpenAPI 3.1.0 spec, OAuth PKCE callback/refresh/revoke, and cross-transport MCP/REST parity', async () => {
  const oauthIssuer = new OAuthIssuer({ masterKey: 'p22-test-oauth-master-key-32-bytes-min' });
  const origin = 'http://127.0.0.1:5173';
  const { baseUrl, close: closeServer } = await createTestAppServer({
    origin,
    audience: [origin, 'http://localhost:5173'],
    secure: false,
    managementVerifier: async () => true,
    oauthIssuer,
  });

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
    const { ownerDid: aliceDid, token: mgmtToken } = await mintBrowserToken(baseUrl, { origin });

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
          code_challenge: pkceChallenge(verifier),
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
    await closeServer();
    oauthIssuer.close();
  }
});
