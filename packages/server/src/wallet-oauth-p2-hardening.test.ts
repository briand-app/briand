import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { ConnectProvider, createConnectVerificationHandshake, parseWalletConnectUri } from '@enbox/connect';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import express from 'express';
import { InferenceAuth } from './inference-auth.js';
import { mountRemoteMcpAndOAuthRoutes } from './mcp/routes/index.js';
import { createInProcessDwnRpc } from './test-support/background-dwn-harness.js';
import { startHttpServer } from './test-support/http-test-harness.js';
import { OAuthKeyManager } from './wallet-oauth/issuer/keys.js';
import { OAuthIssuerStorage } from './wallet-oauth/issuer/storage.js';
import { computeS256CodeChallenge, OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { createWalletConnectRoutes } from './wallet-oauth/wallet-connect-routes.js';
import { HkdfSqliteWorkloadSealer } from './wallet-oauth/workload-sealer.js';

const TEST_MASTER_KEY = 'p2-hardening-oauth-master-key-minimum-32-bytes!!';
const TEST_DWN_URL = 'https://wallet-selected.service.test/dwn';
const TASKS_URI = PROTOCOL_CATALOG.find(item => item.id === 'tasks')!.definition.module;

function makeStubBrowserAuth(): InferenceAuth {
  const resolveOwner = (req: express.Request): string | undefined => {
    const authz = req.headers.authorization;
    if (typeof authz === 'string' && authz.startsWith('Bearer did:')) {
      return authz.slice('Bearer '.length).trim();
    }
    return undefined;
  };
  return {
    account: (req: express.Request) => resolveOwner(req),
    requireManagement: async (req: express.Request) => {
      const owner = resolveOwner(req);
      if (!owner) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      return owner;
    },
  } as unknown as InferenceAuth;
}

function buildOAuthTestApp(options: {
  oauthIssuer: OAuthIssuer;
  auth: InferenceAuth;
  didResolver?: NonNullable<ConstructorParameters<typeof OAuthIssuer>[0]>['didResolver'];
  dwnRpcClient?: ReturnType<typeof createInProcessDwnRpc>;
}) {
  const app = express();
  app.use('/wallet/connect', createWalletConnectRoutes({ store: options.oauthIssuer.walletTransactions }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  mountRemoteMcpAndOAuthRoutes(app, {
    auth: options.auth,
    oauthIssuer: options.oauthIssuer,
    didResolver: options.didResolver,
    dwnRpcClient: options.dwnRpcClient,
  });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 500;
    const message = err instanceof Error ? err.message : 'Internal error';
    res.status(status).json({ error: (err as { code?: string })?.code ?? 'error', message });
  });
  return app;
}

test('verifyWalletCallbackOnce preserves concurrent setOwnerConsent and coalesces overlapping verifications', async () => {
  const testDir = await mkdtemp(join(tmpdir(), 'wallet-oauth-p2-verify-'));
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

  let releaseDidResolve!: () => void;
  let resolveStarted!: () => void;
  const didGate = new Promise<void>(resolve => {
    releaseDidResolve = resolve;
  });
  const resolveStartedPromise = new Promise<void>(resolve => {
    resolveStarted = resolve;
  });
  let resolveCount = 0;

  const gatedResolver = {
    resolve: async (didUri: string) => {
      resolveCount += 1;
      resolveStarted();
      await didGate;
      return harness.agent.did.resolve(didUri);
    },
  };

  const auth = new InferenceAuth({
    managementVerifier: async () => true,
    audience: ['http://127.0.0.1:5173'],
    secure: false,
  });
  const oauthIssuer = new OAuthIssuer({
    masterKey: TEST_MASTER_KEY,
    issuerUrl: 'https://enbox.id',
    didResolver: gatedResolver as never,
  });
  const app = buildOAuthTestApp({
    oauthIssuer,
    auth,
    didResolver: gatedResolver as never,
    dwnRpcClient: inProcessRpc,
  });
  const { baseUrl, close } = await startHttpServer(app);

  try {
    const tx = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: baseUrl,
    });
    const parsedUri = parseWalletConnectUri(tx.connectUri);
    assert.ok(parsedUri);
    const requestRes = await fetch(parsedUri.requestUri, {
      headers: { Origin: 'https://orange-enbox-wallet.pages.dev' },
    });
    assert.equal(requestRes.status, 200);
    const requestJwe = await requestRes.text();
    const request = await ConnectProvider.openRequest({
      jwe: requestJwe,
      decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
    });
    const { responseSigner, ...connectApproval } = await executeConnectApproval({
      agent: harness.agent,
      providerDid: alice.did.uri,
      request,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://enbox.id',
    });
    const handshake = await createConnectVerificationHandshake({
      request,
      requestJwe,
    });
    const hsRes = await fetch(`${baseUrl}/wallet/connect/handshake`, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ state: request.state, walletEpk: handshake.walletEpk }),
    });
    assert.equal(hsRes.status, 201);
    const sealedResponse = await ConnectProvider.sealApprovedResponse({
      request,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });
    const cbRes = await fetch(`${baseUrl}/wallet/connect/callback`, {
      method: 'POST',
      headers: {
        Origin: 'https://orange-enbox-wallet.pages.dev',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ state: request.state, id_token: sealedResponse }).toString(),
    });
    assert.equal(cbRes.status, 201);

    // Fire 4 concurrent verifications while DID resolution is paused -> must coalesce onto 1 attempt!
    const p1 = oauthIssuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    await resolveStartedPromise;
    const p2 = oauthIssuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    const p3 = oauthIssuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: tx.transactionId });
    const p4 = oauthIssuer.walletTransactions.verifyWalletCallbackOnce({ transactionId: tx.transactionId });

    // Concurrently update ownerConsent while async DID resolution is in flight!
    oauthIssuer.walletTransactions.setOwnerConsent(tx.transactionId, {
      approvedScopes: ['memory:read', 'module:read'],
      allowedMemoryScopes: ['fact', 'preference'],
    });

    releaseDidResolve();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    assert.equal(r1.ownerDid, alice.did.uri);
    assert.equal(r2.ownerDid, alice.did.uri);
    assert.equal(r3.ownerDid, alice.did.uri);
    assert.equal(r4.ownerDid, alice.did.uri);
    assert.equal(
      oauthIssuer.walletTransactions.getTransactionStatus(tx.transactionId).attemptsUsed,
      1,
      'coalesced concurrent verifications consume only 1 attempt',
    );
    assert.ok(
      resolveCount <= 2,
      `4 concurrent verifications coalesced onto a single verify pass (expected <=2 DID resolves, got ${resolveCount})`,
    );
    assert.deepEqual(
      r1.ownerConsent,
      { approvedScopes: ['memory:read', 'module:read'], allowedMemoryScopes: ['fact', 'preference'] },
      'concurrent setOwnerConsent is preserved across async DID resolution',
    );
  } finally {
    await close();
    oauthIssuer.close();
    await harness.clearStorage();
    await harness.closeStorage();
    await rm(testDir, { recursive: true, force: true });
  }
});

