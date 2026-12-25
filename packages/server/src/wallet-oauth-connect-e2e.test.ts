import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { executeConnectApproval } from '@enbox/agent';
import {
  type ConnectRequest,
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
} from '@enbox/connect';
import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { mintBrowserToken } from './test-support/http-test-harness.js';
import {
  createWalletIdentityHarness,
  DEFAULT_TEST_ORIGIN,
  exchangeOAuthToken,
  registerTestDcrClient,
  startAuthorizeTx,
  startMcpHttpTestServer,
} from './test-support/mcp-http-harness.js';
import { assertReadOnlyGrants } from './wallet-oauth/transactions/grants.js';
import { WalletConnectError } from './wallet-oauth/wallet-transactions.js';

const TEST_DWN_URL = 'https://wallet-selected.service.test/dwn';
const WALLET_ORIGIN = 'https://orange-enbox-wallet.pages.dev';

async function openRelayRequest(connectUri: string, fetchHeaders?: Record<string, string>) {
  const parsedUri = parseWalletConnectUri(connectUri)!;
  const jweRes = await fetch(parsedUri.requestUri, fetchHeaders ? { headers: fetchHeaders } : undefined);
  const requestJwe = await jweRes.text();
  const openedReq = await ConnectProvider.openRequest({
    jwe: requestJwe,
    decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
  });
  return { parsedUri, jweRes, requestJwe, openedReq };
}

