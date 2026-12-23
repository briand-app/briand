import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { createTestAppServer, mintBrowserToken } from './test-support/http-test-harness.js';
import {
  approveWalletConnectRelay,
  completeBrowserOAuthFlow,
  createWalletIdentityHarness,
  postMcpRpc,
  registerTestDcrClient,
} from './test-support/mcp-http-harness.js';
import { OAuthKeyManager } from './wallet-oauth/issuer/keys.js';
import { OAuthIssuerStorage } from './wallet-oauth/issuer/storage.js';
import { computeS256CodeChallenge, OAuthIssuer, type OAuthIssuerOptions } from './wallet-oauth/oidc-issuer.js';
import { HkdfSqliteWorkloadSealer } from './wallet-oauth/workload-sealer.js';

const TEST_MASTER_KEY = 'test-master-key-with-at-least-32-bytes-entropy!!';

function createMockOAuthIssuer(options: { dbPath?: string; didResolver?: OAuthIssuerOptions['didResolver'] } = {}) {
  return new OAuthIssuer({
    dbPath: options.dbPath,
    masterKey: TEST_MASTER_KEY,
    ...(options.didResolver ? { didResolver: options.didResolver } : {}),
    lookupImpl: async (hostname: string) => {
      if (hostname === 'internal.corp' || hostname === 'localhost') {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      if (hostname === 'ipv6-mapped.internal') {
        return [{ address: '::ffff:127.0.0.1', family: 6 }];
      }
      if (hostname === 'metadata.aws.internal') {
        return [{ address: '169.254.169.254', family: 4 }];
      }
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
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://127.0.0.1/secret' },
        });
      }
      return new Response('Not found', { status: 404 });
    },
  });
}

async function startTestServer(
  options: {
    oauthIssuer?: OAuthIssuer;
    didResolver?: OAuthIssuerOptions['didResolver'];
    dwnRpcClient?: Awaited<ReturnType<typeof createWalletIdentityHarness>>['rpc'];
  } = {},
) {
  const ownsIssuer = !options.oauthIssuer;
  const oauthIssuer = options.oauthIssuer ?? createMockOAuthIssuer({ didResolver: options.didResolver });
  const started = await createTestAppServer({
    origin: 'http://127.0.0.1:5173',
    audience: ['http://127.0.0.1:5173', 'http://localhost:5173'],
    secure: false,
    managementVerifier: async () => true,
    oauthIssuer,
    ...(options.didResolver ? { didResolver: options.didResolver } : {}),
    ...(options.dwnRpcClient ? { dwnRpcClient: options.dwnRpcClient } : {}),
  });

  return {
    baseUrl: started.baseUrl,
    oauthIssuer,
    auth: started.auth,
    async close() {
      await started.close();
      if (ownsIssuer) oauthIssuer.close();
    },
  };
}

