import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import {
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
} from '@enbox/connect';
import { DidJwk } from '@enbox/dids';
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
import type { InferenceChallenge } from '@briand/shared/auth-contract';
import { AssistantProtocol, ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { canonicalJson } from '@briand/shared/record-schema';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { InferenceAuth } from './inference-auth.js';
import { MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { MCP_TOOL_INPUT_SCHEMAS, validateMcpToolArguments } from './mcp/tool-contracts.js';
import { computeS256CodeChallenge, OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { WalletTransactionStore } from './wallet-oauth/wallet-transactions.js';

const TEST_MASTER_KEY = 'pr1-acceptance-master-key-minimum-32-bytes!!';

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

async function mintBrowserToken(
  baseUrl: string,
  ownerDid: Awaited<ReturnType<PlatformAgentTestHarness['createIdentity']>>['did'],
): Promise<string> {
  const delegateDid = await DidJwk.create();
  const signer = await delegateDid.getSigner();
  const account = await syntheticAccountGrant(delegateDid.uri, { owner: ownerDid, management: true });
  const chalRes = await fetch(`${baseUrl}/api/auth/challenge`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(chalRes.status, 200);
  const cookie = (chalRes.headers.get('set-cookie') || '').split(';')[0];
  const chal = (await chalRes.json()) as InferenceChallenge;
  const proofBody = await syntheticAccountProof(chal, delegateDid.uri, account, data => signer.sign({ data }));
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:5173', Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(proofBody),
  });
  assert.equal(sessRes.status, 200);
  const sess = (await sessRes.json()) as { token: string };
  return sess.token;
}

async function approveWalletTransaction(
  walletUri: string,
  harness: PlatformAgentTestHarness,
  ownerDid: Awaited<ReturnType<PlatformAgentTestHarness['createIdentity']>>['did'],
): Promise<void> {
  const parsedUri = parseWalletConnectUri(walletUri);
  assert.ok(parsedUri);
  const requestRes = await fetch(parsedUri.requestUri);
  assert.equal(requestRes.status, 200);
  const requestJwe = await requestRes.text();
  const openedReq = await ConnectProvider.openRequest({
    jwe: requestJwe,
    decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
  });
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
  const approvalResult = await executeConnectApproval({
    agent: harness.agent,
    providerDid: ownerDid.uri,
    request: openedReq,
    transport: 'relay',
    verifiedRequesterOrigin: 'https://enbox.id',
  });
  const { responseSigner, ...connectApproval } = approvalResult;
  const sealedApproval = await ConnectProvider.sealApprovedResponse({
    request: openedReq,
    providerDid: ownerDid.uri,
    approval: connectApproval,
    signer: responseSigner,
    handshakeKey: handshake.walletEpk,
  });
  const cbRes = await fetch(openedReq.reply.callbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state: openedReq.state, id_token: sealedApproval }).toString(),
  });
  assert.equal(cbRes.status, 201);
}