test('@enbox/connect v0.1.30 delegate-read relay transport, SAS handshake, idempotency & replay tombstones', async () => {
  const wallet = await createWalletIdentityHarness({ dwnUrl: TEST_DWN_URL });
  const srv = await startMcpHttpTestServer({
    issuerUrl: 'https://enbox.id',
    didResolver: wallet.harness.agent.did,
    dwnRpcClient: wallet.rpc,
  });

  try {
    const fixedChallenge = 'fixed-challenge-token-for-replay-test-0001';
    const tx = await srv.issuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: srv.baseUrl,
      challengeOverride: fixedChallenge,
    });
    await assert.rejects(
      () =>
        srv.issuer.walletTransactions.beginConnectTransaction({
          mode: 'delegate-read',
          transportBaseUrl: srv.baseUrl,
          challengeOverride: fixedChallenge,
        }),
      err => err instanceof WalletConnectError && err.status === 409 && err.code === 'challenge-already-registered',
    );

    const { parsedUri, jweRes, requestJwe, openedReq } = await openRelayRequest(tx.connectUri, {
      Origin: WALLET_ORIGIN,
    });
    assert.equal(parsedUri.requestUri, tx.authorizeUrl);
    assert.equal(jweRes.status, 200);
    assert.equal(jweRes.headers.get('cache-control'), 'no-store');
    assert.equal(jweRes.headers.get('access-control-allow-origin'), WALLET_ORIGIN);
    assert.equal(openedReq.requestType, 'connect');
    assert.equal(openedReq.authentication?.audience, 'https://enbox.id');
    assert.equal(openedReq.reply.mode, 'direct_post');

    const { responseSigner, ...connectApproval } = await executeConnectApproval({
      agent: wallet.harness.agent,
      providerDid: wallet.ownerDid,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
    const otherHandshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
    const sealedResponse = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: wallet.ownerDid,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });

    const formBody = new URLSearchParams({ state: openedReq.state, id_token: sealedResponse }).toString();
    const callbackUrl = openedReq.reply.callbackUrl;
    const handshakeUrl = new URL('handshake', callbackUrl).toString();
    const postJson = (url: string, body: unknown) =>
      fetch(url, {
        method: 'POST',
        headers: { Origin: WALLET_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const postForm = (body: string) =>
      fetch(callbackUrl, {
        method: 'POST',
        headers: { Origin: WALLET_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body,
      });

    // Callback before handshake -> 409; handshake 201 -> idempotent 200 -> conflict 409 -> matching 3 SAS symbols
    assert.equal((await postForm(formBody)).status, 409);
    const hs1 = await postJson(handshakeUrl, { state: openedReq.state, walletEpk: handshake.walletEpk });
    assert.equal(hs1.status, 201);
    assert.deepEqual(await hs1.json(), { received: true });
    assert.equal(
      (await postJson(handshakeUrl, { state: openedReq.state, walletEpk: handshake.walletEpk })).status,
      200,
    );
    assert.equal(
      (await postJson(handshakeUrl, { state: openedReq.state, walletEpk: otherHandshake.walletEpk })).status,
      409,
    );
    assert.deepEqual(
      srv.issuer.walletTransactions.getTransactionStatus(tx.transactionId).verificationSymbols,
      handshake.symbols,
    );

    // Callback 201 -> idempotent 201 -> conflict 409 -> JWE endpoint 410
    const cb1 = await postForm(formBody);
    assert.equal(cb1.status, 201);
    assert.deepEqual(await cb1.json(), { received: true });
    assert.equal((await postForm(formBody)).status, 201);

    const conflictingJwe = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: wallet.ownerDid,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: otherHandshake.walletEpk,
    });
    assert.equal(
      (await postForm(new URLSearchParams({ state: openedReq.state, id_token: conflictingJwe }).toString())).status,
      409,
    );
    assert.equal((await fetch(parsedUri.requestUri)).status, 410);

    // Verify once & consume atomically -> complete endpoint reports completed
    const verified = await srv.issuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    assert.equal(verified.session.ownerDid, wallet.ownerDid);
    assert.equal(verified.session.mode, 'delegate-read');
    assert.equal(
      srv.issuer.walletTransactions.consumeVerifiedTransaction({
        transactionId: tx.transactionId,
        requireConfirmation: false,
      }).session.ownerDid,
      wallet.ownerDid,
    );
    const completeRes = await fetch(`${srv.baseUrl}/wallet/connect/complete/${openedReq.state}`);
    assert.equal(completeRes.status, 200);
    assert.deepEqual(await completeRes.json(), { completed: true });

    // 5-attempt exhaustion when response is sealed with mismatched handshakeKey -> 429 verification-attempts-exhausted
    const txExhaust = await srv.issuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: srv.baseUrl,
    });
    const { requestJwe: jweExhaust, openedReq: openedExhaust } = await openRelayRequest(txExhaust.connectUri);
    assert.equal(openedExhaust.reply.mode, 'direct_post');
    const { responseSigner: exhaustSigner, ...exhaustApproval } = await executeConnectApproval({
      agent: wallet.harness.agent,
      providerDid: wallet.ownerDid,
      request: openedExhaust,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const realExhaustHs = await createConnectVerificationHandshake({ request: openedExhaust, requestJwe: jweExhaust });
    const wrongExhaustHs = await createConnectVerificationHandshake({ request: openedExhaust, requestJwe: jweExhaust });
    await postRelayHandshake({
      callbackUrl: openedExhaust.reply.callbackUrl,
      state: openedExhaust.state,
      walletEpk: realExhaustHs.walletEpk,
    });
    const sealedExhaust = await ConnectProvider.sealApprovedResponse({
      request: openedExhaust,
      providerDid: wallet.ownerDid,
      approval: exhaustApproval,
      signer: exhaustSigner,
      handshakeKey: wrongExhaustHs.walletEpk,
    });
    assert.equal(
      (
        await fetch(openedExhaust.reply.callbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ state: openedExhaust.state, id_token: sealedExhaust }).toString(),
        })
      ).status,
      201,
    );
    for (let i = 1; i <= 5; i++) {
      await assert.rejects(
        () => srv.issuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: txExhaust.transactionId }),
        err => err instanceof WalletConnectError && (i < 5 ? err.status === 401 : err.status === 429),
      );
    }
    await assert.rejects(
      () => srv.issuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: txExhaust.transactionId }),
      err => err instanceof WalletConnectError && err.status === 429 && err.code === 'verification-attempts-exhausted',
    );
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('Full OAuth 2.1 + @enbox/connect delegate-read E2E with encrypted remote DWN reads, purge tombstones, staging & revocation', async () => {
  const wallet = await createWalletIdentityHarness({ dwnUrl: TEST_DWN_URL, withEnbox: true });
  const srv = await startMcpHttpTestServer({ didResolver: wallet.harness.agent.did, dwnRpcClient: wallet.rpc });
  const aliceEnbox = wallet.enbox!;
  const nowIso = new Date().toISOString();

  try {
    // Seed real X25519-encrypted BriandProtocol memories, purge tombstone, and conversation
    const activeMem = await aliceEnbox.using(BriandProtocol).records.create('memory', {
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
    const purgedMem = await aliceEnbox.using(BriandProtocol).records.create('memory', {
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
    await aliceEnbox.using(BriandProtocol).records.create('purge', {
      tags: { key: `purge:${purgedMem.id}` },
      data: {
        schemaVersion: 1,
        purgeId: `purge-${purgedMem.id}`,
        targetType: 'memory',
        targetDigest: await purgeTargetDigest('memory', purgedMem.id),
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

    const redirectUri = 'http://127.0.0.1:54321/callback';
    const clientId = await registerTestDcrClient(srv.baseUrl, 'Claude Code CLI', redirectUri);
    const tx = await startAuthorizeTx(srv.baseUrl, {
      clientId,
      redirectUri,
      state: 'oauth-state-xyz',
      scope: 'memory:read memory:propose session:read',
    });

    const { requestJwe, openedReq } = await openRelayRequest(tx.walletUri);
    assert.equal(openedReq.reply.mode, 'direct_post');
    const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
    await postRelayHandshake({
      callbackUrl: openedReq.reply.callbackUrl,
      state: openedReq.state,
      walletEpk: handshake.walletEpk,
    });

    const statusJson = (await (await fetch(`${srv.baseUrl}/oauth/authorize/${tx.txId}/status`)).json()) as {
      verification_symbols: unknown;
      has_wallet_response: boolean;
    };
    assert.equal(statusJson.has_wallet_response, false);
    assert.deepEqual(statusJson.verification_symbols, handshake.symbols);

    // Pre-approval browser submit renders friendly retry HTML containing all 3 verification symbols
    const pendingRes = await tx.postVerify({}, { headers: { Accept: 'text/html,application/xhtml+xml' } });
    assert.equal(pendingRes.status, 409);
    assert.match(pendingRes.headers.get('content-type') || '', /text\/html/);
    const pendingHtml = await pendingRes.text();
    assert.match(pendingHtml, /Finish matching the 3 symbols/i);
    for (const sym of handshake.symbols) assert.ok(pendingHtml.includes(sym.label));

    const { responseSigner, ...connectApproval } = await executeConnectApproval({
      agent: wallet.harness.agent,
      providerDid: wallet.ownerDid,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const sealedApproval = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: wallet.ownerDid,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });
    assert.equal(
      (
        await fetch(openedReq.reply.callbackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ state: openedReq.state, id_token: sealedApproval }).toString(),
        })
      ).status,
      201,
    );

    const verifyRes = await tx.postVerify();
    assert.equal(verifyRes.status, 303);
    const redirectUrl = new URL(verifyRes.headers.get('location') ?? '');
    assert.equal(redirectUrl.searchParams.get('state'), 'oauth-state-xyz');
    const tok = await exchangeOAuthToken<{ access_token: string; refresh_token: string }>(srv.baseUrl, {
      grant_type: 'authorization_code',
      code: redirectUrl.searchParams.get('code')!,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: tx.codeVerifier,
      resource: `${srv.baseUrl}/mcp`,
    });
    assert.equal(tok.status, 200);
    assert.ok(tok.body.access_token && tok.body.refresh_token);

    // Real encrypted DWN memory_recall (honoring purge tombstone), session_search, and memory_propose queueing without direct DWN write
    const recall = await srv.callTool(
      tok.body.access_token,
      'memory_recall',
      { query: 'Bun TypeScript Jenkins', limit: 10 },
      { id: 10 },
    );
    const recalledIds = ((recall.body.result?.structuredContent?.memories as Array<{ id: string }>) ?? []).map(
      r => r.id,
    );
    assert.ok(recalledIds.includes(activeMem.id));
    assert.equal(recalledIds.includes(purgedMem.id), false);

    const sessSearch = await srv.callTool(
      tok.body.access_token,
      'session_search',
      { query: 'bubblewrap', limit: 5 },
      { id: 11 },
    );
    const sessions = (sessSearch.body.result?.structuredContent?.sessions as Array<{ title: string }>) ?? [];
    assert.equal(sessions.length, 1);
    assert.match(sessions[0]!.title, /Split-plane Fly Machine/);

    assert.equal(
      (
        await srv.callTool(
          tok.body.access_token,
          'memory_propose',
          {
            content: 'Uses @enbox/connect v0.1.29 relay transport for OAuth 2.1 MCP enrollment.',
            category: 'project',
            kind: 'fact',
            idempotencyKey: 'e2e-prop-1',
          },
          { id: 12 },
        )
      ).status,
      200,
    );
    assert.equal((await aliceEnbox.using(BriandProtocol).records.query('memory')).records.length, 2);

    // Owner inspects /api/connectors & background jobs, then revokes connector -> 401 with resource_metadata
    const { token: browserToken } = await mintBrowserToken(srv.baseUrl, { owner: wallet.identity.did });
    const authHeaders = { Origin: DEFAULT_TEST_ORIGIN, Authorization: `Bearer ${browserToken}` };
    const listBody = (await (await fetch(`${srv.baseUrl}/api/connectors`, { headers: authHeaders })).json()) as {
      connectors: unknown[];
      serverProposals?: unknown;
    };
    assert.equal(listBody.connectors.length, 1);
    assert.equal(listBody.serverProposals, undefined);
    const pendingJob = srv.workspace.coordinator.jobs.list(wallet.ownerDid).find(j => j.kind === 'memory.propose');
    assert.ok(pendingJob && pendingJob.origin?.channel === 'mcp');

    const createdEntry = srv.grants.getConnectorByClient(wallet.ownerDid, clientId)!;
    assert.equal(
      (
        await fetch(`${srv.baseUrl}/api/connectors/${createdEntry.entryId}/revoke`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      200,
    );
    const afterRevoke = await srv.callTool(tok.body.access_token, 'memory_recall', { query: 'Bun' }, { id: 13 });
    assert.equal(afterRevoke.status, 401);
    assert.match(afterRevoke.headers.get('www-authenticate') || '', /resource_metadata=/);
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('delegate-read OAuth connect requests only Briand + Profile and rejects unrequested collection grants', async () => {
  const wallet = await createWalletIdentityHarness({ name: 'Alice Core', dwnUrl: TEST_DWN_URL });
  const srv = await startMcpHttpTestServer({
    issuerUrl: 'https://enbox.id',
    didResolver: wallet.harness.agent.did,
    dwnRpcClient: wallet.rpc,
  });
  const belongingsBundle = PROTOCOL_CATALOG.find(b => b.id === 'belongings')!;
  const belongingsUri = belongingsBundle.definition.module;

  try {
    const tx = await srv.issuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: srv.baseUrl,
    });
    const { openedReq } = await openRelayRequest(tx.connectUri);
    assert.deepEqual(
      new Set(openedReq.permissionRequests.map(r => r.moduleDefinition.module)),
      new Set([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI]),
    );

    const forgedReq: ConnectRequest = {
      ...openedReq,
      permissionRequests: [
        ...openedReq.permissionRequests,
        {
          moduleDefinition: belongingsBundle.definition as never,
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
      agent: wallet.harness.agent,
      providerDid: wallet.ownerDid,
      request: forgedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    assert.throws(
      () =>
        assertReadOnlyGrants(
          forgedApproval.delegateGrants!,
          forgedApproval.sessionRevocations ?? [],
          new Set([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI]),
          wallet.ownerDid,
          forgedApproval.delegatePortableDid!.uri,
        ),
      /was not requested/,
    );
  } finally {
    await srv.close();
    await wallet.close();
  }
});
