import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { Enbox } from '@enbox/api';
import {
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
  type ConnectRequest,
} from '@enbox/connect';
import { BriandProtocol, BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { assertReadOnlyGrants } from './wallet-oauth/transactions/grants.js';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { createInProcessDwnRpc } from './test-support/background-dwn-harness.js';
import { mintBrowserToken, startHttpServer } from './test-support/http-test-harness.js';
import { OAuthIssuer, computeS256CodeChallenge } from './wallet-oauth/oidc-issuer.js';
import { WalletConnectError } from './wallet-oauth/wallet-transactions.js';

const TEST_MASTER_KEY = 'e2e-wallet-connect-master-key-minimum-32-bytes!!';
const TEST_DWN_URL = 'https://wallet-selected.service.test/dwn';

test('@enbox/connect v0.1.30 delegate-read relay transport, SAS handshake, idempotency & replay tombstones', async () => {
  const testDir = await mkdtemp(join(tmpdir(), 'enbox-connect-auth-e2e-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: testDir,
  });
  await harness.createAgentDid({ publish: false });
  const inProcessRpc = createInProcessDwnRpc(harness);
  harness.agent.rpc = inProcessRpc;
  const alice = await harness.createIdentity({
    name: 'Alice',
    publish: false,
    testDwnUrls: [TEST_DWN_URL],
  });

  const auth = new InferenceAuth({
    managementVerifier: async () => true,
    audience: ['http://127.0.0.1:5173'],
    secure: false,
  });
  const oauthIssuer = new OAuthIssuer({
    masterKey: TEST_MASTER_KEY,
    issuerUrl: 'https://enbox.id',
    didResolver: harness.agent.did,
  });
  const app = createApp({
    auth,
    origin: 'http://127.0.0.1:5173',
    oauthIssuer,
    didResolver: harness.agent.did,
    dwnRpcClient: inProcessRpc,
  });
  const { server, baseUrl, close: closeServer } = await startHttpServer(app);

  try {
    const fixedChallenge = 'fixed-challenge-token-for-replay-test-0001';
    const tx = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: baseUrl,
      challengeOverride: fixedChallenge,
    });

    // Duplicate challenge is blocked immediately by wallet_transport_indexes UNIQUE constraint
    await assert.rejects(
      () =>
        oauthIssuer.walletTransactions.beginConnectTransaction({
          mode: 'delegate-read',
          transportBaseUrl: baseUrl,
          challengeOverride: fixedChallenge,
        }),
      (err: unknown) =>
        err instanceof WalletConnectError && err.status === 409 && err.code === 'challenge-already-registered',
    );

    const parsedUri = parseWalletConnectUri(tx.connectUri);
    assert.ok(parsedUri, 'Expected fragment-only connectUri parseable by @enbox/connect');
    assert.equal(parsedUri.requestUri, tx.authorizeUrl);

    // Fetch sealed request JWE over public relay route
    const jweRes = await fetch(parsedUri.requestUri, {
      headers: { Origin: 'https://orange-enbox-wallet.pages.dev' },
    });
    assert.equal(jweRes.status, 200);
    assert.equal(jweRes.headers.get('cache-control'), 'no-store');
    assert.equal(jweRes.headers.get('access-control-allow-origin'), 'https://orange-enbox-wallet.pages.dev');
    const requestJwe = await jweRes.text();

    const openedReq = await ConnectProvider.openRequest({
      jwe: requestJwe,
      decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
    });
    assert.equal(openedReq.requestType, 'connect');
    assert.equal(openedReq.authentication?.audience, 'https://enbox.id');

    const { responseSigner, ...connectApproval } = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });

    const handshake = await createConnectVerificationHandshake({
      request: openedReq,
      requestJwe,
    });
    const otherHandshake = await createConnectVerificationHandshake({
      request: openedReq,
      requestJwe,
    });

    const sealedResponse = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });

    const formBody = new URLSearchParams({
      state: openedReq.state,
      id_token: sealedResponse,
    }).toString();

    assert.equal(openedReq.reply.mode, 'direct_post');
    const callbackUrl = openedReq.reply.callbackUrl;
    const handshakeUrl = new URL('handshake', callbackUrl).toString();

    // Callback before SAS handshake -> 409 handshake-required
    const cbBeforeHandshake = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: formBody,
    });
    assert.equal(cbBeforeHandshake.status, 409);

    // First handshake -> 201
    const hsRes1 = await fetch(handshakeUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state: openedReq.state, walletEpk: handshake.walletEpk }),
    });
    assert.equal(hsRes1.status, 201);
    assert.deepEqual(await hsRes1.json(), { received: true });

    // Identical handshake retry -> 200 idempotent
    const hsRes2 = await fetch(handshakeUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state: openedReq.state, walletEpk: handshake.walletEpk }),
    });
    assert.equal(hsRes2.status, 200);

    // Conflicting handshake key for same state -> 409
    const hsConflict = await fetch(handshakeUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state: openedReq.state, walletEpk: otherHandshake.walletEpk }),
    });
    assert.equal(hsConflict.status, 409);

    // Independently derived SAS verification symbols match the wallet's 3 symbols exactly
    const txStatusAfterHandshake = oauthIssuer.walletTransactions.getTransactionStatus(tx.transactionId);
    assert.deepEqual(txStatusAfterHandshake.verificationSymbols, handshake.symbols);

    // First callback -> 201
    const cbRes1 = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: formBody,
    });
    assert.equal(cbRes1.status, 201);
    assert.deepEqual(await cbRes1.json(), { received: true });

    // Identical callback retry -> 201 idempotent
    const cbRes2 = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody,
    });
    assert.equal(cbRes2.status, 201);

    // Conflicting callback payload for same state -> 409
    const conflictingJwe = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: otherHandshake.walletEpk,
    });
    const cbConflict = await fetch(callbackUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        state: openedReq.state,
        id_token: conflictingJwe,
      }).toString(),
    });
    assert.equal(cbConflict.status, 409);

    // Authorize JWE endpoint returns 410 once callback is received
    const jweAfterCb = await fetch(parsedUri.requestUri);
    assert.equal(jweAfterCb.status, 410);

    // Verify handshake-bound response once, then consume verified transaction atomically
    const verified = await oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
      transactionId: tx.transactionId,
    });
    assert.equal(verified.session.ownerDid, alice.did.uri);
    assert.equal(verified.session.mode, 'delegate-read');

    const completed = oauthIssuer.walletTransactions.consumeVerifiedTransaction({
      transactionId: tx.transactionId,
      requireConfirmation: false,
    });
    assert.equal(completed.session.ownerDid, alice.did.uri);

    const completeRes = await fetch(`${baseUrl}/wallet/connect/complete/${openedReq.state}`);
    assert.equal(completeRes.status, 200);
    assert.deepEqual(await completeRes.json(), { completed: true });

    // Verify 5-attempt exhaustion when a response is sealed with a mismatched handshakeKey
    const txExhaust = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: baseUrl,
    });
    const parsedExhaust = parseWalletConnectUri(txExhaust.connectUri)!;
    const jweExhaust = await (await fetch(parsedExhaust.requestUri)).text();
    const openedExhaust = await ConnectProvider.openRequest({
      jwe: jweExhaust,
      decryption: { mode: 'dir', requestKey: parsedExhaust.encryptionKey },
    });
    const { responseSigner: exhaustSigner, ...exhaustApproval } = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: openedExhaust,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const realExhaustHandshake = await createConnectVerificationHandshake({
      request: openedExhaust,
      requestJwe: jweExhaust,
    });
    const wrongExhaustHandshake = await createConnectVerificationHandshake({
      request: openedExhaust,
      requestJwe: jweExhaust,
    });
    assert.equal(openedExhaust.reply.mode, 'direct_post');
    await postRelayHandshake({
      callbackUrl: openedExhaust.reply.callbackUrl,
      state: openedExhaust.state,
      walletEpk: realExhaustHandshake.walletEpk,
    });
    const sealedExhaust = await ConnectProvider.sealApprovedResponse({
      request: openedExhaust,
      providerDid: alice.did.uri,
      approval: exhaustApproval,
      signer: exhaustSigner,
      handshakeKey: wrongExhaustHandshake.walletEpk,
    });
    const cbExhaust = await fetch(openedExhaust.reply.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        state: openedExhaust.state,
        id_token: sealedExhaust,
      }).toString(),
    });
    assert.equal(cbExhaust.status, 201);

    for (let i = 1; i <= 5; i++) {
      await assert.rejects(
        () =>
          oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
            transactionId: txExhaust.transactionId,
          }),
        (err: unknown) => err instanceof WalletConnectError && (i < 5 ? err.status === 401 : err.status === 429),
      );
    }

    // Attempt 6 must still fail 429 verification-attempts-exhausted with secrets purged
    await assert.rejects(
      () =>
        oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
          transactionId: txExhaust.transactionId,
        }),
      (err: unknown) =>
        err instanceof WalletConnectError && err.status === 429 && err.code === 'verification-attempts-exhausted',
    );
  } finally {
    await app.locals.mcpRegistry?.close();
    await app.locals.coordinator?.close();
    oauthIssuer.close();
    server.closeAllConnections();
    await closeServer();
    await (harness.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await harness.closeStorage();
    await rm(testDir, { recursive: true, force: true });
  }
});