test('PR1: wallet_transactions SQLite migration preserves wallet_transport_indexes FK and accepts wallet_verified_pending_consent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr1-mig-'));
  const dbPath = join(dir, 'oauth.sqlite');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE wallet_transactions (
        transaction_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL CHECK (mode IN ('authenticate', 'delegate-read')),
        status TEXT NOT NULL CHECK (status IN ('awaiting_wallet','callback_received','claimed','completed','cancelled','expired','failed')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        oauth_binding_hash TEXT,
        callback_response_hash TEXT,
        public_meta_json TEXT NOT NULL,
        encrypted_payload BLOB
      );
      CREATE TABLE wallet_transport_indexes (
        transaction_id TEXT NOT NULL REFERENCES wallet_transactions(transaction_id),
        authorize_handle_hash TEXT NOT NULL UNIQUE,
        callback_state_hash TEXT NOT NULL UNIQUE,
        challenge_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (transaction_id)
      );
      INSERT INTO wallet_transactions VALUES ('wtx_legacy', 'delegate-read', 'awaiting_wallet', 0, 9999999999999, 1, 1, NULL, NULL, NULL, '{"mode":"delegate-read"}', NULL);
      INSERT INTO wallet_transport_indexes VALUES ('wtx_legacy', 'h1', 's1', 'c1', 1);
    `);
    legacy.close();

    const store = new WalletTransactionStore({
      dbPath,
      masterKey: TEST_MASTER_KEY,
      issuerUrl: 'http://127.0.0.1:8080',
    });
    assert.equal(store.getTransactionStatus('wtx_legacy').status, 'awaiting_wallet');
    store.db
      .prepare(
        `UPDATE wallet_transactions SET status = 'wallet_verified_pending_consent' WHERE transaction_id = 'wtx_legacy'`,
      )
      .run();
    assert.equal(store.getTransactionStatus('wtx_legacy').status, 'wallet_verified_pending_consent');
    const fkIssues = store.db.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fkIssues.length, 0, 'child wallet_transport_indexes FK remains intact after migration');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: verified upgrade confirmation pauses unauthenticated upgrades, hides prefill from non-matching sessions, survives restart, and allows at most one concurrent Continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr1-oauth-'));
  const dbPath = join(dir, 'oauth.sqlite');
  let resolveCalls = 0;

  const h = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: join(dir, 'agent'),
  });
  await h.createAgentDid({ publish: false });
  const inProcessRpc = createInProcessDwnRpc(h);
  h.agent.rpc = inProcessRpc;
  const countingResolver = {
    async resolve(did: string, options?: unknown) {
      resolveCalls += 1;
      return h.agent.did.resolve(did, options as never);
    },
  };
  const alice = await h.createIdentity({ name: 'Alice', publish: false, testDwnUrls: ['https://dwn.example.test'] });
  const bob = await h.createIdentity({ name: 'Bob', publish: false, testDwnUrls: ['https://dwn.example.test'] });
  const aliceEnbox = new Enbox({ agent: h.agent, connectedDid: alice.did.uri });
  await aliceEnbox.using(AssistantProtocol).configure();

  let oauthIssuer = new OAuthIssuer({
    dbPath,
    masterKey: TEST_MASTER_KEY,
    didResolver: countingResolver,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const makeServer = (issuer: OAuthIssuer) => {
    const app = createApp({
      origin: 'http://127.0.0.1:5173',
      auth: new InferenceAuth({
        managementVerifier: async () => true,
        audience: ['http://127.0.0.1:5173'],
        secure: false,
      }),
      oauthIssuer: issuer,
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
    return app;
  };

  let app = makeServer(oauthIssuer);
  let http = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => http.once('listening', r));
  let baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

  const restartServer = async () => {
    http.closeAllConnections();
    await new Promise<void>(r => http.close(() => r()));
    app.locals.closeInference();
    oauthIssuer.close();
    oauthIssuer = new OAuthIssuer({
      dbPath,
      masterKey: TEST_MASTER_KEY,
      didResolver: countingResolver,
      defaultDwnEndpoints: ['https://dwn.example.test'],
    });
    app = makeServer(oauthIssuer);
    http = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => http.once('listening', r));
    baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  };

  try {
    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'Test Upgrade Client',
      redirect_uris: ['http://127.0.0.1:9999/callback'],
    });
    const aliceToken = await mintBrowserToken(baseUrl, alice.did);
    const bobToken = await mintBrowserToken(baseUrl, bob.did);

    // 1. First connection HTML pre-checks sane opt-out defaults and keeps high-impact opt-in scopes unchecked
    const verifier = randomBytes(32).toString('base64url');
    const challenge = computeS256CodeChallenge(verifier);
    const initialHtmlRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read')}`,
      { headers: { Accept: 'text/html' } },
    );
    assert.equal(initialHtmlRes.status, 200);
    const initialHtml = await initialHtmlRes.text();
    for (const scope of [
      'memory:read',
      'memory:propose',
      'module:read',
      'module:prepare',
      'apps:manage',
      'offline_access',
    ]) {
      assert.match(
        initialHtml,
        new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`),
        `${scope} is checked by default`,
      );
    }
    for (const scope of ['apps:publish', 'conversation:sync', 'session:read']) {
      assert.doesNotMatch(
        initialHtml,
        new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`),
        `${scope} stays opt-in`,
      );
    }

    // Seed an active Alice connection with memory:read + module:read and custom memory kinds ['fact','preference']
    const seeded = await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: alice.did.uri,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'preference'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const initialGeneration = seeded.grantGeneration;

    // 2. Start an upgrade OAuth request requesting memory:propose + apps:manage (no browser cookie!)
    const startUpgrade = async (scope: string) => {
      const r = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent(scope)}&format=json`,
      );
      assert.equal(r.status, 200);
      return (await r.json()) as { transaction_id: string; wallet_uri: string };
    };

    const upg1 = await startUpgrade('memory:propose apps:manage');
    await approveWalletTransaction(upg1.wallet_uri, h, alice.did);

    // Unauthenticated status poll stays generic
    const anonStatus1 = (await (
      await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/status`)
    ).json()) as Record<string, unknown>;
    assert.equal(anonStatus1.is_upgrade, undefined);
    assert.equal(anonStatus1.existing_scopes, undefined);
    assert.equal(anonStatus1.prefill_scopes, undefined);
    assert.equal(anonStatus1.existing_memory_scopes, undefined);

    // Mismatched browser (Bob) status poll stays generic AND caches Alice's verification once
    const beforeResolve = resolveCalls;
    const bobStatus1 = (await (
      await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/status`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      })
    ).json()) as Record<string, unknown>;
    assert.equal(bobStatus1.status, 'wallet_verified_pending_consent');
    assert.equal(bobStatus1.is_upgrade, undefined);
    assert.equal(bobStatus1.existing_scopes, undefined);
    const afterFirstVerifyResolves = resolveCalls;
    assert.ok(afterFirstVerifyResolves > beforeResolve, 'first verification resolves owner DID once');

    // Repeated polling by Bob & Alice must NOT repeat DID resolution
    await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/status`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    const aliceStatus = (await (
      await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/status`, {
        headers: { Authorization: `Bearer ${aliceToken}` },
      })
    ).json()) as {
      is_upgrade: boolean;
      existing_scopes: string[];
      prefill_scopes: string[];
      existing_memory_scopes: string[];
    };
    assert.equal(
      resolveCalls,
      afterFirstVerifyResolves,
      'repeated polls reuse cached verified owner without re-resolving DID',
    );
    assert.equal(aliceStatus.is_upgrade, true);
    assert.deepEqual(aliceStatus.existing_scopes, ['memory:read', 'module:read']);
    assert.deepEqual(aliceStatus.existing_memory_scopes, ['fact', 'preference']);

    // Unauthenticated POST /verify pauses at wallet_verified_pending_consent without mutating grant or issuing code
    const verifyRes = await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consent_submitted: true, consent_mode: 'initial', approved_scopes: ['memory:read'] }),
    });
    assert.equal(verifyRes.status, 200);
    const confirmCookie = (verifyRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(confirmCookie.startsWith('briand_oauth_confirm='));
    const verifyBody = (await verifyRes.json()) as {
      status: string;
      requires_consent_confirmation: boolean;
      confirm_token: string;
      existing_scopes: string[];
      existing_memory_scopes: string[];
      code?: string;
    };
    assert.equal(verifyBody.status, 'wallet_verified_pending_consent');
    assert.equal(verifyBody.requires_consent_confirmation, true);
    assert.equal(verifyBody.code, undefined);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)?.grantGeneration,
      initialGeneration,
    );

    // Mismatched browser cookie is rejected
    const wrongCookieRes = await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: 'briand_oauth_confirm=wrong-nonce-value-00000000',
      },
      body: JSON.stringify({
        confirm_token: verifyBody.confirm_token,
        approved_scopes: ['memory:read', 'memory:propose'],
      }),
    });
    assert.equal(wrongCookieRes.status, 403);

    // Restart server while pending confirmation — token hash survives SQLite reopen!
    await restartServer();

    // Concurrent Continue submissions: at most one succeeds!
    const confirmPayload = JSON.stringify({
      confirm_token: verifyBody.confirm_token,
      // Explicitly remove module:read, keep memory:read, add memory:propose
      approved_scopes: ['memory:read', 'memory:propose'],
    });
    const [rA, rB] = await Promise.all([
      fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: confirmCookie },
        body: confirmPayload,
      }),
      fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: confirmCookie },
        body: confirmPayload,
      }),
    ]);
    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], 'at most one concurrent Continue succeeds');
    const updatedConn = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(updatedConn.grantedScopes?.sort(), ['memory:propose', 'memory:read']);
    assert.deepEqual(updatedConn.allowedMemoryScopes, ['fact', 'preference'], 'existing memory scopes preserved');

    // Reuse of completed confirmation token is rejected
    const reuseRes = await fetch(`${baseUrl}/oauth/authorize/${upg1.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: confirmCookie },
      body: confirmPayload,
    });
    assert.equal(reuseRes.status, 409);

    // 3. Declined upgrade leaves prior grant untouched
    const upg2 = await startUpgrade('apps:publish');
    await approveWalletTransaction(upg2.wallet_uri, h, alice.did);
    const v2 = await fetch(`${baseUrl}/oauth/authorize/${upg2.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consent_mode: 'initial' }),
    });
    const v2Cookie = (v2.headers.get('set-cookie') || '').split(';')[0];
    const v2Body = (await v2.json()) as { confirm_token: string };
    const declineRes = await fetch(`${baseUrl}/oauth/authorize/${upg2.transaction_id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: v2Cookie },
      body: JSON.stringify({ confirm_token: v2Body.confirm_token }),
    });
    assert.equal(declineRes.status, 200);
    assert.deepEqual(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)?.grantedScopes?.sort(),
      ['memory:propose', 'memory:read'],
    );

    // 4. HTML POST /verify renders Step 2 confirmation page with allowed + new · requested tags and NO auto-submit script
    const upg3 = await startUpgrade('apps:publish');
    await approveWalletTransaction(upg3.wallet_uri, h, alice.did);
    const genBeforeHtml = oauthIssuer.connectController.getConnectorByClient(
      alice.did.uri,
      client.clientId,
    )!.grantGeneration;
    const htmlVerifyRes = await fetch(`${baseUrl}/oauth/authorize/${upg3.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_edited: '0',
        consent_mode: 'initial',
        approved_scopes: 'module:read',
      }).toString(),
    });
    assert.equal(htmlVerifyRes.status, 200);
    const htmlCookie = (htmlVerifyRes.headers.get('set-cookie') || '').split(';')[0];
    const htmlBody = await htmlVerifyRes.text();
    assert.match(htmlBody, /<span class="opt-tag">allowed<\/span>/);
    assert.match(htmlBody, /<span class="opt-tag">new · requested<\/span>/);
    assert.doesNotMatch(htmlBody, /<script/);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      genBeforeHtml,
    );
    assert.doesNotMatch(htmlBody, /value="module:read"\s+checked/, 'unedited Step 1 default does not leak into Step 2');
    const tokenMatch = /name="confirm_token" value="([^"]+)"/.exec(htmlBody);
    assert.ok(tokenMatch?.[1]);

    // 5. Expired wallet_verified_pending_consent fails /confirm with 410, purges encrypted_payload, leaves prior grant intact
    oauthIssuer.walletTransactions.db
      .prepare('UPDATE wallet_transactions SET expires_at = ? WHERE transaction_id = ?')
      .run(Date.now() - 1000, upg3.transaction_id);
    const expiredRes = await fetch(`${baseUrl}/oauth/authorize/${upg3.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: htmlCookie },
      body: JSON.stringify({
        confirm_token: tokenMatch[1],
        approved_scopes: ['memory:read', 'apps:manage', 'apps:publish'],
      }),
    });
    assert.equal(expiredRes.status, 410);
    const expiredRow = oauthIssuer.walletTransactions.db
      .prepare('SELECT status, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?')
      .get(upg3.transaction_id) as { status: string; encrypted_payload: unknown };
    assert.equal(expiredRow.status, 'expired');
    assert.equal(expiredRow.encrypted_payload, null);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      genBeforeHtml,
    );

    // 6. Finding #1: Empty HTML form, offline-only HTML form, and memory scope with zero memory kinds all fail 400
    // leaving grant generation and pending confirmation intact; module:read with zero memory kinds succeeds (Option A).
    const upg4 = await startUpgrade('module:read');
    await approveWalletTransaction(upg4.wallet_uri, h, alice.did);
    const v4 = await fetch(`${baseUrl}/oauth/authorize/${upg4.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ consent_mode: 'initial' }),
    });
    const v4Cookie = (v4.headers.get('set-cookie') || '').split(';')[0];
    const v4Body = (await v4.json()) as { confirm_token: string };
    const beforeInvalidGen = oauthIssuer.connectController.getConnectorByClient(
      alice.did.uri,
      client.clientId,
    )!.grantGeneration;

    const emptyFormRes = await fetch(`${baseUrl}/oauth/authorize/${upg4.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Cookie: v4Cookie },
      body: new URLSearchParams({
        consent_submitted: '1',
        confirm_token: v4Body.confirm_token,
        decision: 'continue',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(emptyFormRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    const offlineOnlyRes = await fetch(`${baseUrl}/oauth/authorize/${upg4.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Cookie: v4Cookie },
      body: new URLSearchParams({
        consent_submitted: '1',
        confirm_token: v4Body.confirm_token,
        decision: 'continue',
        approved_scopes: 'offline_access',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(offlineOnlyRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    const memNoKindsRes = await fetch(`${baseUrl}/oauth/authorize/${upg4.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Cookie: v4Cookie },
      body: new URLSearchParams({
        consent_submitted: '1',
        confirm_token: v4Body.confirm_token,
        decision: 'continue',
        approved_scopes: 'memory:read',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(memNoKindsRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    // Corrected resubmission: module:read with zero memory kinds succeeds (Option A)!
    const nonMemOkRes = await fetch(`${baseUrl}/oauth/authorize/${upg4.transaction_id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Cookie: v4Cookie },
      body: new URLSearchParams({
        consent_submitted: '1',
        confirm_token: v4Body.confirm_token,
        decision: 'continue',
        approved_scopes: 'module:read',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(nonMemOkRes.status, 303);
    const nonMemConn = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(nonMemConn.grantedScopes, ['module:read']);
    assert.deepEqual(nonMemConn.allowedMemoryScopes, []);

    // Restore ['fact', 'preference'] and test Step 1 independent edit tracking
    await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: alice.did.uri,
      clientId: client.clientId,
      displayName: 'Test Upgrade Client',
      mode: 'upgrade',
      explicitMemoryScopes: true,
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'preference'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const upg5 = await startUpgrade('memory:propose');
    await approveWalletTransaction(upg5.wallet_uri, h, alice.did);
    // Scope-only edit: unchecked memory:read, checked session:read; memory group untouched
    const scopeOnlyRes = await fetch(`${baseUrl}/oauth/authorize/${upg5.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        consent_mode: 'initial',
        consent_submitted: '1',
        consent_edited: '1',
        scopes_edited: '1',
        memory_scopes_edited: '0',
        initial_approved_scopes: 'memory:read',
        approved_scopes: 'session:read',
        initial_memory_scopes: 'fact preference decision constraint',
        allowed_memory_scopes: 'fact preference decision constraint',
      }),
    });
    const scopeOnlyBody = (await scopeOnlyRes.json()) as { prefill_scopes: string[]; existing_memory_scopes: string[] };
    assert.deepEqual(scopeOnlyBody.prefill_scopes.sort(), ['memory:propose', 'module:read', 'session:read']);
    assert.deepEqual(
      scopeOnlyBody.existing_memory_scopes,
      ['fact', 'preference'],
      'scope-only edit must not expand memory kinds',
    );

    // Memory-only edit on a fresh upgrade leaves existing + requested scopes untouched
    const upg6 = await startUpgrade('apps:manage');
    await approveWalletTransaction(upg6.wallet_uri, h, alice.did);
    const memOnlyRes = await fetch(`${baseUrl}/oauth/authorize/${upg6.transaction_id}/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        consent_mode: 'initial',
        consent_submitted: '1',
        consent_edited: '1',
        scopes_edited: '0',
        memory_scopes_edited: '1',
        initial_approved_scopes: 'memory:read',
        approved_scopes: 'memory:read',
        initial_memory_scopes: 'fact preference decision constraint',
        allowed_memory_scopes: 'fact preference constraint',
      }),
    });
    const memOnlyBody = (await memOnlyRes.json()) as { prefill_scopes: string[]; existing_memory_scopes: string[] };
    assert.deepEqual(memOnlyBody.prefill_scopes.sort(), ['apps:manage', 'memory:read', 'module:read']);
    assert.deepEqual(memOnlyBody.existing_memory_scopes, ['fact', 'preference']);

    // 7. Re-review Finding #3: explicitly empty allowedMemoryScopes stays empty across
    // initial upgrade HTML render, polling JS, unedited upgrade POST, and subsequent memory request.
    const aliceToken2 = await mintBrowserToken(baseUrl, alice.did);
    await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: alice.did.uri,
      clientId: client.clientId,
      displayName: 'Test Upgrade Client',
      mode: 'upgrade',
      explicitMemoryScopes: true,
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: [],
      grantedScopes: ['module:read'],
    });
    const emptyMemPageRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('module:read')}`,
      { headers: { Accept: 'text/html', Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(emptyMemPageRes.status, 200);
    const emptyMemHtml = await emptyMemPageRes.text();
    assert.doesNotMatch(emptyMemHtml, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(emptyMemHtml, /name="initial_memory_scopes" value=""/);
    assert.match(emptyMemHtml, /if \(Array\.isArray\(memScopes\)\)/);
    const emptyTxMatch = /action="\/oauth\/authorize\/([^/]+)\/verify"/.exec(emptyMemHtml);
    assert.ok(emptyTxMatch?.[1]);
    const emptyTxId = emptyTxMatch[1];
    const emptyStatusJson = (await (await fetch(`${baseUrl}/oauth/authorize/${emptyTxId}/status`)).json()) as {
      transaction_id: string;
    };
    assert.equal(emptyStatusJson.transaction_id, emptyTxId);
    const emptyWalletRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('module:read')}&format=json`,
      { headers: { Authorization: `Bearer ${aliceToken2}` } },
    );
    const emptyWalletTx = (await emptyWalletRes.json()) as { transaction_id: string; wallet_uri: string };
    await approveWalletTransaction(emptyWalletTx.wallet_uri, h, alice.did);
    const uneditedRes = await fetch(`${baseUrl}/oauth/authorize/${emptyWalletTx.transaction_id}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        Authorization: `Bearer ${aliceToken2}`,
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_edited: '0',
        scopes_edited: '0',
        memory_scopes_edited: '0',
        consent_mode: 'upgrade_prefilled',
        initial_approved_scopes: 'module:read',
        initial_memory_scopes: '',
        approved_scopes: 'module:read',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(uneditedRes.status, 303);
    const afterUnedited = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterUnedited.grantedScopes, ['module:read']);
    assert.deepEqual(afterUnedited.allowedMemoryScopes, []);

    // Requesting memory:read afterward keeps all 4 memory checkboxes unchecked, requires selecting a kind (400 retryable form), then succeeds with 'fact'.
    const memReqPageRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read')}`,
      { headers: { Accept: 'text/html', Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(memReqPageRes.status, 200);
    const memReqHtml = await memReqPageRes.text();
    assert.match(memReqHtml, /name="approved_scopes" value="memory:read"[^>]*\schecked\b/);
    assert.match(memReqHtml, /name="approved_scopes" value="module:read"[^>]*\schecked\b/);
    assert.doesNotMatch(memReqHtml, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    const memReqWalletRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read')}&format=json`,
      { headers: { Authorization: `Bearer ${aliceToken2}` } },
    );
    const memReqTx = (await memReqWalletRes.json()) as { transaction_id: string; wallet_uri: string };
    await approveWalletTransaction(memReqTx.wallet_uri, h, alice.did);
    const memReqFailRes = await fetch(`${baseUrl}/oauth/authorize/${memReqTx.transaction_id}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        Authorization: `Bearer ${aliceToken2}`,
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_mode: 'upgrade_prefilled',
        approved_scopes: 'memory:read module:read',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(memReqFailRes.status, 400);
    const memReqFailHtml = await memReqFailRes.text();
    assert.doesNotMatch(memReqFailHtml, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(memReqFailHtml, /id="verify-form"/);
    assert.deepEqual(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.allowedMemoryScopes,
      [],
    );
    const memReqOkParams = new URLSearchParams({
      consent_submitted: '1',
      consent_mode: 'upgrade_prefilled',
      allowed_memory_scopes: 'fact',
    });
    memReqOkParams.append('approved_scopes', 'memory:read');
    memReqOkParams.append('approved_scopes', 'module:read');
    const memReqOkRes = await fetch(`${baseUrl}/oauth/authorize/${memReqTx.transaction_id}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        Authorization: `Bearer ${aliceToken2}`,
      },
      body: memReqOkParams.toString(),
      redirect: 'manual',
    });
    assert.equal(memReqOkRes.status, 303);
    const afterMemOk = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterMemOk.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterMemOk.allowedMemoryScopes, ['fact']);
    assert.deepEqual(
      memOnlyBody.existing_memory_scopes,
      ['fact', 'preference'],
      'memory-only edit applies delta over saved kinds',
    );
  } finally {
    http.closeAllConnections();
    await new Promise<void>(r => http.close(() => r()));
    app.locals.closeInference();
    oauthIssuer.close();
    aliceEnbox.close();
    await (h.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await h.closeStorage();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: stable MCP job identity across scope upgrades for new, legacy lineage, and pre-lineage SQLite rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-pr1-jobs-'));
  const dbPath = join(dir, 'jobs.sqlite');
  const secret = 'pr1-job-identity-secret-minimum-32-bytes!';
  const owner = 'did:jwk:pr1-job-owner';
  const actorId = 'spiffe://briand.app/connector/test-conn';
  const payloadInput = {
    memory: { content: 'Prefers dark mode in editor.', category: 'preference', kind: 'preference' },
  };

  const computeKeyedHash = (key: Buffer, origin: Record<string, unknown>) =>
    createHmac('sha256', key)
      .update(canonicalJson({ kind: 'memory.propose', input: payloadInput, origin }))
      .digest('hex');

  try {
    let ledger = new BackgroundJobLedger({ path: dbPath, secret });

    // 1. New row: identical request across grantGeneration 1 -> 2 (same lineageGeneration 1) returns same job ID
    const newJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Propose memory',
      input: payloadInput,
      idempotencyKey: 'k-new',
      origin: { channel: 'mcp', actorId, grantGeneration: 1, lineageGeneration: 1, grantedScopes: ['memory:propose'] },
    });
    const newRetry = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Propose memory',
      input: payloadInput,
      idempotencyKey: 'k-new',
      origin: {
        channel: 'mcp',
        actorId,
        grantGeneration: 2,
        lineageGeneration: 1,
        grantedScopes: ['memory:propose', 'module:read'],
      },
    });
    assert.equal(newRetry.id, newJob.id);

    // Replacement connection (different lineageGeneration) conflicts on same key
    assert.throws(
      () =>
        ledger.enqueue({
          ownerDid: owner,
          kind: 'memory.propose',
          title: 'Propose memory',
          input: payloadInput,
          idempotencyKey: 'k-new',
          origin: { channel: 'mcp', actorId, grantGeneration: 3, lineageGeneration: 3 },
        }),
      /different work/,
    );

    // Changed input with same key conflicts
    assert.throws(
      () =>
        ledger.enqueue({
          ownerDid: owner,
          kind: 'memory.propose',
          title: 'Propose memory',
          input: { memory: { content: 'Different content.' } },
          idempotencyKey: 'k-new',
          origin: { channel: 'mcp', actorId, grantGeneration: 2, lineageGeneration: 1 },
        }),
      /different work/,
    );

    // 2. Seed a legacy row whose request_hash included BOTH grantGeneration AND lineageGeneration
    const legacyRow = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Legacy row',
      input: payloadInput,
      idempotencyKey: 'k-legacy-lineage',
      origin: { channel: 'mcp', actorId, grantGeneration: 1, lineageGeneration: 1 },
    });
    // 3. Seed a pre-lineage row whose origin had grantGeneration only (no lineageGeneration)
    const preLineageRow = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Pre-lineage row',
      input: payloadInput,
      idempotencyKey: 'k-pre-lineage',
      origin: { channel: 'mcp', actorId, grantGeneration: 1 },
    });
    const derivedKey = Buffer.from((ledger as unknown as { key: Buffer }).key);
    ledger.close();

    // Rewrite stored request_hash values directly in SQLite to simulate rows persisted before this deployment
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('UPDATE background_jobs SET request_hash = ? WHERE id = ?')
      .run(
        computeKeyedHash(derivedKey, { channel: 'mcp', actorId, grantGeneration: 1, lineageGeneration: 1 }),
        legacyRow.id,
      );
    rawDb
      .prepare('UPDATE background_jobs SET request_hash = ? WHERE id = ?')
      .run(computeKeyedHash(derivedKey, { channel: 'mcp', actorId, grantGeneration: 1 }), preLineageRow.id);
    rawDb.close();

    // Reopen ledger (simulating deployment restart) and retry both across grantGeneration upgrade 1 -> 2
    ledger = new BackgroundJobLedger({ path: dbPath, secret });
    const legacyRetry = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Legacy row',
      input: payloadInput,
      idempotencyKey: 'k-legacy-lineage',
      origin: { channel: 'mcp', actorId, grantGeneration: 2, lineageGeneration: 1 },
    });
    assert.equal(legacyRetry.id, legacyRow.id);

    const preLineageRetry = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.propose',
      title: 'Pre-lineage row',
      input: payloadInput,
      idempotencyKey: 'k-pre-lineage',
      origin: { channel: 'mcp', actorId, grantGeneration: 2, lineageGeneration: 1 },
    });
    assert.equal(preLineageRetry.id, preLineageRow.id);

    // Pre-lineage row must NOT match a replacement connection (lineage 2 != 1)
    assert.throws(
      () =>
        ledger.enqueue({
          ownerDid: owner,
          kind: 'memory.propose',
          title: 'Pre-lineage row',
          input: payloadInput,
          idempotencyKey: 'k-pre-lineage',
          origin: { channel: 'mcp', actorId, grantGeneration: 2, lineageGeneration: 2 },
        }),
      /different work/,
    );
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PR1: host-compatible memory_propose schema, key-only rejection across all transports, 240-char 20-item batch, and per-item key dedup/conflicts', async () => {
  // 1. Plain root object schema without top-level combinators
  const schema = MCP_TOOL_INPUT_SCHEMAS.memory_propose;
  assert.equal(schema.type, 'object');
  assert.equal(schema.oneOf, undefined);
  assert.equal(schema.anyOf, undefined);
  assert.equal(schema.allOf, undefined);

  // Shared validator rejects key-only call
  const keyOnlyValidation = validateMcpToolArguments('memory_propose', { idempotencyKey: 'only-key' });
  assert.equal(keyOnlyValidation.ok, false);
  if (!keyOnlyValidation.ok) assert.equal(keyOnlyValidation.issue.code, 'INVALID_ARGUMENTS');

  const owner = 'did:example:pr1-prop-owner';
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({ audience: 'http://127.0.0.1:5173' }),
    oauthIssuer: issuer,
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
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => http.once('listening', r));
  const baseUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

  try {
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr1-proposal-client',
      displayName: 'PR1 Proposal Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });
    const tok = await issuer.mintConnectorAccessToken({
      entry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read memory:propose',
    });

    // Key-only rejected across MCP JSON-RPC, compat dispatch, and REST/OpenAPI
    const rpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'memory_propose', arguments: { idempotencyKey: 'k-only' } },
      }),
    });
    const rpcBody = (await rpcRes.json()) as { result: { isError: boolean; structuredContent: { error: string } } };
    assert.equal(rpcBody.result.isError, true);
    assert.equal(rpcBody.result.structuredContent.error, 'INVALID_ARGUMENTS');

    const compatRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'memory_propose', arguments: { idempotencyKey: 'k-only' } }),
    });
    assert.equal(compatRes.status, 400);
    assert.equal(((await compatRes.json()) as { error: string }).error, 'INVALID_ARGUMENTS');

    const restRes = await fetch(`${baseUrl}/mcp/tools/memory_propose`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ idempotencyKey: 'k-only' }),
    });
    assert.equal(restRes.status, 400);
    assert.equal(((await restRes.json()) as { error: string }).error, 'INVALID_ARGUMENTS');

    // 2. Direct MemoryMcpServer test: 240-char caller key with 20 items & retry + per-item key regrouping & conflicts
    const store = new InMemoryMcpStore();
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store,
    });
    const maxKey = 'k'.repeat(240);
    const items20 = Array.from({ length: 20 }, (_, i) => ({
      content: `Batch item number ${i} stays bounded cleanly.`,
      kind: 'fact',
      category: 'fact',
    }));
    const first20 = (await mcp.callTool('memory_propose', { idempotencyKey: maxKey, items: items20 })) as {
      stagedCount: number;
    };
    assert.equal(first20.stagedCount, 20);
    const retry20 = (await mcp.callTool('memory_propose', { idempotencyKey: maxKey, items: items20 })) as {
      stagedCount: number;
    };
    assert.equal(retry20.stagedCount, 20);
    assert.equal(store.memories.length, 20);

    // Explicit per-item keys deduplicate across changed batch keys, order, and batch boundaries
    const itemA = {
      idempotencyKey: 'hook:item-a',
      content: 'Prefers concise status updates.',
      kind: 'preference',
      category: 'preference',
    };
    const itemB = {
      idempotencyKey: 'hook:item-b',
      content: 'Production domain is briand.app.',
      kind: 'fact',
      category: 'fact',
    };
    await mcp.callTool('memory_propose', { idempotencyKey: 'batch-1', items: [itemA, itemB] });
    assert.equal(store.memories.length, 22);
    await mcp.callTool('memory_propose', { idempotencyKey: 'batch-2', items: [itemB] });
    await mcp.callTool('memory_propose', { idempotencyKey: 'batch-3', items: [itemA] });
    assert.equal(store.memories.length, 22, 'regrouped and reordered explicit item keys stage once');

    // Reusing an item key with changed content conflicts
    await assert.rejects(
      () =>
        mcp.callTool('memory_propose', {
          idempotencyKey: 'batch-4',
          items: [
            {
              idempotencyKey: 'hook:item-a',
              content: 'Completely different preference.',
              kind: 'preference',
              category: 'preference',
            },
          ],
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );

    // Finding #6: mixed implicit/explicit intra-batch key collision fails atomically with zero writes
    const cleanStore = new InMemoryMcpStore();
    const cleanMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      store: cleanStore,
    });
    await assert.rejects(
      () =>
        cleanMcp.callTool('memory_propose', {
          idempotencyKey: 'batchA',
          items: [
            { content: 'First implicit item content.', kind: 'fact', category: 'fact' },
            {
              idempotencyKey: 'batchA:0',
              content: 'Second conflicting explicit item.',
              kind: 'fact',
              category: 'fact',
            },
          ],
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );
    assert.equal(cleanStore.memories.length, 0, 'mixed batchA:0 collision must stage zero memories');

    // Overflow hashed key collision with 240-char batch key also fails atomically with zero writes
    const longBatchKey = 'x'.repeat(240);
    const overflowHashKey = `mi:${createHash('sha256').update(`${longBatchKey}\0${0}`).digest('hex')}`;
    await assert.rejects(
      () =>
        cleanMcp.callTool('memory_propose', {
          idempotencyKey: longBatchKey,
          items: [
            { content: 'Implicit overflow item zero.', kind: 'fact', category: 'fact' },
            {
              idempotencyKey: overflowHashKey,
              content: 'Conflicting explicit overflow item.',
              kind: 'fact',
              category: 'fact',
            },
          ],
        }),
      (err: unknown) =>
        (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );
    assert.equal(cleanStore.memories.length, 0, 'overflow mi:<sha256> collision must stage zero memories');
  } finally {
    http.closeAllConnections();
    await new Promise<void>(r => http.close(() => r()));
    app.locals.closeInference();
    issuer.close();
  }
});
