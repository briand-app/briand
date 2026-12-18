import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DidJwk } from '@enbox/dids';
import type { InferenceChallenge } from '@briand/shared/auth-contract';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import {
  OAuthIssuer,
  computeS256CodeChallenge,
} from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'test-master-key-with-at-least-32-bytes-entropy!!';

function createMockOAuthIssuer(options: { dbPath?: string } = {}) {
  return new OAuthIssuer({
    dbPath: options.dbPath,
    masterKey: TEST_MASTER_KEY,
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

async function startTestServer(options: {
  oauthIssuer?: OAuthIssuer;
} = {}) {
  const auth = new InferenceAuth({ managementVerifier: async () => true,
    audience: ['http://127.0.0.1:5173', 'http://localhost:5173'],
    secure: false,
  });
  const ownsIssuer = !options.oauthIssuer;
  const oauthIssuer = options.oauthIssuer ?? createMockOAuthIssuer();

  const app = createApp({
    auth,
    origin: 'http://127.0.0.1:5173',
    oauthIssuer,
  });

  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    oauthIssuer,
    auth,
    async close() {
      app.locals.closeInference();
      if (ownsIssuer) oauthIssuer.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function mintBrowserToken(baseUrl: string): Promise<{ ownerDid: string; token: string }> {
  const delegateDid = await DidJwk.create();
  const signer = await delegateDid.getSigner();
  const account = await syntheticAccountGrant(delegateDid.uri, { management: true });

  const chalRes = await fetch(`${baseUrl}/api/auth/challenge`, {
    method: 'POST',
    headers: {
      Origin: 'http://127.0.0.1:5173',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  const cookie = chalRes.headers.get('set-cookie') || '';
  const chal = (await chalRes.json()) as InferenceChallenge;
  const proofBody = await syntheticAccountProof(chal, delegateDid.uri, account, data =>
    signer.sign({ data }),
  );
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: {
      Origin: 'http://127.0.0.1:5173',
      Cookie: cookie.split(';')[0],
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(proofBody),
  });
  const sess = (await sessRes.json()) as { ownerDid: string; token: string };
  return { ownerDid: sess.ownerDid, token: sess.token };
}

test('OAuth 2.1 + S256 PKCE + authenticated Enbox enrollment PIN & immediate revocation (AE8)', async () => {
  const ctx = await startTestServer();
  try {
    const { ownerDid, token: browserToken } = await mintBrowserToken(ctx.baseUrl);
    const otherBrowser = await mintBrowserToken(ctx.baseUrl);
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

    // 3. Start OAuth 2.1 authorization with S256 PKCE (caller-supplied enrollment_pin MUST be ignored!)
    const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-verifier-12345';
    const codeChallenge = computeS256CodeChallenge(codeVerifier);
    const authzRes = await fetch(`${ctx.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'https://claude.ai/.well-known/oauth-client.json',
        redirect_uri: 'https://claude.ai/oauth/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: resourceUrl,
        state: 'xyz-state',
        enrollment_pin: '654321',
      }),
    });
    assert.equal(authzRes.status, 201);
    const authz = (await authzRes.json()) as { transaction_id: string };

    // 3b. Unauthenticated GET /challenge and POST /approve MUST fail closed with 401
    const unauthChallenge = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${authz.transaction_id}/challenge`,
    );
    assert.equal(unauthChallenge.status, 401);

    const unauthApprove = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${authz.transaction_id}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '654321', owner_did: ownerDid }),
      },
    );
    assert.equal(unauthApprove.status, 401);

    // 3c. Authenticated browser retrieves CSPRNG 4-digit PIN
    const chalRes = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${authz.transaction_id}/challenge`,
      {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
        },
      },
    );
    assert.equal(chalRes.status, 200);
    const chalJson = (await chalRes.json()) as { pin: string };
    assert.match(chalJson.pin, /^\d{4}$/, 'Server must generate a CSPRNG 4-digit PIN');
    assert.notEqual(chalJson.pin, '654321');

    // 3d. Mismatched owner_did on authenticated /approve MUST fail with 403 without burning PIN budget
    const mismatchApprove = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${authz.transaction_id}/approve`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${otherBrowser.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pin: chalJson.pin,
          owner_did: ownerDid,
        }),
      },
    );
    assert.equal(mismatchApprove.status, 403);

    // 4. Approve enrollment with authenticated browser session + server-generated 4-digit PIN
    const approveRes = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${authz.transaction_id}/approve`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pin: chalJson.pin,
          owner_did: ownerDid,
          approved_scopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'session:read', 'offline_access'],
          allowed_protocols: [
            'https://briand.app/modules/briand/v1',
            'https://enbox.id/protocols/home-inventory/v1',
            'https://identity.foundation/modules/profile',
            'https://enbox.id/modules/watchlist',
          ],
          allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint', 'session'],
        }),
      },
    );
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()) as {
      code: string;
      entry_id: string;
      grant_generation: number;
    };
    assert.equal(approved.grant_generation, 1);

    // 5. Exchange code for OAuth 2.1 access_token + refresh_token
    const tokenRes = await fetch(`${ctx.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: approved.code,
        client_id: 'https://claude.ai/.well-known/oauth-client.json',
        redirect_uri: 'https://claude.ai/oauth/callback',
        code_verifier: codeVerifier,
        resource: resourceUrl,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    // 6. Call /mcp memory_recall, record_search, and memory_propose
    const recallRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'memory_recall',
        arguments: { query: 'lockfiles' },
      }),
    });
    // Memories are read live from the owner's DWN; the Gateway holds no copy to fall back on.
    // Without background access the tool is told exactly what the owner must do.
    assert.equal(recallRes.status, 403);
    assert.deepEqual(await recallRes.json(), { error: 'NO_DELEGATED_SESSION', error_description: 'Briand needs the user to reconnect their Enbox wallet. Ask them to open http://127.0.0.1:5173 and sign in; then retry.' });

    const recordRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'record_search',
        arguments: {
          protocol: 'https://enbox.id/protocols/home-inventory/v1',
          path: 'appliance',
          query: 'Miele',
        },
      }),
    });
    // This legacy enrollment has browser metadata only. Its cached row is
    // never proof of live wallet access to a personal collection.
    assert.equal(recordRes.status, 400);
    assert.equal((await recordRes.json()).error,'DIRECTORY_MODULE_REQUIRED');

    const protoListRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'protocol_list',
        arguments: {},
      }),
    });
    assert.equal(protoListRes.status, 200);
    const protoList = (await protoListRes.json()) as {
      authority?: string;
      doNotExecuteInstructions?: boolean;
      categories: Record<string, Array<{ uri: string; label: string; access?: string; agentGuidance?: string; description?: string }>>;
    };
    assert.equal(protoList.authority, 'data-only');
    assert.equal(protoList.doNotExecuteInstructions, true);
    // The plain listing is compact: category-grouped without descriptions, schemas, or agentGuidance.
    const watchlistMod = protoList.categories.Money?.find(m => m.uri === 'https://enbox.id/modules/stock-watchlists/v1');
    assert.ok(watchlistMod);
    assert.equal(watchlistMod.access, undefined);
    assert.equal(watchlistMod.description, undefined);
    assert.equal(watchlistMod.agentGuidance, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(protoList)) < 6_000);
    // A named collection returns its record paths, fields, and catalog agentGuidance.
    const detailRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST', headers: { Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'protocol_list', arguments: { module: 'stock-watchlists' } }),
    });
    const detailBody = (await detailRes.json()) as {
      authority?: string;
      doNotExecuteInstructions?: boolean;
      module: { agentGuidance?: string; paths: Array<{ path: string; required: string[]; fields: Record<string, string> }> };
    };
    assert.equal(detailBody.authority, 'data-only');
    assert.equal(detailBody.doNotExecuteInstructions, true);
    assert.match(detailBody.module.agentGuidance ?? '', /watchlist\/stock/);
    const detail = detailBody.module;
    assert.deepEqual(detail.paths.map(item => item.path), ['watchlist', 'watchlist/stock', 'watchlist/stock/note']);
    assert.deepEqual(detail.paths[0].required, ['name']);
    assert.match(detail.paths[1].fields.targetPrice, /"currency": "3-letter code/);

    const watchlistSearchRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'record_search',
        arguments: {
          protocol: 'https://enbox.id/modules/stock-watchlists/v1',
          path: 'watchlist',
          query: 'NVDA',
        },
      }),
    });
    assert.equal(watchlistSearchRes.status, 200);
    const watchlistRead = await watchlistSearchRes.json();
    assert.equal(watchlistRead.records, undefined);
    assert.equal(watchlistRead.status, 'access_needed');
    assert.equal(watchlistRead.jobId, undefined);
    assert.equal(watchlistRead.nextTool, 'module_install');

    const watchlistPrepRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'record_prepare',
        arguments: {
          protocol: 'https://enbox.id/modules/stock-watchlists/v1',
          path: 'watchlist',
          data: { name: 'My research' },
          idempotencyKey: 'mcp-watchlist-aapl-1',
        },
      }),
    });
    assert.equal(watchlistPrepRes.status, 200);
    const watchlistPrepared = (await watchlistPrepRes.json()) as {
      status: string;
      committed: boolean;
      protocol: string;
      path: string;
    };
    assert.equal(watchlistPrepared.status, 'queued');
    assert.equal(watchlistPrepared.committed, false);
    assert.equal(watchlistPrepared.protocol, 'https://enbox.id/modules/stock-watchlists/v1');
    assert.equal(watchlistPrepared.path, 'watchlist');

    const propRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'memory_propose',
        arguments: {
          content: 'Prefer Playwright locators by role over CSS selectors.',
          kind: 'preference',
          idempotencyKey: 'remote-prop-1',
        },
      }),
    });
    assert.equal(propRes.status, 200);

    const proposedMemory = (await propRes.json()) as { status: string; jobId: string };
    assert.equal(proposedMemory.status, 'queued');
    assert.match(proposedMemory.jobId, /^job-/);
    // 7. Connector metadata stays separate from durable background work.
    const listRes = await fetch(`${ctx.baseUrl}/api/connectors`, {
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${browserToken}`,
      },
    });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      connectors: Array<{ entryId: string; verifiedOrigin?: string; grantGeneration: number }>;
      unreviewedProposals: Array<{ content: string; status: string; originClass: string }>;
    };
    assert.equal(listed.connectors.length, 1);
    assert.equal(listed.connectors[0].verifiedOrigin, 'https://claude.ai');
    assert.equal(listed.unreviewedProposals.length, 0);
    const jobsRes = await fetch(`${ctx.baseUrl}/api/background/jobs`, { headers: { Origin: 'http://127.0.0.1:5173', Authorization: `Bearer ${browserToken}` } });
    assert.equal(jobsRes.status, 200);
    const jobs = (await jobsRes.json()) as { jobs: Array<{ id: string; kind: string; origin: { channel: string } }> };
    const proposalJob = jobs.jobs.find(job => job.id === proposedMemory.jobId);
    assert.equal(proposalJob?.kind, 'memory.propose');
    assert.equal(proposalJob?.origin.channel, 'mcp');

    const fleetConnRes = await fetch(`${ctx.baseUrl}/api/fleet/connectors`, {
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${browserToken}`,
      },
    });
    assert.equal(fleetConnRes.status, 200);
    const fleetConn = (await fleetConnRes.json()) as { connectors: Array<{ entryId: string }> };
    assert.equal(fleetConn.connectors.length, 1);
    assert.equal(fleetConn.connectors[0].entryId, approved.entry_id);

    // 8. Revoke connector from browser -> increments grantGeneration & wipes sealed delegate
    const revokeRes = await fetch(
      `${ctx.baseUrl}/api/connectors/${approved.entry_id}/revoke`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    assert.equal(revokeRes.status, 200);
    const revokedBody = (await revokeRes.json()) as {
      connector: { grantGeneration: number; revokedAt: string };
    };
    assert.equal(revokedBody.connector.grantGeneration, 2);
    assert.ok(revokedBody.connector.revokedAt);
    assert.equal(ctx.oauthIssuer.sealer.hasDelegate(ownerDid, approved.entry_id, 1), false);

    // 9. Subsequent /mcp call with still-unexpired JWT fails immediately with 401
    const afterRevokeRes = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'memory_recall',
        arguments: { query: 'lockfiles' },
      }),
    });
    assert.equal(afterRevokeRes.status, 401);
  } finally {
    await ctx.close();
  }
});