test('Full OAuth 2.1 + @enbox/connect delegate-read E2E with encrypted remote DWN reads, purge tombstones, staging & revocation', async () => {
  const testDir = await mkdtemp(join(tmpdir(), 'enbox-connect-delegate-e2e-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: testDir,
  });
  await harness.createAgentDid({ publish: false });
  const inProcessRpc = createInProcessDwnRpc(harness);
  harness.agent.rpc = inProcessRpc;
  const alice = await harness.createIdentity({
    name: 'Alice',
    publish: false,
    testDwnUrls: [TEST_DWN_URL],
  });

  // Populate Alice's DWN with real X25519-encrypted BriandProtocol records
  const aliceEnbox = new Enbox({
    agent: harness.agent,
    connectedDid: alice.did.uri,
  });
  const nowIso = new Date().toISOString();

  const activeMemRecord = await aliceEnbox.using(BriandProtocol).records.create('memory', {
    data: {
      content: 'Prefers Bun test runner and strict TypeScript compiler checks.',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      confidence: 0.96,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });

  const purgedMemRecord = await aliceEnbox.using(BriandProtocol).records.create('memory', {
    data: {
      content: 'Legacy Jenkins token workflow that was purged by owner.',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      confidence: 0.85,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });

  const purgedDigest = await purgeTargetDigest('memory', purgedMemRecord.id);
  await aliceEnbox.using(BriandProtocol).records.create('purge', {
    tags: { key: `purge:${purgedMemRecord.id}` },
    data: {
      schemaVersion: 1,
      purgeId: `purge-${purgedMemRecord.id}`,
      targetType: 'memory',
      targetDigest: purgedDigest,
      cascadedDigests: [],
      createdAt: nowIso,
    },
  });

  await aliceEnbox.using(BriandProtocol).records.create('conversation', {
    data: {
      title: 'Split-plane Fly Machine architecture review',
      summary: 'Confirmed single-tenant worker machines with bubblewrap isolation and wallet OAuth.',
      updatedAt: nowIso,
    },
  });

  const auth = new InferenceAuth({
    managementVerifier: async () => true,
    audience: ['http://127.0.0.1:5173'],
    secure: false,
  });
  const oauthIssuer = new OAuthIssuer({
    masterKey: TEST_MASTER_KEY,
    didResolver: harness.agent.did,
  });
  const app = createApp({
    auth,
    origin: 'http://127.0.0.1:5173',
    oauthIssuer,
    didResolver: harness.agent.did,
    dwnRpcClient: inProcessRpc,
  });
  const { server, baseUrl, close: closeServer } = await startHttpServer(app);

  try {
    // 1. Register OAuth 2.1 DCR client
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code CLI',
        redirect_uris: ['http://127.0.0.1:54321/callback'],
      }),
    });
    assert.equal(regRes.status, 201);
    const client = (await regRes.json()) as { client_id: string };

    // 2. Initiate standard OAuth 2.1 GET /oauth/authorize?format=json with S256 PKCE
    const codeVerifier = 'v'.repeat(64);
    const codeChallenge = computeS256CodeChallenge(codeVerifier);
    const resourceUrl = `${baseUrl}/mcp`;
    const authzUrl = new URL(`${baseUrl}/oauth/authorize`);
    authzUrl.searchParams.set('format', 'json');
    authzUrl.searchParams.set('client_id', client.client_id);
    authzUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:54321/callback');
    authzUrl.searchParams.set('response_type', 'code');
    authzUrl.searchParams.set('code_challenge', codeChallenge);
    authzUrl.searchParams.set('code_challenge_method', 'S256');
    authzUrl.searchParams.set('resource', resourceUrl);
    authzUrl.searchParams.set('state', 'oauth-state-xyz');
    authzUrl.searchParams.set('scope', 'memory:read memory:propose session:read');

    const authzRes = await fetch(authzUrl);
    assert.equal(authzRes.status, 200);
    const authzJson = (await authzRes.json()) as {
      transaction_id: string;
      wallet_uri: string;
      request_uri: string;
    };
    assert.ok(authzJson.transaction_id);

    // 3. Wallet opens request, publishes SAS handshake, verifies matching 3 symbols via /status, runs executeConnectApproval, and posts callback
    const parsedWalletUri = parseWalletConnectUri(authzJson.wallet_uri);
    assert.ok(parsedWalletUri);

    const requestJwe = await (await fetch(parsedWalletUri.requestUri)).text();
    const openedReq = await ConnectProvider.openRequest({
      jwe: requestJwe,
      decryption: { mode: 'dir', requestKey: parsedWalletUri.encryptionKey },
    });
    assert.equal(openedReq.requestType, 'connect');
    assert.equal(openedReq.reply.mode, 'direct_post');

    const handshake = await createConnectVerificationHandshake({
      request: openedReq,
      requestJwe,
    });
    await postRelayHandshake({
      callbackUrl: openedReq.reply.callbackUrl,
      state: openedReq.state,
      walletEpk: handshake.walletEpk,
    });

    const statusRes = await fetch(`${baseUrl}/oauth/authorize/${authzJson.transaction_id}/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      verification_symbols: Array<{ id: number; emoji: string; label: string }>;
      has_wallet_response: boolean;
    };
    assert.equal(statusJson.has_wallet_response, false);
    assert.deepEqual(statusJson.verification_symbols, handshake.symbols);

    // 4a. Submitting browser HTML form before wallet approval renders friendly retry HTML with the 3 symbols
    const pendingHtmlRes = await fetch(`${baseUrl}/oauth/authorize/${authzJson.transaction_id}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml',
      },
      body: '',
    });
    assert.equal(pendingHtmlRes.status, 409);
    assert.match(pendingHtmlRes.headers.get('content-type') || '', /text\/html/);
    const pendingHtml = await pendingHtmlRes.text();
    assert.match(pendingHtml, /Finish matching the 3 symbols/i);
    for (const symbol of handshake.symbols) {
      assert.ok(pendingHtml.includes(symbol.label), `Expected symbol label ${symbol.label} in HTML`);
    }

    const approvalResult = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const { responseSigner, ...connectApproval } = approvalResult;
    const sealedApproval = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });

    const cbRes = await fetch(openedReq.reply.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        state: openedReq.state,
        id_token: sealedApproval,
      }).toString(),
    });
    assert.equal(cbRes.status, 201);

    // 4b. Complete verified SAS handshake at /oauth/authorize/:txId/verify -> get authorization code
    const verifyRes = await fetch(`${baseUrl}/oauth/authorize/${authzJson.transaction_id}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(verifyRes.status, 200);
    const verifiedJson = (await verifyRes.json()) as {
      code: string;
      state: string;
      owner_did: string;
      entry_id: string;
      grant_generation: number;
    };
    assert.equal(verifiedJson.owner_did, alice.did.uri);
    assert.equal(verifiedJson.state, 'oauth-state-xyz');

    // 5. Exchange authorization code + PKCE verifier at POST /oauth/token
    const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: verifiedJson.code,
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:54321/callback',
        code_verifier: codeVerifier,
        resource: resourceUrl,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
    };
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    // 6. Call Streamable HTTP POST /mcp -> memory_recall decrypts real X25519 DWN memory & honors purge tombstone
    const recallRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'memory_recall',
          arguments: { query: 'Bun TypeScript Jenkins', limit: 10 },
        },
      }),
    });
    assert.equal(recallRes.status, 200);
    const recallRpc = (await recallRes.json()) as {
      result: { structuredContent: { memories: Array<{ id: string; content: string }> } };
    };
    const recalledIds = recallRpc.result.structuredContent.memories.map(r => r.id);
    assert.ok(
      recalledIds.includes(activeMemRecord.id),
      'Expected encrypted active memory to be decrypted from Alice DWN via delegated session',
    );
    assert.ok(
      !recalledIds.includes(purgedMemRecord.id),
      'Expected purged memory to be suppressed by encrypted DataProtocol purge tombstone',
    );

    // 7. Call POST /mcp -> session_search decrypts Alice's encrypted conversation record
    const sessSearchRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'session_search',
          arguments: { query: 'bubblewrap', limit: 5 },
        },
      }),
    });
    assert.equal(sessSearchRes.status, 200);
    const sessRpc = (await sessSearchRes.json()) as {
      result: { structuredContent: { sessions: Array<{ title: string; summary: string }> } };
    };
    assert.equal(sessRpc.result.structuredContent.sessions.length, 1);
    assert.match(sessRpc.result.structuredContent.sessions[0].title, /Split-plane Fly Machine/);

    // 8. Call POST /mcp -> memory_propose stages proposal in SQLite without mutating Alice's DWN directly
    const proposeRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'memory_propose',
          arguments: {
            content: 'Uses @enbox/connect v0.1.29 relay transport for OAuth 2.1 MCP enrollment.',
            category: 'project',
            kind: 'fact',
            idempotencyKey: 'e2e-prop-1',
          },
        },
      }),
    });
    assert.equal(proposeRes.status, 200);

    const directDwnMemoriesAfterPropose = await aliceEnbox.using(BriandProtocol).records.query('memory');
    assert.equal(
      directDwnMemoriesAfterPropose.records.length,
      2,
      'Without background permission, MCP memory_propose queues work and cannot write to the owner DWN',
    );

    // 9. Alice's authenticated browser inspects /api/connectors and revokes connector
    const { ownerDid: aliceTokenOwner, token: aliceBrowserToken } = await mintBrowserToken(baseUrl, {
      owner: alice.did,
    });
    assert.equal(aliceTokenOwner, alice.did.uri);
    const listRes = await fetch(`${baseUrl}/api/connectors`, {
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${aliceBrowserToken}`,
      },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      connectors: Array<{ entryId: string }>;
      serverProposals?: unknown;
    };
    assert.equal(listBody.connectors.length, 1);
    assert.equal(listBody.serverProposals, undefined, 'legacy SQLite proposal staging is removed');
    const pending = app.locals.backgroundWorkspace.coordinator.jobs
      .list(alice.did.uri)
      .find((job: any) => job.kind === 'memory.propose');
    assert.ok(pending);
    assert.equal(pending.origin.channel, 'mcp');
    assert.ok(['queued', 'running', 'waiting_permission'].includes(pending.status));

    // Revoke connector -> evicts live DelegatedDwnSessionPool handle and invalidates OAuth access token
    const revokeRes = await fetch(`${baseUrl}/api/connectors/${verifiedJson.entry_id}/revoke`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${aliceBrowserToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(revokeRes.status, 200);

    const mcpAfterRevoke = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'memory_recall', arguments: { query: 'Bun' } },
      }),
    });
    assert.equal(mcpAfterRevoke.status, 401);
    assert.match(mcpAfterRevoke.headers.get('www-authenticate') || '', /resource_metadata=/);
  } finally {
    aliceEnbox.close();
    await app.locals.mcpRegistry?.close();
    await app.locals.coordinator?.close();
    oauthIssuer.close();
    server.closeAllConnections();
    await closeServer();
    await (harness.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await harness.closeStorage();
    await rm(testDir, { recursive: true, force: true });
  }
});