test('wallet-connect-routes reports 4 KiB limit on /handshake and enforces strict Content-Type', async () => {
  const oauthIssuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY, issuerUrl: 'https://enbox.id' });
  const app = express();
  app.use('/wallet/connect', createWalletConnectRoutes({ store: oauthIssuer.walletTransactions }));
  const { baseUrl, close } = await startHttpServer(app);
  try {
    const oversizedHandshake = JSON.stringify({ state: 'a'.repeat(32), pad: 'x'.repeat(5 * 1024) });
    const hsTooLarge = await fetch(`${baseUrl}/wallet/connect/handshake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizedHandshake,
    });
    assert.equal(hsTooLarge.status, 413);
    const hsBody = (await hsTooLarge.json()) as { error: string; error_description: string };
    assert.equal(hsBody.error, 'payload-too-large');
    assert.match(hsBody.error_description, /4 KiB limit/, '/handshake reports 4 KiB limit, not 96 KiB');

    const hsBadCt = await fetch(`${baseUrl}/wallet/connect/handshake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=iso-8859-1' },
      body: '{}',
    });
    assert.equal(hsBadCt.status, 415);

    const cbBadCt = await fetch(`${baseUrl}/wallet/connect/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(cbBadCt.status, 415);
  } finally {
    await close();
    oauthIssuer.close();
  }
});

test('OAuthIssuerStorage prunes oauth_revoked_families older than 91 days and OAuthKeyManager recovers after transient failure', async () => {
  let currentNow = Date.parse('2026-06-01T00:00:00.000Z');
  const issuer = new OAuthIssuer({
    masterKey: TEST_MASTER_KEY,
    issuerUrl: 'https://enbox.id',
    now: () => currentNow,
  });
  try {
    const storage = new OAuthIssuerStorage({ db: issuer.db, ownsDb: false });
    const oldIso = new Date(currentNow - 95 * 86_400_000).toISOString();
    const recentIso = new Date(currentNow - 10 * 86_400_000).toISOString();
    storage.upsertRevokedFamilyStmt.run('gf-stale-old', 'conn-1', oldIso);
    storage.upsertRevokedFamilyStmt.run('gf-recent', 'conn-1', recentIso);

    // Revoking a new family at `currentNow` prunes >91d stale rows while keeping recent rows.
    storage.runImmediate(() => {
      storage.revokeGrantFamilyInTx('gf-new', 'conn-1', new Date(currentNow).toISOString());
    });
    assert.equal(storage.isGrantFamilyRevoked('gf-stale-old'), false, '>91d revoked family pruned');
    assert.equal(storage.isGrantFamilyRevoked('gf-recent'), true, 'recent revoked family preserved');
    assert.equal(storage.isGrantFamilyRevoked('gf-new'), true);

    // OAuthKeyManager clears cached keyPairPromise on transient error so next call recovers.
    let failOnce = true;
    const flakySealer = new HkdfSqliteWorkloadSealer({ db: issuer.db, masterKey: TEST_MASTER_KEY });
    const origSeal = flakySealer.sealIssuerKey.bind(flakySealer);
    flakySealer.sealIssuerKey = payload => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient seal error');
      }
      return origSeal(payload);
    };
    const keyMgr = new OAuthKeyManager({ storage, sealer: flakySealer, now: () => currentNow });
    await assert.rejects(() => keyMgr.getIssuerKeys(), /transient seal error/);
    const recovered = await keyMgr.getIssuerKeys();
    assert.ok(recovered.kid, 'OAuthKeyManager recovers cleanly on subsequent call after transient rejection');
  } finally {
    issuer.close();
  }
});

test('revokeConnectorModule narrows gateway sealed payload & worker enclave allowedProtocols (with fail-closed evict fallback)', async () => {
  const issuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY, issuerUrl: 'https://enbox.id' });
  const storeCalls: Array<{ contextId: string; allowedProtocols: string[]; grantGeneration: number }> = [];
  const evictCalls: string[] = [];
  let failNextStore = false;

  const kp = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
    'deriveBits',
  ])) as CryptoKeyPair;
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);

  issuer.sealer.setEnclaveSessionBridge?.({
    resolveOwnerEnclaveKey: async () => ({ machineId: 'm-p2', enclavePublicKeyJwk: pubJwk }),
    storeMachineDelegatedSession: async input => {
      if (failNextStore) {
        failNextStore = false;
        throw new Error('worker returned 409');
      }
      storeCalls.push({
        contextId: input.contextId,
        allowedProtocols: [...input.allowedProtocols],
        grantGeneration: input.grantGeneration,
      });
    },
    evictMachineDelegatedSession: async (_owner, contextId) => {
      evictCalls.push(contextId);
    },
  });

  try {
    const ownerDid = 'did:dht:p2-revoke-owner';
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid,
      clientId: 'claude-p2',
      displayName: 'Claude P2',
      allowedProtocols: [BRIAND_PROTOCOL_URI, TASKS_URI, 'https://example.org/extra'],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read', 'module:read'],
      delegatePortableDid: {
        uri: 'did:jwk:mock-delegate',
        document: { id: 'did:jwk:mock-delegate' } as never,
        metadata: {},
        privateKeys: [],
      },
      delegateGrants: [{ descriptor: { interface: 'Records', method: 'Write' } } as never],
      scopeProtocols: [BRIAND_PROTOCOL_URI, TASKS_URI, 'https://example.org/extra'],
      dwnEndpoints: [TEST_DWN_URL],
    });
    assert.equal(storeCalls.length, 1);

    // 1. Happy path: revokeConnectorModule narrows sealed payload AND refreshes enclave allowedProtocols
    const updated1 = issuer.connectController.revokeConnectorModule(ownerDid, entry.entryId, TASKS_URI);
    await issuer.connectController.flushDelegateProtocolSync(ownerDid, entry.entryId);
    assert.ok(updated1);
    assert.equal(updated1.allowedProtocols.includes(TASKS_URI), false);
    const unsealed1 = await issuer.sealer.unsealDelegate(ownerDid, entry.entryId, entry.grantGeneration);
    assert.deepEqual(unsealed1?.allowedProtocols, [BRIAND_PROTOCOL_URI, 'https://example.org/extra']);
    assert.equal(storeCalls.length, 2);
    assert.deepEqual(storeCalls[1]?.allowedProtocols, [BRIAND_PROTOCOL_URI, 'https://example.org/extra']);
    assert.equal(evictCalls.length, 0);

    // 2. Fail-closed path: if enclave store rejects, falls back to evictMachineDelegatedSession
    failNextStore = true;
    issuer.connectController.revokeConnectorModule(ownerDid, entry.entryId, 'https://example.org/extra');
    await issuer.connectController.flushDelegateProtocolSync(ownerDid, entry.entryId);
    assert.deepEqual(evictCalls, [entry.entryId]);
  } finally {
    issuer.close();
  }
});

test('POST /api/connectors/enroll validates allowedMemoryScopes & caps displayName; /enroll/verify rejects OAuth or foreign tx before verifyWalletCallbackOnce', async () => {
  const auth = makeStubBrowserAuth();
  const oauthIssuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY, issuerUrl: 'https://enbox.id' });
  const app = buildOAuthTestApp({ oauthIssuer, auth });
  const { baseUrl, close } = await startHttpServer(app);
  const ownerA = 'did:dht:enroll-owner-a';
  const ownerB = 'did:dht:enroll-owner-b';

  try {
    const headersA = {
      Origin: 'http://127.0.0.1:5173',
      Authorization: `Bearer ${ownerA}`,
      'Content-Type': 'application/json',
    };

    // 1. /enroll rejects invalid allowedMemoryScopes
    const badMemRes = await fetch(`${baseUrl}/api/connectors/enroll`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        clientId: 'bad-mem-client',
        displayName: 'Test',
        allowedMemoryScopes: ['not-a-valid-scope'],
      }),
    });
    assert.equal(badMemRes.status, 400);

    // 2. /enroll caps displayName at 120 chars
    const longName = 'A'.repeat(250);
    const okEnrollRes = await fetch(`${baseUrl}/api/connectors/enroll`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        clientId: 'capped-name-client',
        displayName: longName,
        allowedMemoryScopes: ['fact'],
      }),
    });
    assert.equal(okEnrollRes.status, 201);
    const okEnroll = (await okEnrollRes.json()) as { connector: { displayName: string } };
    assert.equal(okEnroll.connector.displayName.length, 120);

    // 3. /enroll/verify rejects OAuth-bound tx AND foreign-owner tx with 404 without calling verifyWalletCallbackOnce
    let verifyCalled = 0;
    const origVerify = oauthIssuer.walletTransactions.verifyWalletCallbackOnce.bind(oauthIssuer.walletTransactions);
    oauthIssuer.walletTransactions.verifyWalletCallbackOnce = async input => {
      verifyCalled += 1;
      return origVerify(input);
    };

    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'OAuth Client',
      redirect_uris: ['http://127.0.0.1:9999/cb'],
    });
    const oauthTx = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: baseUrl,
      expectedOwnerDid: ownerA,
      oauthBinding: {
        clientId: client.clientId,
        redirectUri: 'http://127.0.0.1:9999/cb',
        codeChallenge: computeS256CodeChallenge('v'.repeat(43)),
        codeChallengeMethod: 'S256',
        resource: `${baseUrl}/mcp`,
        requestedScopes: ['memory:read'],
      },
    });
    const foreignEnrollTx = await oauthIssuer.walletTransactions.beginConnectTransaction({
      mode: 'delegate-read',
      transportBaseUrl: baseUrl,
      expectedOwnerDid: ownerB,
    });

    const rejectOAuthRes = await fetch(`${baseUrl}/api/connectors/enroll/verify`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ transactionId: oauthTx.transactionId }),
    });
    assert.equal(rejectOAuthRes.status, 404);

    const rejectForeignRes = await fetch(`${baseUrl}/api/connectors/enroll/verify`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ transactionId: foreignEnrollTx.transactionId }),
    });
    assert.equal(rejectForeignRes.status, 404);
    assert.equal(verifyCalled, 0, 'verifyWalletCallbackOnce must never be called for OAuth or foreign transactions');
  } finally {
    await close();
    oauthIssuer.close();
  }
});

test('tryRenderVerifyWalletRetry preserves isUpgrade, existingScopes, selectedScopes, and selectedMemoryScopes on POST retry', async () => {
  const auth = makeStubBrowserAuth();
  const oauthIssuer = new OAuthIssuer({ masterKey: TEST_MASTER_KEY });
  const app = buildOAuthTestApp({ oauthIssuer, auth });
  const { baseUrl, close } = await startHttpServer(app);

  try {
    const ownerDid = 'did:dht:retry-owner';
    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'Retry Tool',
      redirect_uris: ['http://127.0.0.1:9876/cb'],
    });
    await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'decision'],
      grantedScopes: ['memory:read', 'module:read'],
    });

    const authUrl = new URL(`${baseUrl}/oauth/authorize`);
    authUrl.searchParams.set('client_id', client.clientId);
    authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9876/cb');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', computeS256CodeChallenge('a'.repeat(43)));
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', `${baseUrl}/mcp`);
    authUrl.searchParams.set('scope', 'memory:read module:read apps:manage');

    const getRes = await fetch(authUrl.href, {
      headers: { Accept: 'text/html', Authorization: `Bearer ${ownerDid}` },
    });
    assert.equal(getRes.status, 200);
    const getHtml = await getRes.text();
    const txMatch = getHtml.match(/action="\/oauth\/authorize\/([^/]+)\/verify"/);
    const csrfMatch = getHtml.match(/name="consent_csrf" value="([^"]+)"/);
    assert.ok(txMatch?.[1]);
    assert.ok(csrfMatch?.[1]);
    const setCookie = getRes.headers.get('set-cookie') ?? '';
    const cookieHeader = setCookie.split(';')[0] ?? '';

    // Submit /verify BEFORE wallet responds -> triggers WalletConnectError('connect-response-pending') -> tryRenderVerifyWalletRetry!
    const form = new URLSearchParams();
    form.set('consent_submitted', '1');
    form.set('consent_csrf', csrfMatch[1]);
    form.append('approved_scopes', 'memory:read');
    form.append('approved_scopes', 'apps:manage');
    form.append('allowed_memory_scopes', 'decision');

    const retryRes = await fetch(`${baseUrl}/oauth/authorize/${txMatch[1]}/verify`, {
      method: 'POST',
      headers: {
        Accept: 'text/html',
        Origin: baseUrl,
        Authorization: `Bearer ${ownerDid}`,
        Cookie: cookieHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
    assert.equal(retryRes.status, 409);
    const retryHtml = await retryRes.text();
    assert.match(retryHtml, /Update Retry Tool access/, 'preserves isUpgrade heading on wallet retry');
    assert.match(retryHtml, /name="consent_mode" value="upgrade_prefilled"/, 'preserves upgrade consent_mode');
    assert.match(
      retryHtml,
      /name="approved_scopes" value="apps:manage"[^>]*checked/,
      'forwards selectedScopes from POST',
    );
    assert.doesNotMatch(
      retryHtml,
      /name="approved_scopes" value="module:read"[^>]*checked/,
      'respects unchecked scope from POST instead of reverting to default',
    );
    assert.match(
      retryHtml,
      /name="allowed_memory_scopes" value="decision"[^>]*checked/,
      'forwards selectedMemoryScopes from POST',
    );
    assert.doesNotMatch(
      retryHtml,
      /name="allowed_memory_scopes" value="fact"[^>]*checked/,
      'respects unchecked memory scope from POST',
    );
  } finally {
    await close();
    oauthIssuer.close();
  }
});