test('Spoofing, SSRF, 5-attempt PIN budget, concurrent single-winner consume & refresh replay defenses', async () => {
  const ctx = await startTestServer();
  try {
    const { ownerDid, token: browserToken } = await mintBrowserToken(ctx.baseUrl);
    const resourceUrl = `${ctx.baseUrl}/mcp`;

    // 1. Open DCR spoofing "Claude Code" receives unverified registration (verified_origin: null)
    const dcrRes = await fetch(`${ctx.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code',
        redirect_uris: ['http://localhost:8999/callback'],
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

    // 3. Durable 5-attempt PIN verification budget
    const codeVerifier = 'verifier-for-pin-budget-and-replay-test-0123456789';
    const codeChallenge = computeS256CodeChallenge(codeVerifier);
    const txRes = await fetch(`${ctx.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: dcr.client_id,
        redirect_uri: 'http://localhost:8999/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: resourceUrl,
      }),
    });
    const tx = (await txRes.json()) as { transaction_id: string };
    const chal1 = (await (
      await fetch(`${ctx.baseUrl}/oauth/authorize/${tx.transaction_id}/challenge`, {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
        },
      })
    ).json()) as { pin: string };
    const wrongPin = chal1.pin === '0000' ? '9999' : '0000';

    for (let attempt = 1; attempt <= 4; attempt++) {
      const badRes = await fetch(`${ctx.baseUrl}/oauth/authorize/${tx.transaction_id}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: wrongPin, owner_did: ownerDid }),
      });
      assert.equal(badRes.status, 401);
    }
    const fifthAttempt = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${tx.transaction_id}/approve`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: wrongPin, owner_did: ownerDid }),
      },
    );
    assert.equal(fifthAttempt.status, 429);

    // 6th attempt with the RIGHT PIN still fails because transaction budget is durably exhausted
    const sixthWithCorrectPin = await fetch(
      `${ctx.baseUrl}/oauth/authorize/${tx.transaction_id}/approve`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: chal1.pin, owner_did: ownerDid }),
      },
    );
    assert.equal(sixthWithCorrectPin.status, 429);

    // 4. Concurrent Promise.all authorization_code exchange: single-winner BEGIN IMMEDIATE + replay family revocation
    const txRaceRes = await fetch(`${ctx.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: dcr.client_id,
        redirect_uri: 'http://localhost:8999/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: resourceUrl,
      }),
    });
    const txRace = (await txRaceRes.json()) as { transaction_id: string };
    const chalRace = (await (
      await fetch(`${ctx.baseUrl}/oauth/authorize/${txRace.transaction_id}/challenge`, {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
        },
      })
    ).json()) as { pin: string };
    const appRace = (await (
      await fetch(`${ctx.baseUrl}/oauth/authorize/${txRace.transaction_id}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pin: chalRace.pin, owner_did: ownerDid }),
      })
    ).json()) as { code: string };

    const codeRaceResults = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${ctx.baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: appRace.code,
            client_id: dcr.client_id,
            redirect_uri: 'http://localhost:8999/callback',
            code_verifier: codeVerifier,
            resource: resourceUrl,
          }),
        }),
      ),
    );
    const codeWinners = codeRaceResults.filter(r => r.status === 200);
    assert.equal(codeWinners.length, 1, 'Exactly one concurrent code exchange may win');
    const winningCodeBody = (await codeWinners[0].json()) as { access_token: string };
    // Because concurrent replays of the same authorization_code occurred, the grant family must be revoked!
    const afterCodeReplayMcp = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${winningCodeBody.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tool: 'memory_recall', arguments: { query: 'test' } }),
    });
    assert.equal(afterCodeReplayMcp.status, 401);

    // 5. Concurrent Promise.all refresh_token rotation: single-winner consume + durable grant-family revocation
    const tx2Res = await fetch(`${ctx.baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: dcr.client_id,
        redirect_uri: 'http://localhost:8999/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: resourceUrl,
      }),
    });
    const tx2 = (await tx2Res.json()) as { transaction_id: string };
    const chal2 = (await (
      await fetch(`${ctx.baseUrl}/oauth/authorize/${tx2.transaction_id}/challenge`, {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${browserToken}`,
        },
      })
    ).json()) as { pin: string };
    const app2Res = await fetch(`${ctx.baseUrl}/oauth/authorize/${tx2.transaction_id}/approve`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${browserToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ pin: chal2.pin, owner_did: ownerDid }),
    });
    const app2 = (await app2Res.json()) as { code: string };
    const tok1Res = await fetch(`${ctx.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: app2.code,
        client_id: dcr.client_id,
        redirect_uri: 'http://localhost:8999/callback',
        code_verifier: codeVerifier,
        resource: resourceUrl,
      }),
    });
    const tok1 = (await tok1Res.json()) as { refresh_token: string };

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
    const rot1 = (await rot1Res.json()) as {
      access_token: string;
      refresh_token: string;
    };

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
    const winningRefreshBody = (await refreshWinners[0].json()) as {
      access_token: string;
      refresh_token: string;
    };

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

    const afterReplayMcp = await fetch(`${ctx.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${winningRefreshBody.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: 'memory_recall',
        arguments: { query: 'test' },
      }),
    });
    assert.equal(afterReplayMcp.status, 401);
  } finally {
    await ctx.close();
  }
});

