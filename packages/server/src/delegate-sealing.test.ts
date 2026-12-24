import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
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
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { parseAuthorizePageHtml } from './test-support/mcp-http-harness.js';
import { OAuthIssuer, computeS256CodeChallenge } from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'delegate-sealing-master-key-minimum-32-bytes!!';
const TEST_DWN_URL = 'https://wallet-selected.service.test/dwn';

// The delegate's private keys go to the worker machine's enclave. Even with the
// OAuth master key, the Gateway can only see an envelope it cannot open.
test('the Gateway stores only an enclave-sealed envelope when a wallet approves a delegated connector', async () => {
  const testDir = await mkdtemp(join(tmpdir(), 'enbox-blind-enclave-dwn-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: testDir,
  });
  await harness.createAgentDid({ publish: false });

  const inProcessRpc: EnboxRpc = {
    get transportProtocols() {
      return ['http:', 'https:'];
    },
    async sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
      const raw =
        typeof (request.message as { toJSON?: unknown })?.toJSON === 'function'
          ? JSON.parse(JSON.stringify(request.message))
          : structuredClone(request.message);
      const dataStream =
        request.data instanceof Uint8Array
          ? DataStream.fromBytes(request.data)
          : typeof request.data === 'string'
            ? DataStream.fromBytes(new TextEncoder().encode(request.data))
            : request.data && typeof (request.data as ReadableStream<Uint8Array>).getReader === 'function'
              ? DataStream.fromBytes(await DataStream.toBytes(request.data as ReadableStream<Uint8Array>))
              : undefined;
      return (await harness.dwn.processMessage(
        request.targetDid,
        raw as GenericMessage,
        dataStream ? { dataStream } : undefined,
      )) as DwnRpcResponse;
    },
    async applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
      const raw = structuredClone(request.message) as GenericMessage;
      return harness.dwn.applyReplicatedMessage(request.targetDid, raw);
    },
    async sendDidRequest(_request: DidRpcRequest): Promise<DidRpcResponse> {
      return { ok: false, status: { code: 501, message: 'Not used' } };
    },
    async getServerInfo(dwnUrl: string): Promise<ServerInfo> {
      return {
        maxFileSize: 10 * 1024 * 1024,
        registrationRequirements: [],
        server: 'in-process-test-dwn',
        sdkVersion: '0.4.31',
        url: dwnUrl,
        version: '0.4.31',
        webSocketSupport: false,
      };
    },
    async close(): Promise<void> {},
  };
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
    didResolver: harness.agent.did,
  });
  const app = createApp({
    auth,
    origin: 'http://127.0.0.1:5173',
    oauthIssuer,
    didResolver: harness.agent.did,
    dwnRpcClient: inProcessRpc,
  });
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Complete @enbox/connect OAuth 2.1 delegate-read enrollment
    const regRes = await fetch(`${baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Blind Gateway Verifier',
        redirect_uris: ['http://127.0.0.1:54321/cb'],
      }),
    });
    const oauthClient = (await regRes.json()) as { client_id: string };
    const codeVerifier = 'blind-gateway-pkce-verifier-0123456789abcdef0123456789';
    const codeChallenge = computeS256CodeChallenge(codeVerifier);
    const resourceUrl = `${baseUrl}/mcp`;

    const authzUrl = new URL(`${baseUrl}/oauth/authorize`);
    authzUrl.searchParams.set('client_id', oauthClient.client_id);
    authzUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:54321/cb');
    authzUrl.searchParams.set('response_type', 'code');
    authzUrl.searchParams.set('code_challenge', codeChallenge);
    authzUrl.searchParams.set('code_challenge_method', 'S256');
    authzUrl.searchParams.set('resource', resourceUrl);

    const authzRes = await fetch(authzUrl);
    assert.equal(authzRes.status, 200);
    const parsedAuthz = parseAuthorizePageHtml(authzRes, await authzRes.text());
    const parsedWalletUri = parseWalletConnectUri(parsedAuthz.walletUri)!;
    const reqJwe = await (await fetch(parsedWalletUri.requestUri)).text();
    const openedReq = await ConnectProvider.openRequest({
      jwe: reqJwe,
      decryption: { mode: 'dir', requestKey: parsedWalletUri.encryptionKey },
    });
    const approvalResult = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const { responseSigner, ...connectApproval } = approvalResult;
    assert.ok(connectApproval.delegatePortableDid, 'Expected delegatePortableDid in connect approval');
    assert.ok(connectApproval.delegateGrants, 'Expected delegateGrants in connect approval');
    assert.equal(openedReq.reply.mode, 'direct_post');
    const handshake = await createConnectVerificationHandshake({
      request: openedReq,
      requestJwe: reqJwe,
    });
    await postRelayHandshake({
      callbackUrl: openedReq.reply.callbackUrl,
      state: openedReq.state,
      walletEpk: handshake.walletEpk,
    });
    const sealedWalletResponse = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });
    await fetch(openedReq.reply.callbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: openedReq.state, id_token: sealedWalletResponse }).toString(),
    });

    const verifyRes = await fetch(`${baseUrl}/oauth/authorize/${parsedAuthz.txId}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: parsedAuthz.cookie,
        Origin: baseUrl,
      },
      body: new URLSearchParams({ consent_csrf: parsedAuthz.consentCsrf }).toString(),
      redirect: 'manual',
    });
    assert.equal(verifyRes.status, 303);
    const createdEntry = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, oauthClient.client_id);
    assert.ok(createdEntry, 'Expected connector entry to be created');

    // 2. Assert Gateway SQLite blindness: even with `ENBOX_OAUTH_MASTER_KEY`, unsealed Gateway payload has ZERO `session`!
    const unsealedOnGateway = await oauthIssuer.sealer.unsealDelegate(
      alice.did.uri,
      createdEntry.entryId,
      createdEntry.grantGeneration,
    );
    assert.ok(unsealedOnGateway, 'Expected Gateway sealer entry to exist');
    assert.equal(unsealedOnGateway.session, undefined);
    assert.ok(unsealedOnGateway.enclaveDelegatedEnvelope?.ciphertext);
    const serializedUnsealed = JSON.stringify(unsealedOnGateway);
    const delegatePrivateX = connectApproval.delegatePortableDid.privateKeys?.[0]?.d;
    if (typeof delegatePrivateX === 'string' && delegatePrivateX.length > 0) {
      assert.ok(
        !serializedUnsealed.includes(delegatePrivateX),
        'Gateway SQLite payload must NEVER contain delegatePortableDid private key scalar',
      );
    }

    const txRows = oauthIssuer.db
      .prepare(`SELECT encrypted_payload FROM wallet_transactions WHERE transaction_id = ?`)
      .all(parsedAuthz.txId) as Array<{ encrypted_payload: string | null }>;
    assert.equal(txRows[0]?.encrypted_payload, null, 'Completed wallet transaction must purge encrypted_payload');
  } finally {
    await app.locals.mcpRegistry?.close();
    await app.locals.coordinator?.close();
    app.locals.closeInference();
    oauthIssuer.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await (harness.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await harness.closeStorage();
    await rm(testDir, { recursive: true, force: true });
  }
});