test('Batch 1 Fix 3: transitive `uses` dependency (devices/v1 -> belongings/v1) passes verifyConnectResponsePayload with Modules.Query only', async () => {
  const testDir = await mkdtemp(join(tmpdir(), 'enbox-connect-transitive-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: testDir,
  });
  await harness.createAgentDid({ publish: false });
  const inProcessRpc = createInProcessDwnRpc(harness);
  harness.agent.rpc = inProcessRpc;
  const alice = await harness.createIdentity({
    name: 'Alice Devices',
    publish: false,
    testDwnUrls: [TEST_DWN_URL],
  });

  const devicesBundle = PROTOCOL_CATALOG.find(b => b.id === 'devices')!;
  const belongingsBundle = PROTOCOL_CATALOG.find(b => b.id === 'belongings')!;
  const devicesUri = devicesBundle.definition.module;
  const belongingsUri = belongingsBundle.definition.module;

  const oauthIssuer = new OAuthIssuer({
    masterKey: TEST_MASTER_KEY,
    issuerUrl: 'https://enbox.id',
    didResolver: harness.agent.did,
  });
  const app = createApp({
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    origin: 'http://127.0.0.1:5173',
    oauthIssuer,
    didResolver: harness.agent.did,
    dwnRpcClient: inProcessRpc,
  });
  const { server, baseUrl, close: closeServer } = await startHttpServer(app);

  try {
    const tx = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      scopeProtocols: ['devices'],
      transportBaseUrl: baseUrl,
    });
    const parsedUri = parseWalletConnectUri(tx.connectUri)!;
    const requestJwe = await (await fetch(parsedUri.requestUri)).text();
    const openedReq = await ConnectProvider.openRequest({
      jwe: requestJwe,
      decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
    });

    // Verify request includes belongings/v1 with Modules.Query ONLY
    const belongingsReq = openedReq.permissionRequests.find(r => r.moduleDefinition.module === belongingsUri);
    assert.ok(belongingsReq, 'expected transitive belongings/v1 permission request');
    assert.ok(
      belongingsReq.permissionScopes.every(
        s => s.interface === DwnInterfaceName.Modules && s.method === DwnMethodName.Query,
      ),
      'transitive dependency must request Modules.Query only',
    );

    const { responseSigner, ...connectApproval } = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
    assert.equal(openedReq.reply.mode, 'direct_post');
    await postRelayHandshake({
      callbackUrl: openedReq.reply.callbackUrl,
      state: openedReq.state,
      walletEpk: handshake.walletEpk,
    });
    const sealedResponse = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });
    const cbRes = await fetch(openedReq.reply.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: openedReq.state, id_token: sealedResponse }).toString(),
    });
    assert.equal(cbRes.status, 201);

    // verifyWalletCallbackOnce -> verifyConnectResponsePayload must succeed cleanly
    const verified = await oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
      transactionId: tx.transactionId,
    });
    assert.equal(verified.ownerDid, alice.did.uri);
    assert.deepEqual(
      new Set(verified.session.scopeProtocols),
      new Set([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI, devicesUri]),
      'scopeProtocols must remain scoped to direct requested modules only (excluding transitive belongings/v1)',
    );

    // Security invariant: a Records.Read grant for a transitive-only module MUST still be rejected!
    const forgedReq: ConnectRequest = {
      ...openedReq,
      permissionRequests: [
        ...openedReq.permissionRequests.filter(r => r.moduleDefinition.module !== belongingsUri),
        {
          moduleDefinition: belongingsReq.moduleDefinition,
          permissionScopes: [
            {
              module: belongingsUri,
              interface: DwnInterfaceName.Modules as const,
              method: DwnMethodName.Query as const,
            },
            {
              module: belongingsUri,
              interface: DwnInterfaceName.Records as const,
              method: DwnMethodName.Read as const,
            },
          ],
        },
      ],
    };
    const forgedApproval = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: forgedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    assert.throws(
      () =>
        assertReadOnlyGrants(
          forgedApproval.delegateGrants!,
          forgedApproval.sessionRevocations ?? [],
          new Set([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI, devicesUri]),
          alice.did.uri,
          forgedApproval.delegatePortableDid!.uri,
          new Set([belongingsUri]),
        ),
      /was not requested/,
      'Records.Read grant for transitive dependency must be rejected',
    );
  } finally {
    await app.locals.mcpRegistry?.close();
    await app.locals.coordinator?.close();
    oauthIssuer.close();
    server.closeAllConnections();
    await closeServer();
    await (harness.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await harness.closeStorage();
    await rm(testDir, { recursive: true, force: true });
  }
});
