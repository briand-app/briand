import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import {
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
} from '@enbox/connect';
import { X25519 } from '@enbox/crypto';
import { Enbox } from '@enbox/api';
import type {
  DidRpcRequest,
  DidRpcResponse,
  DwnReplicationApplyRequest,
  DwnRpcRequest,
  DwnRpcResponse,
  EnboxRpc,
  ServerInfo,
} from '@enbox/dwn-clients';
import { DataStream, type GenericMessage, type ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import { AssistantProtocol } from '@briand/shared/protocol';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'oauth-popup-flow-master-key-32-bytes-ok!';
const WALLET_ORIGIN = 'https://wallet.enbox.id';

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function toDataStream(data: unknown): Promise<ReadableStream<Uint8Array> | undefined> {
  if (data === undefined || data === null) return undefined;
  if (data instanceof Uint8Array) return DataStream.fromBytes(data);
  if (data instanceof ArrayBuffer) return DataStream.fromBytes(new Uint8Array(data));
  if (typeof Blob !== 'undefined' && data instanceof Blob)
    return DataStream.fromBytes(new Uint8Array(await data.arrayBuffer()));
  if (typeof data === 'string') return DataStream.fromBytes(new TextEncoder().encode(data));
  return DataStream.fromBytes(await DataStream.toBytes(data as ReadableStream<Uint8Array>));
}

function createInProcessDwnRpc(harness: PlatformAgentTestHarness): EnboxRpc {
  return {
    get transportProtocols() {
      return ['http:', 'https:'];
    },
    async sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
      const msg =
        request.message && typeof (request.message as { toJSON?: () => unknown }).toJSON === 'function'
          ? (() => {
              const s = (request.message as { toJSON: () => unknown }).toJSON();
              return (typeof s === 'string' ? JSON.parse(s) : s) as GenericMessage;
            })()
          : (structuredClone(request.message) as GenericMessage);
      const dataStream = await toDataStream(request.data);
      return (await harness.dwn.processMessage(
        request.targetDid,
        msg,
        dataStream ? { dataStream } : undefined,
      )) as DwnRpcResponse;
    },
    async applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
      const msg =
        request.message && typeof (request.message as { toJSON?: () => unknown }).toJSON === 'function'
          ? (() => {
              const s = (request.message as { toJSON: () => unknown }).toJSON();
              return (typeof s === 'string' ? JSON.parse(s) : s) as GenericMessage;
            })()
          : (structuredClone(request.message) as GenericMessage);
      const dataStream = await toDataStream(request.data);
      return harness.dwn.applyReplicatedMessage(request.targetDid, msg, {
        ...(dataStream ? { dataStream } : {}),
        ...(request.ancestryOnly ? { ancestryOnly: true } : {}),
      });
    },
    async sendDidRequest(_request: DidRpcRequest): Promise<DidRpcResponse> {
      return { ok: false, status: { code: 501, message: 'Not implemented in test harness' } };
    },
    async getServerInfo(dwnUrl: string): Promise<ServerInfo> {
      return {
        maxFileSize: 10 * 1024 * 1024,
        registrationRequirements: [],
        server: 'in-process',
        sdkVersion: '0.5.1',
        url: dwnUrl,
        version: '0.5.1',
        webSocketSupport: false,
      };
    },
    async close(): Promise<void> {},
  };
}

function makeServer(oauthIssuer: OAuthIssuer) {
  return createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    oauthIssuer,
    inference: {
      model: 'fixture',
      generate: async () => ({
        content: '{}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
      run: async () => {
        throw new Error('unused');
      },
    },
  });
}

