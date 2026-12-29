import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { mintBrowserToken } from './test-support/http-test-harness.js';
import {
  approveWalletConnectRelay,
  createWalletIdentityHarness,
  DEFAULT_TEST_MASTER_KEY,
  DEFAULT_TEST_ORIGIN,
  exchangeOAuthToken,
  registerTestDcrClient,
  startAuthorizeTx,
  startMcpHttpTestServer,
} from './test-support/mcp-http-harness.js';
import { matchesRegisteredRedirectUri, WalletConnectController } from './wallet-oauth/connect-controller.js';
import { OAuthKeyManager } from './wallet-oauth/issuer/keys.js';
import { OAuthIssuerStorage } from './wallet-oauth/issuer/storage.js';
import type { OAuthIssuerOptions } from './wallet-oauth/oidc-issuer.js';
import { HkdfSqliteWorkloadSealer } from './wallet-oauth/workload-sealer.js';

const MOCK_CIMD_OPTIONS: Pick<OAuthIssuerOptions, 'lookupImpl' | 'fetchImpl'> = {
  lookupImpl: async (hostname: string) => {
    if (hostname === 'internal.corp' || hostname === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    if (hostname === 'ipv6-mapped.internal') return [{ address: '::ffff:127.0.0.1', family: 6 }];
    if (hostname === 'metadata.aws.internal') return [{ address: '169.254.169.254', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  },
  fetchImpl: async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'https://claude.ai/.well-known/oauth-client.json') {
      return new Response(
        JSON.stringify({
          client_id: 'https://claude.ai/.well-known/oauth-client.json',
          client_name: 'Claude',
          redirect_uris: ['https://claude.ai/oauth/callback'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://redirect.example.com/.well-known/oauth-client.json') {
      return new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/secret' } });
    }
    return new Response('Not found', { status: 404 });
  },
};

test('OAuth 2.1 + S256 PKCE + CIMD + browser wallet authorization & immediate revocation (AE8)', async () => {
  const wallet = await createWalletIdentityHarness();
  const srv = await startMcpHttpTestServer({
    audience: [DEFAULT_TEST_ORIGIN, 'http://localhost:5173'],
    didResolver: wallet.harness.agent.did,
    dwnRpcClient: wallet.rpc,
    ...MOCK_CIMD_OPTIONS,
  });
  try {
    const { ownerDid, token: browserToken } = await mintBrowserToken(srv.baseUrl, { owner: wallet.identity.did });
    assert.equal(ownerDid, wallet.ownerDid);

    // 1. Protected resource & OIDC discovery metadata
    const wellKnown = (await (await fetch(`${srv.baseUrl}/.well-known/oauth-protected-resource`)).json()) as {
      resource: string;
    };
    assert.equal(wellKnown.resource, `${srv.baseUrl}/mcp`);
    const oidc = (await (await fetch(`${srv.baseUrl}/.well-known/openid-configuration`)).json()) as {
      jwks_uri: string;
      revocation_endpoint: string;
    };
    assert.equal(oidc.jwks_uri, `${srv.baseUrl}/oauth/jwks`);
    assert.equal(oidc.revocation_endpoint, `${srv.baseUrl}/oauth/revoke`);

    // 2. Register verified CIMD client & verify retired programmatic PIN endpoints return 404
    const regRes = await fetch(`${srv.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ metadata_url: 'https://claude.ai/.well-known/oauth-client.json' }),
    });
    assert.equal(regRes.status, 201);
    const reg = (await regRes.json()) as { client_id: string; verified_origin: string; registration_kind: string };
    assert.equal(reg.verified_origin, 'https://claude.ai');
    assert.equal(reg.registration_kind, 'cimd');
    assert.match(reg.client_id, /^[a-z0-9][a-z0-9._-]{0,63}$/);

    assert.equal(
      (
        await fetch(`${srv.baseUrl}/oauth/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_id: 'https://claude.ai/.well-known/oauth-client.json' }),
        })
      ).status,
      404,
    );
    const retiredChallenge = await fetch(`${srv.baseUrl}/oauth/authorize/wtx_none/challenge`);
    assert.ok(
      retiredChallenge.status === 404 || !/application\/json/i.test(retiredChallenge.headers.get('content-type') || ''),
    );
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/oauth/authorize/wtx_none/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      404,
    );

    // 3. Complete browser OAuth 2.1 + S256 PKCE via @enbox/connect relay
    const flow = await srv.enrollOAuthClient({
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: 'https://claude.ai/.well-known/oauth-client.json',
      redirectUri: 'https://claude.ai/oauth/callback',
      approvedScopes: [
        'memory:read',
        'memory:propose',
        'module:read',
        'module:prepare',
        'session:read',
        'offline_access',
      ],
      memoryScopes: ['fact', 'preference', 'decision', 'constraint', 'session'],
      state: 'xyz-state',
    });
    assert.ok(flow.access_token);

    // 4. Call /mcp tools: memory_recall, unknown protocol error, and memory_propose queueing durable job
    const recall = await srv.callTool(flow.access_token, 'memory_recall', { query: 'lockfiles' }, { id: 1 });
    assert.equal(recall.status, 200);
    assert.equal(recall.body.result?.isError, undefined);
    assert.equal(recall.body.result?.structuredContent?.authority, 'data-only');
    assert.deepEqual(recall.body.result?.structuredContent?.memories, []);

    const badMod = await srv.callTool(
      flow.access_token,
      'record_search',
      { protocol: 'https://enbox.id/protocols/home-inventory/v1', path: 'appliance', query: 'Miele' },
      { id: 2 },
    );
    assert.equal(badMod.body.result?.isError, true);
    assert.equal(badMod.body.result?.structuredContent?.error, 'DIRECTORY_MODULE_REQUIRED');

    const prop = await srv.callTool(
      flow.access_token,
      'memory_propose',
      {
        content: 'Prefer Playwright locators by role over CSS selectors.',
        kind: 'preference',
        idempotencyKey: 'remote-prop-1',
      },
      { id: 3 },
    );
    const proposedJobId = String(prop.body.result?.structuredContent?.jobId);
    assert.equal(prop.body.result?.structuredContent?.status, 'queued');
    assert.match(proposedJobId, /^job-/);

    // 5. Connector metadata stays separate from durable background jobs; revoke immediately invalidates JWT & wipes delegate
    const authHeaders = { Origin: DEFAULT_TEST_ORIGIN, Authorization: `Bearer ${browserToken}` };
    const listed = (await (await fetch(`${srv.baseUrl}/api/connectors`, { headers: authHeaders })).json()) as {
      connectors: Array<{ verifiedOrigin?: string }>;
      unreviewedProposals?: unknown;
      serverProposals?: unknown;
    };
    assert.equal(listed.connectors.length, 1);
    assert.equal(listed.connectors[0]!.verifiedOrigin, 'https://claude.ai');
    assert.equal(listed.unreviewedProposals, undefined);
    assert.equal(listed.serverProposals, undefined);

    const jobs = (await (await fetch(`${srv.baseUrl}/api/background/jobs`, { headers: authHeaders })).json()) as {
      jobs: Array<{ id: string; kind: string; origin: { channel: string } }>;
    };
    const proposalJob = jobs.jobs.find(j => j.id === proposedJobId);
    assert.equal(proposalJob?.kind, 'memory.propose');
    assert.equal(proposalJob?.origin.channel, 'mcp');

    const revokeRes = await fetch(`${srv.baseUrl}/api/connectors/${flow.entryId}/revoke`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    const revoked = (await revokeRes.json()) as { connector: { grantGeneration: number; revokedAt: string } };
    assert.equal(revoked.connector.grantGeneration, 2);
    assert.ok(revoked.connector.revokedAt);
    assert.equal(srv.issuer.sealer.hasDelegate(ownerDid, flow.entryId, 1), false);
    assert.equal(
      (await srv.callTool(flow.access_token, 'memory_recall', { query: 'lockfiles' }, { id: 4 })).status,
      401,
    );
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('Spoofing, SSRF, concurrent single-winner authorization_code & refresh_token replay defenses', async () => {
  const wallet = await createWalletIdentityHarness();
  const srv = await startMcpHttpTestServer({
    audience: [DEFAULT_TEST_ORIGIN, 'http://localhost:5173'],
    didResolver: wallet.harness.agent.did,
    dwnRpcClient: wallet.rpc,
    ...MOCK_CIMD_OPTIONS,
  });
  try {
    const resource = `${srv.baseUrl}/mcp`;
    const redirectUri = 'http://localhost:8999/callback';
    const postReg = (body: unknown, extraHeaders?: Record<string, string>) =>
      fetch(`${srv.baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
      });
    const postToken = (body: Record<string, unknown>) =>
      exchangeOAuthToken<{ access_token: string; refresh_token: string }>(srv.baseUrl, { resource, ...body });

    // 1. Discovery CORS + open DCR (optional client_name, IPv6/native URIs, bad schemes/fragments/userinfo, spoofing)
    const asMetaRes = await fetch(`${srv.baseUrl}/.well-known/oauth-authorization-server`, {
      headers: { Origin: 'https://inspector.modelcontextprotocol.io' },
    });
    assert.equal(asMetaRes.headers.get('access-control-allow-origin'), '*');
    const asMeta = (await asMetaRes.json()) as { scopes_supported?: string[] };
    assert.ok(asMeta.scopes_supported?.includes('memory:read') && asMeta.scopes_supported?.includes('apps:manage'));

    const minDcrRes = await postReg(
      {
        redirect_uris: [
          'http://[::1]:4321/cb',
          'http://127.0.0.1:4321/cb',
          'cursor://anysphere.cursor-deeplink/callback',
        ],
      },
      { Origin: 'https://inspector.modelcontextprotocol.io' },
    );
    assert.deepEqual([minDcrRes.status, minDcrRes.headers.get('access-control-allow-origin')], [201, '*']);
    const minDcr = (await minDcrRes.json()) as {
      client_id: string;
      client_name: string;
      token_endpoint_auth_method: string;
      grant_types: string[];
    };
    assert.deepEqual(
      [minDcr.client_name, minDcr.token_endpoint_auth_method, minDcr.grant_types],
      ['MCP Client', 'none', ['authorization_code', 'refresh_token']],
    );

    // matchesRegisteredRedirectUri & DCR/CIMD reject bad schemes, #fragments, userinfo, and mismatched query
    assert.equal(
      matchesRegisteredRedirectUri(['http://127.0.0.1:4321/cb?mode=a'], 'http://127.0.0.1:59999/cb?mode=a'),
      true,
    );
    for (const badTarget of [
      'http://127.0.0.1:59999/cb?injected=1',
      'http://127.0.0.1:4321/cb#frag',
      'http://user:pass@127.0.0.1:4321/cb',
    ]) {
      assert.equal(matchesRegisteredRedirectUri(['http://127.0.0.1:4321/cb'], badTarget), false);
    }
    for (const badUri of [
      'javascript:alert(1)',
      'https://app.example/cb#frag',
      'http://127.0.0.1:4321/cb#frag',
      'cursor://callback#frag',
      'https://user:pass@app.example/cb',
      'http://user@127.0.0.1:4321/cb',
    ]) {
      assert.equal((await postReg({ redirect_uris: [badUri] })).status, 400, `DCR rejects ${badUri}`);
    }
    const cimdDb = new DatabaseSync(':memory:');
    const badCimd = new WalletConnectController({
      db: cimdDb,
      sealer: srv.issuer.sealer,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async url =>
        new Response(
          JSON.stringify({
            client_id: String(url),
            client_name: 'Bad CIMD',
            redirect_uris: [
              String(url).includes('frag') ? 'https://cimd.example/cb#secret' : 'https://u:p@cimd.example/cb',
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await assert.rejects(() => badCimd.registerCimdClient('https://cimd.example/frag.json'), /fragment|credentials/i);
    await assert.rejects(
      () => badCimd.registerCimdClient('https://cimd.example/userinfo.json'),
      /fragment|credentials/i,
    );
    cimdDb.close();

    // /oauth/authorize rejects unsupported scope, mismatched resource, and non-RFC-7636 code_challenge; allows dynamic loopback port + /mcp/
    const badScope = await startAuthorizeTx(srv.baseUrl, {
      clientId: minDcr.client_id,
      redirectUri: 'http://127.0.0.1:4321/cb',
      scope: 'memory:read evil:admin',
      expectedStatus: 400,
    });
    assert.match(badScope.res.headers.get('content-type') || '', /text\/html/);
    const badResource = await startAuthorizeTx(srv.baseUrl, {
      clientId: minDcr.client_id,
      redirectUri: 'http://127.0.0.1:4321/cb',
      resource: 'https://evil.example/mcp',
      expectedStatus: 400,
    });
    assert.match(badResource.html, /\/mcp/);
    for (const badChallenge of ['short', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}+`, `${'a'.repeat(42)}=`]) {
      const r = await fetch(
        `${srv.baseUrl}/oauth/authorize?client_id=${encodeURIComponent(minDcr.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/cb')}&response_type=code&code_challenge=${encodeURIComponent(badChallenge)}&code_challenge_method=S256&resource=${encodeURIComponent(resource)}`,
      );
      assert.equal(r.status, 400, `rejects code_challenge ${badChallenge}`);
    }
    const dynAuth = await startAuthorizeTx(srv.baseUrl, {
      clientId: minDcr.client_id,
      redirectUri: 'http://127.0.0.1:59999/cb',
      resource: `${srv.baseUrl}/mcp/`,
    });
    assert.ok(dynAuth.txId && dynAuth.walletUri);

    // /oauth/token requires client_id & redirect_uri, enforces RFC 7636 code_verifier format & exact redirect_uri without burning code
    assert.equal(
      (
        await postToken({
          grant_type: 'authorization_code',
          code: 'x',
          redirect_uri: 'http://127.0.0.1:4321/cb',
          code_verifier: 'v'.repeat(43),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await postToken({
          grant_type: 'authorization_code',
          code: 'x',
          client_id: minDcr.client_id,
          code_verifier: 'v'.repeat(43),
        })
      ).status,
      400,
    );
    const strictFlow = await srv.enrollOAuthClient({
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: minDcr.client_id,
      redirectUri: 'http://127.0.0.1:54321/cb',
      approvedScopes: ['memory:read'],
      skipTokenExchange: true,
    });
    const baseCodeReq = {
      grant_type: 'authorization_code',
      code: strictFlow.code,
      client_id: minDcr.client_id,
      redirect_uri: 'http://127.0.0.1:54321/cb',
      code_verifier: strictFlow.codeVerifier,
    };
    for (const badVerifier of ['', 'too-short-verifier', 'v'.repeat(129), `${'v'.repeat(43)} invalid!`]) {
      assert.equal((await postToken({ ...baseCodeReq, code_verifier: badVerifier })).status, 400);
    }
    for (const wrongRedirect of ['http://127.0.0.1:59999/cb', 'http://127.0.0.1:54321/cb?extra=1']) {
      assert.equal((await postToken({ ...baseCodeReq, redirect_uri: wrongRedirect })).status, 400);
    }
    assert.equal((await postToken(baseCodeReq)).status, 200);

    // Open DCR spoofing "Claude Code" receives unverified registration
    const dcrRes = await postReg({ client_name: 'Claude Code', redirect_uris: [redirectUri] });
    assert.equal(dcrRes.status, 201);
    const dcr = (await dcrRes.json()) as {
      client_id: string;
      verified_origin: string | null;
      registration_kind: string;
    };
    assert.deepEqual([dcr.verified_origin, dcr.registration_kind], [null, 'dcr']);
    assert.match(dcr.client_id, /^dcr-[a-f0-9]{16}$/);

    // 2. CIMD SSRF defenses block private IPv4, IPv6-mapped loopback, AWS metadata, and 302 redirects
    for (const badMetaUrl of [
      'https://internal.corp/.well-known/oauth-client.json',
      'https://ipv6-mapped.internal/.well-known/oauth-client.json',
      'https://metadata.aws.internal/.well-known/oauth-client.json',
      'https://redirect.example.com/.well-known/oauth-client.json',
    ]) {
      assert.equal((await postReg({ metadata_url: badMetaUrl })).status, 400, `SSRF block for ${badMetaUrl}`);
    }

    // 3. Concurrent authorization_code exchange: single winner + replay family revocation
    const codeFlow = await srv.enrollOAuthClient({
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: dcr.client_id,
      redirectUri,
      approvedScopes: ['memory:read', 'offline_access'],
      skipTokenExchange: true,
    });
    const codeRace = await Promise.all(
      Array.from({ length: 8 }, () =>
        postToken({
          grant_type: 'authorization_code',
          code: codeFlow.code,
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_verifier: codeFlow.codeVerifier,
        }),
      ),
    );
    const codeWinners = codeRace.filter(r => r.status === 200);
    assert.equal(codeWinners.length, 1);
    assert.equal(
      (await srv.callTool(codeWinners[0]!.body.access_token, 'memory_recall', { query: 'test' })).status,
      401,
    );

    // 4. Concurrent refresh_token rotation: single winner + durable grant-family tombstone
    const tok1 = await srv.enrollOAuthClient({
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: dcr.client_id,
      redirectUri,
      approvedScopes: ['memory:read', 'offline_access'],
    });
    const rot1 = await postToken({
      grant_type: 'refresh_token',
      refresh_token: tok1.refresh_token,
      client_id: dcr.client_id,
    });
    assert.equal(rot1.status, 200);

    const refreshRace = await Promise.all(
      Array.from({ length: 8 }, () =>
        postToken({ grant_type: 'refresh_token', refresh_token: rot1.body.refresh_token, client_id: dcr.client_id }),
      ),
    );
    const refreshWinners = refreshRace.filter(r => r.status === 200);
    assert.equal(refreshWinners.length, 1);
    const winner = refreshWinners[0]!.body;

    assert.equal(
      (await postToken({ grant_type: 'refresh_token', refresh_token: winner.refresh_token, client_id: dcr.client_id }))
        .status,
      401,
    );
    assert.equal((await srv.callTool(winner.access_token, 'memory_recall', { query: 'test' })).status, 401);
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('Persistent sealed Ed25519 JWKS survives SQLite restart & RFC 7009 /oauth/revoke invalidates access jti and refresh family', async () => {
  const wallet = await createWalletIdentityHarness();
  const srv = await startMcpHttpTestServer({
    dbPath: join(wallet.dir, 'oauth.sqlite'),
    audience: [DEFAULT_TEST_ORIGIN, 'http://localhost:5173'],
    didResolver: wallet.harness.agent.did,
    dwnRpcClient: wallet.rpc,
    ...MOCK_CIMD_OPTIONS,
  });
  try {
    const jwks1 = (await (await fetch(`${srv.baseUrl}/oauth/jwks`)).json()) as {
      keys: Array<{ kid: string; alg: string }>;
    };
    assert.equal(jwks1.keys.length, 1);
    assert.equal(jwks1.keys[0]!.alg, 'EdDSA');
    const kid1 = jwks1.keys[0]!.kid;

    const clientId = await registerTestDcrClient(srv.baseUrl, 'Desktop MCP', 'http://127.0.0.1:9111/cb');
    const flow = await srv.enrollOAuthClient({
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId,
      redirectUri: 'http://127.0.0.1:9111/cb',
      approvedScopes: ['memory:read', 'offline_access'],
    });
    assert.equal(
      (await srv.issuer.verifyAccessToken(flow.access_token!, `${srv.baseUrl}/mcp`)).claims.sub,
      wallet.ownerDid,
    );

    const summary = srv.issuer.connectorSummary(wallet.ownerDid);
    assert.equal(summary.clients.find(c => c.id === clientId)?.active, 1);
    assert.equal(summary.entries.length, 1);
    assert.ok(!JSON.stringify(summary).includes(flow.access_token!));
    assert.equal(summary.entries[0].paused, false);
    assert.ok(srv.issuer.setClientPaused(clientId, true));
    assert.equal(srv.issuer.connectorSummary(wallet.ownerDid).entries[0].paused, true);
    await assert.rejects(() => srv.issuer.verifyAccessToken(flow.access_token!), /paused/);
    assert.ok(srv.issuer.setClientPaused(clientId, false));

    // Cold restart on the same SQLite file preserves sealed Ed25519 JWKS and verifies pre-restart tokens
    await srv.restart();
    const jwks2 = (await (await fetch(`${srv.baseUrl}/oauth/jwks`)).json()) as { keys: Array<{ kid: string }> };
    assert.equal(jwks2.keys[0]!.kid, kid1);
    const verified = await srv.issuer.verifyAccessToken(flow.access_token!);
    assert.ok(verified.claims.jti);

    // RFC 7009 POST /oauth/revoke tombstones access_token jti and refresh_token family
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: flow.access_token, token_type_hint: 'access_token' }),
        })
      ).status,
      200,
    );
    await assert.rejects(() => srv.issuer.verifyAccessToken(flow.access_token!), /revoked/);

    assert.equal(
      (
        await fetch(`${srv.baseUrl}/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: flow.refresh_token, token_type_hint: 'refresh_token' }),
        })
      ).status,
      200,
    );
    await assert.rejects(
      () =>
        srv.issuer.rotateRefreshToken({
          refreshToken: flow.refresh_token!,
          clientId: verified.claims.client_id,
          resource: `${srv.baseUrl}/mcp`,
        }),
      /revoked/,
    );
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('P2 wallet-oauth: verify coalescing, /wallet/connect limits, retired /enroll 404, /verify retry prefill & unit invariants', async () => {
  const wallet = await createWalletIdentityHarness();
  let releaseDid!: () => void;
  let markStarted!: () => void;
  const didGate = new Promise<void>(r => void (releaseDid = r));
  const started = new Promise<void>(r => void (markStarted = r));
  let resolveCount = 0;
  const resolve = async (d: string) => (
    (resolveCount += 1), markStarted(), await didGate, wallet.harness.agent.did.resolve(d)
  );
  const srv = await startMcpHttpTestServer({
    audience: [DEFAULT_TEST_ORIGIN, 'http://localhost:5173'],
    didResolver: { resolve } as never,
    dwnRpcClient: wallet.rpc,
    ...MOCK_CIMD_OPTIONS,
  });
  const post = (p: string, body: string, h: Record<string, string>) =>
    fetch(`${srv.baseUrl}${p}`, { method: 'POST', headers: h, body });

  try {
    // 1. Concurrent verify coalescing
    const wt = srv.issuer.walletTransactions;
    const tx = await wt.beginConnectTransaction({ transportBaseUrl: srv.baseUrl });
    await approveWalletConnectRelay(tx.connectUri, wallet.harness, wallet.ownerDid);
    const runVerify = () => wt.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    const p1 = runVerify();
    await started;
    const ps = [p1, runVerify(), runVerify(), runVerify()];
    releaseDid();
    assert.ok((await Promise.all(ps)).every(r => r.ownerDid === wallet.ownerDid) && resolveCount <= 2);
    assert.equal(wt.getTransactionStatus(tx.transactionId).attemptsUsed, 1);

    // 2. /wallet/connect payload & content-type limits + retired /enroll* 404
    const jsonH = { 'Content-Type': 'application/json' };
    const big = await post(
      '/wallet/connect/handshake',
      JSON.stringify({ state: 'a'.repeat(32), pad: 'x'.repeat(5120) }),
      jsonH,
    );
    assert.equal(big.status, 413);
    assert.match(((await big.json()) as { error_description: string }).error_description, /4 KiB limit/);
    assert.equal(
      (await post('/wallet/connect/handshake', '{}', { 'Content-Type': 'application/json; charset=iso-8859-1' }))
        .status,
      415,
    );
    assert.equal((await post('/wallet/connect/callback', '{}', jsonH)).status, 415);

    const ownerA = await mintBrowserToken(srv.baseUrl);
    const hA = { ...jsonH, Origin: DEFAULT_TEST_ORIGIN, Authorization: `Bearer ${ownerA.token}` };
    for (const retiredPath of [
      '/api/connectors/enroll',
      '/api/connectors/enroll/start',
      '/api/connectors/enroll/verify',
    ]) {
      assert.equal((await post(retiredPath, '{}', hA)).status, 404);
    }

    // 3. /verify retry preserves user-edited upgrade prefill checkboxes on 409
    const redirectUri = 'http://127.0.0.1:9876/cb';
    const client = srv.grants.registerDcrClient({ client_name: 'Retry Tool', redirect_uris: [redirectUri] });
    await srv.grants.upsertConnectorEntry({
      ownerDid: ownerA.ownerDid,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'decision'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const authTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'memory:read module:read apps:manage',
      headers: { Authorization: `Bearer ${ownerA.token}` },
    });
    const retryRes = await authTx.postVerify(
      { consent_submitted: '1', approved_scopes: ['memory:read', 'apps:manage'], allowed_memory_scopes: 'decision' },
      { headers: { Authorization: `Bearer ${ownerA.token}` } },
    );
    assert.equal(retryRes.status, 409);
    const rHtml = await retryRes.text();
    for (const re of [
      /Update Retry Tool access/,
      /consent_mode" value="upgrade_prefilled"/,
      /value="apps:manage"[^>]*checked/,
      /value="decision"[^>]*checked/,
    ]) {
      assert.match(rHtml, re);
    }
    for (const re of [/value="module:read"[^>]*checked/, /value="fact"[^>]*checked/]) assert.doesNotMatch(rHtml, re);

    // 4. Storage tombstone pruning, OAuthKeyManager transient seal retry, and revokeConnectorModule
    const nowMs = Date.now();
    const tasksUri = PROTOCOL_CATALOG.find(item => item.id === 'tasks')!.definition.module;
    const storage = new OAuthIssuerStorage({ db: srv.issuer.db, ownsDb: false });
    const ago = (d: number) => new Date(nowMs - d * 86_400_000).toISOString();
    storage.upsertRevokedFamilyStmt.run('gf-old', 'c', ago(95));
    storage.upsertRevokedFamilyStmt.run('gf-rec', 'c', ago(10));
    storage.runImmediate(() => storage.revokeGrantFamilyInTx('gf-new', 'c', ago(0)));
    assert.deepEqual(
      ['gf-old', 'gf-rec', 'gf-new'].map(id => storage.isGrantFamilyRevoked(id)),
      [false, true, true],
    );

    srv.issuer.db.exec('DELETE FROM oauth_issuer_keys');
    let failOnce = true;
    const flaky = new HkdfSqliteWorkloadSealer({ db: srv.issuer.db, masterKey: DEFAULT_TEST_MASTER_KEY });
    const origSeal = flaky.sealIssuerKey.bind(flaky);
    flaky.sealIssuerKey = p => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient');
      }
      return origSeal(p);
    };
    const keyMgr = new OAuthKeyManager({ storage, sealer: flaky, now: () => nowMs });
    await assert.rejects(() => keyMgr.getIssuerKeys(), /transient/);
    assert.ok((await keyMgr.getIssuerKeys()).kid);

    const ownerDid = 'did:dht:p2-revoke';
    const entry = await srv.grants.upsertConnectorEntry({
      ownerDid,
      clientId: 'c-p2',
      displayName: 'C',
      allowedProtocols: [BRIAND_PROTOCOL_URI, tasksUri, 'https://example.org/extra'],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read', 'module:read'],
      session: {
        ownerDid,
        providerDid: ownerDid,
        delegatePortableDid: {
          uri: 'did:jwk:m',
          document: { id: 'did:jwk:m' } as never,
          metadata: {},
          privateKeys: [],
        },
        delegateGrants: [{ descriptor: { interface: 'Records', method: 'Write' } } as never],
        dwnEndpoints: ['https://dwn.test'],
        scopeProtocols: [BRIAND_PROTOCOL_URI],
        createdAt: new Date(nowMs).toISOString(),
      },
    });
    assert.deepEqual(srv.grants.revokeConnectorModule(ownerDid, entry.entryId, tasksUri)?.allowedProtocols, [
      BRIAND_PROTOCOL_URI,
      'https://example.org/extra',
    ]);
    assert.deepEqual(
      srv.grants.revokeConnectorModule(ownerDid, entry.entryId, 'https://example.org/extra')?.allowedProtocols,
      [BRIAND_PROTOCOL_URI],
    );

    // upsertConnectorEntry leaves SQLite unchanged when sealer.sealDelegate throws VM_SEAT_REQUIRED
    const atomicDb = new DatabaseSync(':memory:');
    const atomicCtrl = new WalletConnectController({
      db: atomicDb,
      sealer: {
        sealDelegate: async () => {
          throw Object.assign(new Error('No active seat'), { status: 402, code: 'VM_SEAT_REQUIRED' });
        },
        deleteDelegate: () => {},
        hasDelegate: () => false,
      } as never,
    });
    await assert.rejects(
      () =>
        atomicCtrl.upsertConnectorEntry({
          ownerDid: 'did:jwk:atomic-owner',
          clientId: 'claude-code',
          displayName: 'Claude Code',
          allowedProtocols: [BRIAND_PROTOCOL_URI],
          allowedMemoryScopes: ['fact'],
        }),
      /No active seat/,
    );
    assert.equal(atomicCtrl.getConnectorByClient('did:jwk:atomic-owner', 'claude-code'), undefined);
    atomicDb.close();
  } finally {
    await srv.close();
    await wallet.close();
  }
});