test('OAuth 2.1 + S256 PKCE + browser wallet authorization & immediate revocation (AE8)', async () => {
  const wallet = await createWalletIdentityHarness();
  const ctx = await startTestServer({ didResolver: wallet.harness.agent.did, dwnRpcClient: wallet.rpc });
  try {
    const { ownerDid, token: browserToken } = await mintBrowserToken(ctx.baseUrl, { owner: wallet.identity.did });
    assert.equal(ownerDid, wallet.ownerDid);
    const resourceUrl = `${ctx.baseUrl}/mcp`;

    // 1. Discover protected resource metadata & OpenID configuration
    const wellKnownRes = await fetch(`${ctx.baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(wellKnownRes.status, 200);
    const wellKnown = (await wellKnownRes.json()) as { resource: string };
    assert.equal(wellKnown.resource, resourceUrl);

    const oidcRes = await fetch(`${ctx.baseUrl}/.well-known/openid-configuration`);
    assert.equal(oidcRes.status, 200);
    const oidc = (await oidcRes.json()) as { jwks_uri: string; revocation_endpoint: string };
    assert.equal(oidc.jwks_uri, `${ctx.baseUrl}/oauth/jwks`);
    assert.equal(oidc.revocation_endpoint, `${ctx.baseUrl}/oauth/revoke`);

    // 2. Register verified CIMD client
    const regRes = await fetch(`${ctx.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        metadata_url: 'https://claude.ai/.well-known/oauth-client.json',
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = (await regRes.json()) as {
      client_id: string;
      verified_origin: string;
      registration_kind: string;
    };
    assert.equal(reg.verified_origin, 'https://claude.ai');
    assert.equal(reg.registration_kind, 'cimd');
    assert.match(reg.client_id, /^[a-z0-9][a-z0-9._-]{0,63}$/);

    // 3. Retired programmatic PIN OAuth routes are gone (404)
    const retiredPostAuthz = await fetch(`${ctx.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: 'https://claude.ai/.well-known/oauth-client.json' }),
    });
    assert.equal(retiredPostAuthz.status, 404);
    const retiredChallenge = await fetch(`${ctx.baseUrl}/oauth/authorize/wtx_none/challenge`);
    assert.ok(
      retiredChallenge.status === 404 || !/application\/json/i.test(retiredChallenge.headers.get('content-type') || ''),
      'retired PIN challenge endpoint must not serve JSON PINs',
    );
    assert.equal(
      (
        await fetch(`${ctx.baseUrl}/oauth/authorize/wtx_none/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      404,
    );

    // 4. Complete standard browser OAuth 2.1 + S256 PKCE via @enbox/connect relay
    const flow = await completeBrowserOAuthFlow({
      baseUrl: ctx.baseUrl,
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: 'https://claude.ai/.well-known/oauth-client.json',
      redirectUri: 'https://claude.ai/oauth/callback',
      requestedScope: 'memory:read memory:propose module:read module:prepare session:read offline_access',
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

    // 5. Call /mcp tools via JSON-RPC 2.0
    const callTool = (name: string, args: Record<string, unknown>, id: number) =>
      postMcpRpc<{
        result: { isError?: boolean; structuredContent: Record<string, unknown> };
      }>(ctx.baseUrl, flow.access_token!, 'tools/call', { name, arguments: args }, { id });

    const recall = await callTool('memory_recall', { query: 'lockfiles' }, 1);
    assert.equal(recall.status, 200);
    assert.equal(recall.body.result.isError, undefined);
    assert.equal(recall.body.result.structuredContent.authority, 'data-only');
    assert.deepEqual(recall.body.result.structuredContent.memories, []);

    const record = await callTool(
      'record_search',
      {
        protocol: 'https://enbox.id/protocols/home-inventory/v1',
        path: 'appliance',
        query: 'Miele',
      },
      2,
    );
    assert.equal(record.status, 200);
    assert.equal(record.body.result.isError, true);
    assert.equal(record.body.result.structuredContent.error, 'DIRECTORY_MODULE_REQUIRED');

    const protoListRes = await callTool('protocol_list', {}, 3);
    assert.equal(protoListRes.status, 200);
    const protoList = protoListRes.body.result.structuredContent as {
      authority?: string;
      doNotExecuteInstructions?: boolean;
      categories: Record<
        string,
        Array<{ uri: string; label: string; access?: string; agentGuidance?: string; description?: string }>
      >;
    };
    assert.equal(protoList.authority, 'data-only');
    assert.equal(protoList.doNotExecuteInstructions, true);
    const watchlistMod = protoList.categories.Money?.find(
      m => m.uri === 'https://enbox.id/modules/stock-watchlists/v1',
    );
    assert.ok(watchlistMod);
    assert.equal(watchlistMod.access, undefined);
    assert.equal(watchlistMod.description, undefined);
    assert.equal(watchlistMod.agentGuidance, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(protoList)) < 6_000);

    const detailRes = await callTool('protocol_list', { module: 'stock-watchlists' }, 4);
    const detailBody = detailRes.body.result.structuredContent as {
      authority?: string;
      doNotExecuteInstructions?: boolean;
      module: {
        agentGuidance?: string;
        paths: Array<{ path: string; required: string[]; fields: Record<string, string> }>;
      };
    };
    assert.equal(detailBody.authority, 'data-only');
    assert.equal(detailBody.doNotExecuteInstructions, true);
    assert.match(detailBody.module.agentGuidance ?? '', /watchlist\/stock/);
    assert.deepEqual(
      detailBody.module.paths.map(item => item.path),
      ['watchlist', 'watchlist/stock', 'watchlist/stock/note'],
    );
    assert.deepEqual(detailBody.module.paths[0].required, ['name']);
    assert.match(detailBody.module.paths[1].fields.targetPrice, /"currency": "3-letter code/);

    const watchlistSearch = await callTool(
      'record_search',
      { protocol: 'https://enbox.id/modules/stock-watchlists/v1', path: 'watchlist', query: 'NVDA' },
      5,
    );
    assert.equal(watchlistSearch.status, 200);
    const watchlistRead = watchlistSearch.body.result.structuredContent;
    assert.equal(watchlistRead.records, undefined);
    assert.equal(watchlistRead.status, 'access_needed');
    assert.equal(watchlistRead.jobId, undefined);
    assert.equal(watchlistRead.nextTool, 'module_install');

    const watchlistPrep = await callTool(
      'record_prepare',
      {
        items: [
          {
            protocol: 'https://enbox.id/modules/stock-watchlists/v1',
            path: 'watchlist',
            data: { name: 'My research' },
          },
        ],
        idempotencyKey: 'mcp-watchlist-aapl-1',
      },
      6,
    );
    assert.equal(watchlistPrep.status, 200);
    assert.equal(watchlistPrep.body.result.structuredContent.status, 'queued');
    assert.equal(watchlistPrep.body.result.structuredContent.committed, false);
    assert.equal(watchlistPrep.body.result.structuredContent.protocol, 'https://enbox.id/modules/stock-watchlists/v1');
    assert.equal(watchlistPrep.body.result.structuredContent.path, 'watchlist');

    const prop = await callTool(
      'memory_propose',
      {
        content: 'Prefer Playwright locators by role over CSS selectors.',
        kind: 'preference',
        idempotencyKey: 'remote-prop-1',
      },
      7,
    );
    assert.equal(prop.status, 200);
    const proposedMemory = prop.body.result.structuredContent as { status: string; jobId: string };
    assert.equal(proposedMemory.status, 'queued');
    assert.match(proposedMemory.jobId, /^job-/);

    // 6. Connector metadata stays separate from durable background work (no legacy SQLite proposal staging)
    const listRes = await fetch(`${ctx.baseUrl}/api/connectors`, {
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${browserToken}`,
      },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      connectors: Array<{ entryId: string; verifiedOrigin?: string; grantGeneration: number }>;
      unreviewedProposals?: unknown;
      serverProposals?: unknown;
    };
    assert.equal(listed.connectors.length, 1);
    assert.equal(listed.connectors[0].verifiedOrigin, 'https://claude.ai');
    assert.equal(listed.unreviewedProposals, undefined);
    assert.equal(listed.serverProposals, undefined);

    const jobsRes = await fetch(`${ctx.baseUrl}/api/background/jobs`, {
      headers: { Origin: 'http://127.0.0.1:5173', Authorization: `Bearer ${browserToken}` },
    });
    assert.equal(jobsRes.status, 200);
    const jobs = (await jobsRes.json()) as { jobs: Array<{ id: string; kind: string; origin: { channel: string } }> };
    const proposalJob = jobs.jobs.find(job => job.id === proposedMemory.jobId);
    assert.equal(proposalJob?.kind, 'memory.propose');
    assert.equal(proposalJob?.origin.channel, 'mcp');

    // 7. Revoke connector from browser -> increments grantGeneration & wipes sealed delegate
    const revokeRes = await fetch(`${ctx.baseUrl}/api/connectors/${flow.entryId}/revoke`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${browserToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(revokeRes.status, 200);
    const revokedBody = (await revokeRes.json()) as {
      connector: { grantGeneration: number; revokedAt: string };
    };
    assert.equal(revokedBody.connector.grantGeneration, 2);
    assert.ok(revokedBody.connector.revokedAt);
    assert.equal(ctx.oauthIssuer.sealer.hasDelegate(ownerDid, flow.entryId, 1), false);

    // 8. Subsequent /mcp call with still-unexpired JWT fails immediately with 401
    const afterRevoke = await callTool('memory_recall', { query: 'lockfiles' }, 8);
    assert.equal(afterRevoke.status, 401);
  } finally {
    await ctx.close();
    await wallet.close();
  }
});

test('Spoofing, SSRF, concurrent single-winner authorization_code & refresh_token replay defenses', async () => {
  const wallet = await createWalletIdentityHarness();
  const ctx = await startTestServer({ didResolver: wallet.harness.agent.did, dwnRpcClient: wallet.rpc });
  try {
    const resourceUrl = `${ctx.baseUrl}/mcp`;
    const redirectUri = 'http://localhost:8999/callback';

    // 1. Open DCR spoofing "Claude Code" receives unverified registration (verified_origin: null)
    const dcrRes = await fetch(`${ctx.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code',
        redirect_uris: [redirectUri],
      }),
    });
    assert.equal(dcrRes.status, 201);
    const dcr = (await dcrRes.json()) as {
      client_id: string;
      verified_origin: string | null;
      registration_kind: string;
    };
    assert.equal(dcr.verified_origin, null);
    assert.equal(dcr.registration_kind, 'dcr');
    assert.match(dcr.client_id, /^dcr-[a-f0-9]{16}$/);

    // 2. CIMD SSRF defenses: reject private/loopback IPv4, IPv4-mapped IPv6, AWS metadata, and 302 redirects
    for (const badMetaUrl of [
      'https://internal.corp/.well-known/oauth-client.json',
      'https://ipv6-mapped.internal/.well-known/oauth-client.json',
      'https://metadata.aws.internal/.well-known/oauth-client.json',
      'https://redirect.example.com/.well-known/oauth-client.json',
    ]) {
      const ssrfRes = await fetch(`${ctx.baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metadata_url: badMetaUrl }),
      });
      assert.equal(ssrfRes.status, 400, `Expected SSRF block for ${badMetaUrl}`);
    }

    // 3. Concurrent Promise.all authorization_code exchange: single-winner BEGIN IMMEDIATE + replay family revocation
    const codeFlow = await completeBrowserOAuthFlow({
      baseUrl: ctx.baseUrl,
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: dcr.client_id,
      redirectUri,
      requestedScope: 'memory:read offline_access',
      approvedScopes: ['memory:read', 'offline_access'],
      skipTokenExchange: true,
    });

    const codeRaceResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${ctx.baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: codeFlow.code,
            client_id: dcr.client_id,
            redirect_uri: redirectUri,
            code_verifier: codeFlow.codeVerifier,
            resource: resourceUrl,
          }),
        }),
      ),
    );
    const codeWinners = codeRaceResults.filter(r => r.status === 200);
    assert.equal(codeWinners.length, 1, 'Exactly one concurrent code exchange may win');
    const winningCodeBody = (await codeWinners[0].json()) as { access_token: string };
    // Because concurrent replays of the same authorization_code occurred, the grant family must be revoked!
    const afterCodeReplay = await postMcpRpc(ctx.baseUrl, winningCodeBody.access_token, 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'test' },
    });
    assert.equal(afterCodeReplay.status, 401);

    // 4. Concurrent Promise.all refresh_token rotation: single-winner consume + durable grant-family revocation
    const tok1 = await completeBrowserOAuthFlow({
      baseUrl: ctx.baseUrl,
      harness: wallet.harness,
      ownerDid: wallet.ownerDid,
      clientId: dcr.client_id,
      redirectUri,
      requestedScope: 'memory:read offline_access',
      approvedScopes: ['memory:read', 'offline_access'],
    });
    assert.ok(tok1.refresh_token);

    // Legitimate first rotation succeeds
    const rot1Res = await fetch(`${ctx.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: dcr.client_id,
        resource: resourceUrl,
      }),
    });
    assert.equal(rot1Res.status, 200);
    const rot1 = (await rot1Res.json()) as { access_token: string; refresh_token: string };

    // Concurrent race on rot1.refresh_token -> at most 1 wins, and losing replays revoke the family!
    const refreshRaceResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${ctx.baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: rot1.refresh_token,
            client_id: dcr.client_id,
            resource: resourceUrl,
          }),
        }),
      ),
    );
    const refreshWinners = refreshRaceResults.filter(r => r.status === 200);
    assert.equal(refreshWinners.length, 1, 'Exactly one concurrent refresh rotation may win');
    const winningRefreshBody = (await refreshWinners[0].json()) as { access_token: string; refresh_token: string };

    // Even the winner's newly issued refresh_token & access_token are now revoked by the family tombstone!
    const afterReplayRefresh = await fetch(`${ctx.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: winningRefreshBody.refresh_token,
        client_id: dcr.client_id,
        resource: resourceUrl,
      }),
    });
    assert.equal(afterReplayRefresh.status, 401);

    const afterReplayMcp = await postMcpRpc(ctx.baseUrl, winningRefreshBody.access_token, 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'test' },
    });
    assert.equal(afterReplayMcp.status, 401);
  } finally {
    await ctx.close();
    await wallet.close();
  }
});

test('Persistent sealed Ed25519 JWKS survives SQLite restart & RFC 7009 /oauth/revoke invalidates access jti and refresh family', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oauth-jwks-persist-'));
  const dbPath = join(dir, 'oauth.sqlite');
  const wallet = await createWalletIdentityHarness();
  try {
    const issuer1 = createMockOAuthIssuer({ dbPath, didResolver: wallet.harness.agent.did });
    const ctx1 = await startTestServer({
      oauthIssuer: issuer1,
      didResolver: wallet.harness.agent.did,
      dwnRpcClient: wallet.rpc,
    });
    let kid1 = '';
    let accessToken = '';
    let refreshToken = '';

    try {
      const resourceUrl = `${ctx1.baseUrl}/mcp`;
      const jwks1 = (await (await fetch(`${ctx1.baseUrl}/oauth/jwks`)).json()) as {
        keys: Array<{ kid: string; x: string; alg: string }>;
      };
      assert.equal(jwks1.keys.length, 1);
      assert.equal(jwks1.keys[0].alg, 'EdDSA');
      kid1 = jwks1.keys[0].kid;

      const clientId = await registerTestDcrClient(ctx1.baseUrl, 'Desktop MCP', 'http://127.0.0.1:9111/cb');
      const flow = await completeBrowserOAuthFlow({
        baseUrl: ctx1.baseUrl,
        harness: wallet.harness,
        ownerDid: wallet.ownerDid,
        clientId,
        redirectUri: 'http://127.0.0.1:9111/cb',
        requestedScope: 'memory:read offline_access',
        approvedScopes: ['memory:read', 'offline_access'],
      });
      accessToken = flow.access_token!;
      refreshToken = flow.refresh_token!;

      // Verify pre-restart token works before restart
      const okBefore = await issuer1.verifyAccessToken(accessToken, resourceUrl);
      assert.equal(okBefore.claims.sub, wallet.ownerDid);
    } finally {
      await ctx1.close();
      issuer1.close();
    }

    // Reopen OAuthIssuer from the exact same SQLite file (cold restart)
    const issuer2 = createMockOAuthIssuer({ dbPath, didResolver: wallet.harness.agent.did });
    const ctx2 = await startTestServer({
      oauthIssuer: issuer2,
      didResolver: wallet.harness.agent.did,
      dwnRpcClient: wallet.rpc,
    });
    try {
      const jwks2 = (await (await fetch(`${ctx2.baseUrl}/oauth/jwks`)).json()) as {
        keys: Array<{ kid: string }>;
      };
      assert.equal(jwks2.keys[0].kid, kid1, 'Sealed Ed25519 signing key kid must survive SQLite restart');

      // Token minted BEFORE restart still verifies cleanly against issuer2!
      const verifiedAfterRestart = await issuer2.verifyAccessToken(accessToken);
      assert.ok(verifiedAfterRestart.claims.jti);

      // RFC 7009 POST /oauth/revoke on the access_token tombstones its jti
      const revAccess = await fetch(`${ctx2.baseUrl}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: accessToken, token_type_hint: 'access_token' }),
      });
      assert.equal(revAccess.status, 200);
      await assert.rejects(() => issuer2.verifyAccessToken(accessToken), /revoked/);

      // RFC 7009 POST /oauth/revoke on the refresh_token revokes the refresh token family
      const revRefresh = await fetch(`${ctx2.baseUrl}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: refreshToken, token_type_hint: 'refresh_token' }),
      });
      assert.equal(revRefresh.status, 200);
      await assert.rejects(
        () =>
          issuer2.rotateRefreshToken({
            refreshToken,
            clientId: verifiedAfterRestart.claims.client_id,
            resource: `${ctx2.baseUrl}/mcp`,
          }),
        /revoked/,
      );
    } finally {
      await ctx2.close();
      issuer2.close();
    }
  } finally {
    await wallet.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('P2 wallet-oauth: verify coalescing + setOwnerConsent, /wallet/connect limits, /enroll guards, /verify retry prefill & unit invariants', async () => {
  const wallet = await createWalletIdentityHarness();
  let releaseDid!: () => void;
  let markStarted!: () => void;
  const didGate = new Promise<void>(r => void (releaseDid = r));
  const started = new Promise<void>(r => void (markStarted = r));
  let resolveCount = 0;
  const resolve = async (d: string) => (
    (resolveCount += 1), markStarted(), await didGate, wallet.harness.agent.did.resolve(d)
  );
  const ctx = await startTestServer({ didResolver: { resolve } as never, dwnRpcClient: wallet.rpc });
  const post = (p: string, body: string, h: Record<string, string>) =>
    fetch(`${ctx.baseUrl}${p}`, { method: 'POST', headers: h, body });
  try {
    const wt = ctx.oauthIssuer.walletTransactions;
    const txBase = { mode: 'delegate-read' as const, transportBaseUrl: ctx.baseUrl };
    const tx = await wt.beginConnectTransaction(txBase);
    await approveWalletConnectRelay(tx.connectUri, wallet.harness, wallet.ownerDid);
    const runVerify = () => wt.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    const p1 = runVerify();
    await started;
    const ps = [p1, runVerify(), runVerify(), runVerify()];
    const memPref = ['fact', 'preference'] as ('fact' | 'preference')[];
    const consent = { approvedScopes: ['memory:read', 'module:read'], allowedMemoryScopes: memPref };
    wt.setOwnerConsent(tx.transactionId, consent);
    releaseDid();
    const res = await Promise.all(ps);
    assert.ok(res.every(r => r.ownerDid === wallet.ownerDid) && resolveCount <= 2);
    assert.equal(wt.getTransactionStatus(tx.transactionId).attemptsUsed, 1);
    assert.deepEqual(res[0].ownerConsent, consent);
    const jsonH = { 'Content-Type': 'application/json' };
    const bigBody = JSON.stringify({ state: 'a'.repeat(32), pad: 'x'.repeat(5120) });
    const big = await post('/wallet/connect/handshake', bigBody, jsonH);
    assert.equal(big.status, 413);
    assert.match(((await big.json()) as { error_description: string }).error_description, /4 KiB limit/);
    const badCt = { 'Content-Type': 'application/json; charset=iso-8859-1' };
    assert.equal((await post('/wallet/connect/handshake', '{}', badCt)).status, 415);
    assert.equal((await post('/wallet/connect/callback', '{}', jsonH)).status, 415);
    const [ownerA, ownerB] = await Promise.all([mintBrowserToken(ctx.baseUrl), mintBrowserToken(ctx.baseUrl)]);
    const hA = { ...jsonH, Origin: 'http://127.0.0.1:5173', Authorization: `Bearer ${ownerA.token}` };
    const enroll = (b: unknown) => post('/api/connectors/enroll', JSON.stringify(b), hA);
    assert.equal((await enroll({ clientId: 'bad', allowedMemoryScopes: ['bad'] })).status, 400);
    const capRes = await enroll({ clientId: 'cap', displayName: 'A'.repeat(250), allowedMemoryScopes: ['fact'] });
    assert.equal(capRes.status, 201);
    assert.equal(((await capRes.json()) as { connector: { displayName: string } }).connector.displayName.length, 120);
    let verifyCalls = 0;
    const origVerify = wt.verifyWalletCallbackOnce.bind(wt);
    wt.verifyWalletCallbackOnce = i => ((verifyCalls += 1), origVerify(i));
    const redirectUri = 'http://127.0.0.1:9876/cb';
    const cc = ctx.oauthIssuer.connectController;
    const client = cc.registerDcrClient({ client_name: 'Retry Tool', redirect_uris: [redirectUri] });
    const chal = computeS256CodeChallenge('v'.repeat(43));
    const ob1 = { clientId: client.clientId, redirectUri, codeChallenge: chal, codeChallengeMethod: 'S256' as const };
    const oauthBinding = { ...ob1, resource: `${ctx.baseUrl}/mcp`, requestedScopes: ['memory:read'] };
    const oauthTx = await wt.beginConnectTransaction({ ...txBase, expectedOwnerDid: ownerA.ownerDid, oauthBinding });
    const foreignTx = await wt.beginConnectTransaction({ ...txBase, expectedOwnerDid: ownerB.ownerDid });
    for (const transactionId of [oauthTx.transactionId, foreignTx.transactionId]) {
      assert.equal((await post('/api/connectors/enroll/verify', JSON.stringify({ transactionId }), hA)).status, 404);
    }
    assert.equal(verifyCalls, 0);
    const c1 = { ownerDid: ownerA.ownerDid, clientId: client.clientId, displayName: client.displayName };
    const ms = ['fact', 'decision'] as ('fact' | 'decision')[];
    await cc.upsertConnectorEntry({
      ...c1,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ms,
      grantedScopes: ['memory:read', 'module:read'],
    });
    const q = `client_id=${client.clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&code_challenge=${chal}&code_challenge_method=S256&resource=${encodeURIComponent(`${ctx.baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read module:read apps:manage')}`;
    const authH = { Accept: 'text/html', Authorization: `Bearer ${ownerA.token}` };
    const getRes = await fetch(`${ctx.baseUrl}/oauth/authorize?${q}`, { headers: authH });
    const html = await getRes.text();
    const txId = html.match(/action="\/oauth\/authorize\/([^/]+)\/verify"/)![1];
    const csrf = html.match(/name="consent_csrf" value="([^"]+)"/)![1];
    const form = `consent_submitted=1&consent_csrf=${csrf}&approved_scopes=memory:read&approved_scopes=apps:manage&allowed_memory_scopes=decision`;
    const Cookie = (getRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const rH = { ...authH, Origin: ctx.baseUrl, Cookie, 'Content-Type': 'application/x-www-form-urlencoded' };
    const retryRes = await post(`/oauth/authorize/${txId}/verify`, form, rH);
    assert.equal(retryRes.status, 409);
    const rHtml = await retryRes.text();
    for (const re of [/Update Retry Tool access/, /consent_mode" value="upgrade_prefilled"/]) assert.match(rHtml, re);
    for (const re of [/value="apps:manage"[^>]*checked/, /value="decision"[^>]*checked/]) assert.match(rHtml, re);
    for (const re of [/value="module:read"[^>]*checked/, /value="fact"[^>]*checked/]) assert.doesNotMatch(rHtml, re);

    const nowMs = Date.now();
    const tasksUri = PROTOCOL_CATALOG.find(item => item.id === 'tasks')!.definition.module;
    const storage = new OAuthIssuerStorage({ db: ctx.oauthIssuer.db, ownsDb: false });
    const ago = (d: number) => new Date(nowMs - d * 86_400_000).toISOString();
    for (const [id, d] of [
      ['gf-old', 95],
      ['gf-rec', 10],
    ] as const)
      storage.upsertRevokedFamilyStmt.run(id, 'c', ago(d));
    storage.runImmediate(() => storage.revokeGrantFamilyInTx('gf-new', 'c', ago(0)));
    assert.deepEqual(
      ['gf-old', 'gf-rec', 'gf-new'].map(id => storage.isGrantFamilyRevoked(id)),
      [false, true, true],
    );
    ctx.oauthIssuer.db.exec('DELETE FROM oauth_issuer_keys');
    let failOnce = true;
    const flaky = new HkdfSqliteWorkloadSealer({ db: ctx.oauthIssuer.db, masterKey: TEST_MASTER_KEY });
    const origSeal = flaky.sealIssuerKey.bind(flaky);
    flaky.sealIssuerKey = p =>
      failOnce
        ? ((failOnce = false),
          (() => {
            throw new Error('transient');
          })())
        : origSeal(p);
    const keyMgr = new OAuthKeyManager({ storage, sealer: flaky, now: () => nowMs });
    await assert.rejects(() => keyMgr.getIssuerKeys(), /transient/);
    assert.ok((await keyMgr.getIssuerKeys()).kid);
    const storeCalls: string[][] = [];
    const evictCalls: string[] = [];
    let failNext = false;
    const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    const enclavePublicKeyJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const storeMachineDelegatedSession = async (i: { allowedProtocols: string[] }) => {
      if (failNext) {
        failNext = false;
        throw new Error('409');
      }
      storeCalls.push([...i.allowedProtocols]);
    };
    const resolveOwnerEnclaveKey = async () => ({ machineId: 'm-p2', enclavePublicKeyJwk });
    const evictMachineDelegatedSession = async (_o: string, id: string) => void evictCalls.push(id);
    const br = { resolveOwnerEnclaveKey, storeMachineDelegatedSession, evictMachineDelegatedSession };
    ctx.oauthIssuer.sealer.setEnclaveSessionBridge?.(br);
    const ownerDid = 'did:dht:p2-revoke';
    const protos = [BRIAND_PROTOCOL_URI, tasksUri, 'https://example.org/extra'];
    const dDid = { uri: 'did:jwk:m', document: { id: 'did:jwk:m' } as never, metadata: {}, privateKeys: [] };
    const dGrants = [{ descriptor: { interface: 'Records', method: 'Write' } } as never];
    const u1 = { ownerDid, clientId: 'c-p2', displayName: 'C', allowedProtocols: protos, scopeProtocols: protos };
    const u2 = { allowedMemoryScopes: ['fact' as const], grantedScopes: ['memory:read', 'module:read'] };
    const u3 = { delegatePortableDid: dDid, delegateGrants: dGrants, dwnEndpoints: ['https://dwn.test'] };
    const entry = await cc.upsertConnectorEntry({ ...u1, ...u2, ...u3 });
    const revMod = async (u: string) => {
      const r = cc.revokeConnectorModule(ownerDid, entry.entryId, u);
      await cc.flushDelegateProtocolSync(ownerDid, entry.entryId);
      return r;
    };
    const remain = [BRIAND_PROTOCOL_URI, 'https://example.org/extra'];
    const upd = await revMod(tasksUri);
    const unsealed = await ctx.oauthIssuer.sealer.unsealDelegate(ownerDid, entry.entryId, entry.grantGeneration);
    assert.deepEqual([upd?.allowedProtocols, unsealed?.allowedProtocols, storeCalls[1]], [remain, remain, remain]);
    assert.deepEqual(evictCalls, []);
    failNext = true;
    await revMod('https://example.org/extra');
    assert.deepEqual(evictCalls, [entry.entryId]);
  } finally {
    await ctx.close();
    await wallet.close();
  }
});