test('Same-browser dweb-connect popup flow completes without verification emojis, rotates keys on retry, enforces origin/JWK checks, and preserves relay flow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-popup-flow-'));
  const h = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: join(dir, 'agent'),
  });
  await h.createAgentDid({ publish: false });
  h.agent.rpc = createInProcessDwnRpc(h);
  const alice = await h.createIdentity({
    name: 'Alice Popup',
    publish: false,
    testDwnUrls: ['https://dwn.example.test'],
  });
  const aliceEnbox = new Enbox({ agent: h.agent, connectedDid: alice.did.uri });
  await aliceEnbox.using(AssistantProtocol).configure();
  const resolver = {
    resolve: async (did: string) => h.agent.did.resolve(did),
  };
  const oauthIssuer = new OAuthIssuer({
    dbPath: join(dir, 'oauth.sqlite'),
    masterKey: TEST_MASTER_KEY,
    walletConnectUrl: `${WALLET_ORIGIN}/connect/app`,
    didResolver: resolver as never,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const app = makeServer(oauthIssuer);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'Popup Test App',
      redirect_uris: ['http://127.0.0.1:9988/cb'],
    });
    const startTx = async () => {
      const verifier = randomBytes(32).toString('base64url');
      const challenge = s256(verifier);
      const r = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9988/cb')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read module:read offline_access')}&format=json`,
      );
      assert.equal(r.status, 200);
      return { verifier, ...((await r.json()) as { transaction_id: string; wallet_uri: string }) };
    };

    // 1. HTML authorize page opens in clean stage="open" with popup button and NO upfront emojis
    const htmlRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9988/cb')}&code_challenge=${s256(randomBytes(32).toString('base64url'))}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read')}`,
      { headers: { Accept: 'text/html' } },
    );
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /data-stage="open"/);
    assert.match(html, /<button class="btn btn-full" id="open-wallet-btn" type="button">Open Enbox Wallet<\/button>/);
    assert.doesNotMatch(html, /Match 3 symbols/);

    // 2. Security checks on popup-request & popup-response
    const tx = await startTx();
    const priv1 = await X25519.generateKey();
    const pub1 = await X25519.computePublicKey({ key: priv1 });

    // Foreign Origin rejected
    const badOriginRes = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: pub1, walletOrigin: WALLET_ORIGIN }),
    });
    assert.equal(badOriginRes.status, 403);

    // Wrong walletOrigin rejected
    const badWalletOrigin = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: pub1, walletOrigin: 'https://evil-wallet.example' }),
    });
    assert.equal(badWalletOrigin.status, 400);

    // Private X25519 JWK rejected
    const privKeyRes = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: priv1, walletOrigin: WALLET_ORIGIN }),
    });
    assert.equal(privKeyRes.status, 400);

    // Response before popup-request rejected (409 handshake-required)
    const earlyResp = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'a.b.c.d.e' }),
    });
    assert.equal(earlyResp.status, 409);

    // 3. First popup request issued -> user closes popup -> second popup request rotates key cleanly
    const pop1Res = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: pub1, walletOrigin: WALLET_ORIGIN }),
    });
    assert.equal(pop1Res.status, 200);
    const pop1 = (await pop1Res.json()) as { jwe: string; wallet_origin: string };
    assert.equal(pop1.wallet_origin, WALLET_ORIGIN);
    const req1 = await ConnectProvider.openRequest({
      jwe: pop1.jwe,
      decryption: { mode: 'ecdh-es', recipientPrivateKey: priv1, walletOrigin: WALLET_ORIGIN },
    });
    assert.equal(req1.reply.mode, 'post_message');

    // Status poll must NOT show any verification_symbols during same-browser popup flow
    const statusMid = (await (await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/status`)).json()) as {
      verification_symbols: unknown;
    };
    assert.equal(statusMid.verification_symbols, null);

    // Reopen popup with fresh key pair
    const priv2 = await X25519.generateKey();
    const pub2 = await X25519.computePublicKey({ key: priv2 });
    const pop2Res = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: pub2, walletOrigin: WALLET_ORIGIN }),
    });
    assert.equal(pop2Res.status, 200);
    const pop2 = (await pop2Res.json()) as { jwe: string };
    const req2 = await ConnectProvider.openRequest({
      jwe: pop2.jwe,
      decryption: { mode: 'ecdh-es', recipientPrivateKey: priv2, walletOrigin: WALLET_ORIGIN },
    });
    assert.equal(req2.reply.mode, 'post_message');
    assert.notEqual(req2.nonce, req1.nonce);

    // Wallet seals approved response WITHOUT handshakeKey (forbidden on post_message)
    const approvalResult = await executeConnectApproval({
      agent: h.agent,
      providerDid: alice.did.uri,
      request: req2,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const { responseSigner, ...connectApproval } = approvalResult;
    const sealed2 = await ConnectProvider.sealApprovedResponse({
      request: req2,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
    });

    // Submit response, verify duplicate is idempotent, conflicting payload returns 409
    const respOk = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: sealed2 }),
    });
    assert.equal(respOk.status, 200);
    assert.deepEqual(await respOk.json(), { received: true, denied: false });

    const respDup = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: sealed2 }),
    });
    assert.equal(respDup.status, 200);

    const respConflict = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'x.y.z.w.v' }),
    });
    assert.equal(respConflict.status, 409);

    // Verify completes with 303 redirect containing code and exchanges at /oauth/token
    const verifyRes = await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_mode: 'initial',
        approved_scopes: 'memory:read module:read offline_access',
        allowed_memory_scopes: 'fact preference',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(verifyRes.status, 303);
    const location = new URL(verifyRes.headers.get('location')!);
    const code = location.searchParams.get('code');
    assert.ok(code);

    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: client.clientId,
        redirect_uri: 'http://127.0.0.1:9988/cb',
        code_verifier: tx.verifier,
        resource: `${baseUrl}/mcp`,
      }),
    });
    assert.equal(tokRes.status, 200);
    const tok = (await tokRes.json()) as { access_token: string; scope: string };
    assert.ok(tok.access_token);
    assert.equal(tok.scope, 'memory:read module:read offline_access');

    // 4. Stale response from superseded popup key fails verification
    const staleTx = await startTx();
    const sPriv1 = await X25519.generateKey();
    const sPub1 = await X25519.computePublicKey({ key: sPriv1 });
    const sPop1 = (await (
      await fetch(`${baseUrl}/oauth/authorize/${staleTx.transaction_id}/popup-request`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ walletEpk: sPub1, walletOrigin: WALLET_ORIGIN }),
      })
    ).json()) as { jwe: string };
    const sReq1 = await ConnectProvider.openRequest({
      jwe: sPop1.jwe,
      decryption: { mode: 'ecdh-es', recipientPrivateKey: sPriv1, walletOrigin: WALLET_ORIGIN },
    });
    const sPriv2 = await X25519.generateKey();
    const sPub2 = await X25519.computePublicKey({ key: sPriv2 });
    await fetch(`${baseUrl}/oauth/authorize/${staleTx.transaction_id}/popup-request`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletEpk: sPub2, walletOrigin: WALLET_ORIGIN }),
    });
    const staleApproval = await executeConnectApproval({
      agent: h.agent,
      providerDid: alice.did.uri,
      request: sReq1,
      transport: 'postMessage',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const { responseSigner: staleSigner, ...staleRest } = staleApproval;
    const staleSealed = await ConnectProvider.sealApprovedResponse({
      request: sReq1,
      providerDid: alice.did.uri,
      approval: staleRest,
      signer: staleSigner,
    });
    await fetch(`${baseUrl}/oauth/authorize/${staleTx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: staleSealed }),
    });
    const staleVerify = await fetch(`${baseUrl}/oauth/authorize/${staleTx.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consent_mode: 'initial' }),
    });
    assert.equal(staleVerify.status, 401);

    // 5. DENIED popup response marks transaction cancelled
    const denyTx = await startTx();
    const denyRes = await fetch(`${baseUrl}/oauth/authorize/${denyTx.transaction_id}/popup-response`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: 'DENIED' }),
    });
    assert.equal(denyRes.status, 200);
    assert.deepEqual(await denyRes.json(), { received: true, denied: true });
    const denyStatus = (await (await fetch(`${baseUrl}/oauth/authorize/${denyTx.transaction_id}/status`)).json()) as {
      status: string;
    };
    assert.equal(denyStatus.status, 'cancelled');

    // 6. Relay direct_post flow with 3 verification symbols still works alongside popup support
    const relayTx = await startTx();
    const parsedUri = parseWalletConnectUri(relayTx.wallet_uri);
    assert.ok(parsedUri);
    const reqJwe = await (await fetch(parsedUri.requestUri)).text();
    const relayReq = await ConnectProvider.openRequest({
      jwe: reqJwe,
      decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
    });
    assert.equal(relayReq.reply.mode, 'direct_post');
    const handshake = await createConnectVerificationHandshake({ request: relayReq, requestJwe: reqJwe });
    await postRelayHandshake({
      callbackUrl: relayReq.reply.callbackUrl,
      state: relayReq.state,
      walletEpk: handshake.walletEpk,
    });
    const relayStatus = (await (await fetch(`${baseUrl}/oauth/authorize/${relayTx.transaction_id}/status`)).json()) as {
      verification_symbols: unknown[];
    };
    assert.equal(relayStatus.verification_symbols.length, 3);
    const relayApproval = await executeConnectApproval({
      agent: h.agent,
      providerDid: alice.did.uri,
      request: relayReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const { responseSigner: rSigner, ...rRest } = relayApproval;
    const rSealed = await ConnectProvider.sealApprovedResponse({
      request: relayReq,
      providerDid: alice.did.uri,
      approval: rRest,
      signer: rSigner,
      handshakeKey: handshake.walletEpk,
    });
    const cbRes = await fetch(relayReq.reply.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: relayReq.state, id_token: rSealed }).toString(),
    });
    assert.equal(cbRes.status, 201);
    const relayVerify = await fetch(`${baseUrl}/oauth/authorize/${relayTx.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consent_mode: 'initial' }),
    });
    assert.equal(relayVerify.status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    app.locals.closeInference();
    oauthIssuer.close();
    aliceEnbox.close();
    await (h.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    rmSync(dir, { recursive: true, force: true });
  }
});