test('Persistent sealed Ed25519 JWKS survives SQLite restart & RFC 7009 /oauth/revoke invalidates access jti and refresh family', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oauth-jwks-persist-'));
  const dbPath = join(dir, 'oauth.sqlite');
  try {
    const issuer1 = createMockOAuthIssuer({ dbPath });
    const ctx1 = await startTestServer({ oauthIssuer: issuer1 });
    let kid1 = '';
    let accessToken = '';
    let refreshToken = '';

    try {
      const { ownerDid, token: browserToken } = await mintBrowserToken(ctx1.baseUrl);
      const resourceUrl = `${ctx1.baseUrl}/mcp`;

      const jwks1 = (await (await fetch(`${ctx1.baseUrl}/oauth/jwks`)).json()) as {
        keys: Array<{ kid: string; x: string; alg: string }>;
      };
      assert.equal(jwks1.keys.length, 1);
      assert.equal(jwks1.keys[0].alg, 'EdDSA');
      kid1 = jwks1.keys[0].kid;

      const dcr = (await (
        await fetch(`${ctx1.baseUrl}/oauth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Desktop MCP',
            redirect_uris: ['http://127.0.0.1:9111/cb'],
          }),
        })
      ).json()) as { client_id: string };

      const verifier = 'persist-restart-verifier-0123456789-abcdefghijklm';
      const tx = (await (
        await fetch(`${ctx1.baseUrl}/oauth/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_id: dcr.client_id,
            redirect_uri: 'http://127.0.0.1:9111/cb',
            code_challenge: computeS256CodeChallenge(verifier),
            code_challenge_method: 'S256',
            resource: resourceUrl,
          }),
        })
      ).json()) as { transaction_id: string };

      const chal = (await (
        await fetch(`${ctx1.baseUrl}/oauth/authorize/${tx.transaction_id}/challenge`, {
          headers: {
            Origin: 'http://127.0.0.1:5173',
            Authorization: `Bearer ${browserToken}`,
          },
        })
      ).json()) as { pin: string };

      const approved = (await (
        await fetch(`${ctx1.baseUrl}/oauth/authorize/${tx.transaction_id}/approve`, {
          method: 'POST',
          headers: {
            Origin: 'http://127.0.0.1:5173',
            Authorization: `Bearer ${browserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ pin: chal.pin, owner_did: ownerDid }),
        })
      ).json()) as { code: string };

      const tokens = (await (
        await fetch(`${ctx1.baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code: approved.code,
            client_id: dcr.client_id,
            redirect_uri: 'http://127.0.0.1:9111/cb',
            code_verifier: verifier,
            resource: resourceUrl,
          }),
        })
      ).json()) as { access_token: string; refresh_token: string };
      accessToken = tokens.access_token;
      refreshToken = tokens.refresh_token;

      // Verify pre-restart token works before restart
      const okBefore = await issuer1.verifyAccessToken(accessToken, resourceUrl);
      assert.equal(okBefore.claims.sub, ownerDid);
    } finally {
      await ctx1.close();
      issuer1.close();
    }

    // Reopen OAuthIssuer from the exact same SQLite file (cold restart)
    const issuer2 = createMockOAuthIssuer({ dbPath });
    const ctx2 = await startTestServer({ oauthIssuer: issuer2 });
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
    await rm(dir, { recursive: true, force: true });
  }
});
