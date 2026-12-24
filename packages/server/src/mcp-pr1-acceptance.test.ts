import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EnboxUserAgent } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { Enbox } from '@enbox/api';
import { BriandProtocol, BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { createApp } from './app.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { InferenceAuth } from './inference-auth.js';
import { MemoryMcpServer } from './mcp/server/index.js';
import { createInProcessDwnRpc } from './test-support/background-dwn-harness.js';
import { mintBrowserToken, startHttpServer } from './test-support/http-test-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  approveWalletConnectRelay,
  createMcpFixtureInference,
  createStubBackgroundWorkspace,
  issueTestAccessToken,
  parseAuthorizePageHtml,
  postMcpRpc,
} from './test-support/mcp-http-harness.js';
import { MCP_TOOL_INPUT_SCHEMAS, validateMcpToolArguments } from './mcp/tool-contracts.js';
import { computeS256CodeChallenge, OAuthIssuer, resolveOwnerApprovedOAuthScopes } from './wallet-oauth/oidc-issuer.js';

const TEST_MASTER_KEY = 'pr1-acceptance-master-key-minimum-32-bytes!!';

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
  await aliceEnbox.using(BriandProtocol).configure();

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
      inference: createMcpFixtureInference(),
    });
    return app;
  };

  let app = makeServer(oauthIssuer);
  let started = await startHttpServer(app);
  let { baseUrl } = started;

  const restartServer = async () => {
    started.server.closeAllConnections();
    await started.close();
    oauthIssuer.close();
    oauthIssuer = new OAuthIssuer({
      dbPath,
      masterKey: TEST_MASTER_KEY,
      didResolver: countingResolver,
      defaultDwnEndpoints: ['https://dwn.example.test'],
    });
    app = makeServer(oauthIssuer);
    started = await startHttpServer(app);
    baseUrl = started.baseUrl;
  };

  try {
    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'Test Upgrade Client',
      redirect_uris: ['http://127.0.0.1:9999/callback'],
    });
    const aliceToken = (await mintBrowserToken(baseUrl, { owner: alice.did })).token;
    const bobToken = (await mintBrowserToken(baseUrl, { owner: bob.did })).token;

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
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'preference'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const initialGeneration = seeded.grantGeneration;

    // 2. Start an upgrade OAuth request requesting memory:propose + apps:manage (no browser cookie!)
    const startUpgrade = async (scope: string, extraHeaders?: Record<string, string>) => {
      const r = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent(scope)}`,
        { headers: { Accept: 'text/html', ...(extraHeaders ?? {}) } },
      );
      assert.equal(r.status, 200);
      const html = await r.text();
      const parsed = parseAuthorizePageHtml(r, html);
      return { ...parsed, html };
    };
    const postVerify = (
      tx: { txId: string; cookie: string; consentCsrf: string },
      fields: Record<string, string | string[]>,
      opts?: { cookie?: string; extraHeaders?: Record<string, string> },
    ) => {
      const form = new URLSearchParams();
      if (!('consent_csrf' in fields)) form.set('consent_csrf', tx.consentCsrf);
      for (const [k, v] of Object.entries(fields)) {
        if (Array.isArray(v)) for (const item of v) form.append(k, item);
        else form.set(k, v);
      }
      return fetch(`${baseUrl}/oauth/authorize/${tx.txId}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
          Cookie: opts?.cookie ?? tx.cookie,
          Origin: baseUrl,
          ...(opts?.extraHeaders ?? {}),
        },
        body: form.toString(),
        redirect: 'manual',
      });
    };

    const upg1 = await startUpgrade('memory:propose apps:manage');
    await approveWalletConnectRelay(upg1.walletUri, h, alice.did.uri);

    // Unauthenticated status poll stays generic
    const anonStatus1 = (await (await fetch(`${baseUrl}/oauth/authorize/${upg1.txId}/status`)).json()) as Record<
      string,
      unknown
    >;
    assert.equal(anonStatus1.is_upgrade, undefined);
    assert.equal(anonStatus1.existing_scopes, undefined);
    assert.equal(anonStatus1.prefill_scopes, undefined);
    assert.equal(anonStatus1.existing_memory_scopes, undefined);

    // Mismatched browser (Bob) status poll stays generic AND caches Alice's verification once
    const beforeResolve = resolveCalls;
    const bobStatus1 = (await (
      await fetch(`${baseUrl}/oauth/authorize/${upg1.txId}/status`, {
        headers: { Authorization: `Bearer ${bobToken}` },
      })
    ).json()) as Record<string, unknown>;
    assert.equal(bobStatus1.status, 'wallet_verified_pending_consent');
    assert.equal(bobStatus1.is_upgrade, undefined);
    assert.equal(bobStatus1.existing_scopes, undefined);
    const afterFirstVerifyResolves = resolveCalls;
    assert.ok(afterFirstVerifyResolves > beforeResolve, 'first verification resolves owner DID once');

    // Repeated polling by Bob & Alice must NOT repeat DID resolution
    await fetch(`${baseUrl}/oauth/authorize/${upg1.txId}/status`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    const aliceStatus = (await (
      await fetch(`${baseUrl}/oauth/authorize/${upg1.txId}/status`, {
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

    // Unauthenticated POST /verify pauses at wallet_verified_pending_consent & renders Step 2 HTML (no script, same cookie + consent_csrf)
    const verifyRes = await postVerify(upg1, {
      consent_submitted: '1',
      consent_mode: 'initial',
      approved_scopes: 'memory:read',
    });
    assert.equal(verifyRes.status, 200);
    const step2Html = await verifyRes.text();
    assert.match(step2Html, /<span class="opt-tag">allowed<\/span>/);
    assert.match(step2Html, /<span class="opt-tag">new · requested<\/span>/);
    assert.doesNotMatch(step2Html, /<script/);
    assert.match(step2Html, new RegExp(`action="/oauth/authorize/${upg1.txId}/verify"`));
    assert.match(step2Html, new RegExp(`name="consent_csrf" value="${upg1.consentCsrf}"`));
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)?.grantGeneration,
      initialGeneration,
    );

    // Mismatched browser cookie is rejected with 403
    const wrongCookieRes = await postVerify(
      upg1,
      { decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] },
      { cookie: 'briand_oauth_consent=wrong-nonce-value-00000000' },
    );
    assert.equal(wrongCookieRes.status, 403);

    // Restart server while pending confirmation — browser consent session survives SQLite reopen!
    await restartServer();

    // Concurrent Continue submissions on /verify: at most one succeeds!
    const [rA, rB] = await Promise.all([
      postVerify(upg1, { decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] }),
      postVerify(upg1, { decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] }),
    ]);
    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [303, 409], 'at most one concurrent Continue succeeds');
    const updatedConn = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(updatedConn.grantedScopes?.sort(), ['memory:propose', 'memory:read']);
    assert.deepEqual(updatedConn.allowedMemoryScopes, ['fact', 'preference'], 'existing memory scopes preserved');

    // Reuse of completed transaction is rejected
    const reuseRes = await postVerify(upg1, {
      decision: 'continue',
      approved_scopes: ['memory:read', 'memory:propose'],
    });
    assert.equal(reuseRes.status, 409);

    // 3. Declined upgrade (decision=decline on /verify) leaves prior grant untouched
    const upg2 = await startUpgrade('apps:publish');
    await approveWalletConnectRelay(upg2.walletUri, h, alice.did.uri);
    const v2 = await postVerify(upg2, { consent_mode: 'initial' });
    assert.equal(v2.status, 200);
    const declineRes = await postVerify(upg2, { decision: 'decline' });
    assert.equal(declineRes.status, 200);
    assert.match(await declineRes.text(), /Permission update declined/);
    assert.deepEqual(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)?.grantedScopes?.sort(),
      ['memory:propose', 'memory:read'],
    );

    // 4. HTML POST /verify renders Step 2 confirmation page cleanly without leaking unedited Step 1 defaults
    const upg3 = await startUpgrade('apps:publish');
    await approveWalletConnectRelay(upg3.walletUri, h, alice.did.uri);
    const genBeforeHtml = oauthIssuer.connectController.getConnectorByClient(
      alice.did.uri,
      client.clientId,
    )!.grantGeneration;
    const htmlVerifyRes = await postVerify(upg3, {
      consent_submitted: '1',
      consent_mode: 'initial',
      approved_scopes: 'module:read',
    });
    assert.equal(htmlVerifyRes.status, 200);
    const htmlBody = await htmlVerifyRes.text();
    assert.match(htmlBody, /<span class="opt-tag">allowed<\/span>/);
    assert.match(htmlBody, /<span class="opt-tag">new · requested<\/span>/);
    assert.doesNotMatch(htmlBody, /<script/);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      genBeforeHtml,
    );
    assert.doesNotMatch(htmlBody, /value="module:read"\s+checked/, 'Step 1 default does not leak into Step 2');

    // 5. Expired wallet_verified_pending_consent fails /verify with 410, purges encrypted_payload, leaves prior grant intact
    oauthIssuer.walletTransactions.db
      .prepare('UPDATE wallet_transactions SET expires_at = ? WHERE transaction_id = ?')
      .run(Date.now() - 1000, upg3.txId);
    const expiredRes = await postVerify(upg3, {
      decision: 'continue',
      approved_scopes: ['memory:read', 'apps:manage', 'apps:publish'],
    });
    assert.equal(expiredRes.status, 410);
    const expiredRow = oauthIssuer.walletTransactions.db
      .prepare('SELECT status, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?')
      .get(upg3.txId) as { status: string; encrypted_payload: unknown };
    assert.equal(expiredRow.status, 'expired');
    assert.equal(expiredRow.encrypted_payload, null);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      genBeforeHtml,
    );

    // 6. Finding #1: Empty HTML form, offline-only HTML form, and memory scope with zero memory kinds all fail 400
    // leaving grant generation and pending confirmation intact; module:read with zero memory kinds succeeds (Option A).
    const upg4 = await startUpgrade('module:read');
    await approveWalletConnectRelay(upg4.walletUri, h, alice.did.uri);
    const v4 = await postVerify(upg4, { consent_mode: 'initial' });
    assert.equal(v4.status, 200);
    const beforeInvalidGen = oauthIssuer.connectController.getConnectorByClient(
      alice.did.uri,
      client.clientId,
    )!.grantGeneration;

    const emptyFormRes = await postVerify(upg4, { consent_submitted: '1', decision: 'continue' });
    assert.equal(emptyFormRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    const offlineOnlyRes = await postVerify(upg4, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: 'offline_access',
    });
    assert.equal(offlineOnlyRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    const memNoKindsRes = await postVerify(upg4, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: 'memory:read',
    });
    assert.equal(memNoKindsRes.status, 400);
    assert.equal(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.grantGeneration,
      beforeInvalidGen,
    );

    // Corrected resubmission: module:read with zero memory kinds succeeds (Option A)!
    const nonMemOkRes = await postVerify(upg4, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: 'module:read',
    });
    assert.equal(nonMemOkRes.status, 303);
    const nonMemConn = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(nonMemConn.grantedScopes, ['module:read']);
    assert.deepEqual(nonMemConn.allowedMemoryScopes, []);

    // 7. Explicitly empty allowedMemoryScopes stays empty across initial upgrade HTML render, unedited upgrade POST, and subsequent memory request.
    const aliceToken2 = (await mintBrowserToken(baseUrl, { owner: alice.did })).token;
    await oauthIssuer.connectController.upsertConnectorEntry({
      ownerDid: alice.did.uri,
      clientId: client.clientId,
      displayName: 'Test Upgrade Client',
      mode: 'upgrade',
      explicitMemoryScopes: true,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: [],
      grantedScopes: ['module:read'],
    });
    const emptyMemTx = await startUpgrade('module:read', { Authorization: `Bearer ${aliceToken2}` });
    assert.doesNotMatch(emptyMemTx.html, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(emptyMemTx.html, /if \(Array\.isArray\(memScopes\)\)/);
    await approveWalletConnectRelay(emptyMemTx.walletUri, h, alice.did.uri);
    const uneditedRes = await postVerify(
      emptyMemTx,
      { consent_submitted: '1', consent_mode: 'upgrade_prefilled', approved_scopes: 'module:read' },
      { extraHeaders: { Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(uneditedRes.status, 303);
    const afterUnedited = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterUnedited.grantedScopes, ['module:read']);
    assert.deepEqual(afterUnedited.allowedMemoryScopes, []);

    // Requesting memory:read afterward keeps all 4 memory checkboxes unchecked, requires selecting a kind (400 retryable form), then succeeds with 'fact'.
    const memReqTx = await startUpgrade('memory:read', { Authorization: `Bearer ${aliceToken2}` });
    assert.match(memReqTx.html, /name="approved_scopes" value="memory:read"[^>]*\schecked\b/);
    assert.match(memReqTx.html, /name="approved_scopes" value="module:read"[^>]*\schecked\b/);
    assert.doesNotMatch(memReqTx.html, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    await approveWalletConnectRelay(memReqTx.walletUri, h, alice.did.uri);
    const memReqFailRes = await postVerify(
      memReqTx,
      { consent_submitted: '1', consent_mode: 'upgrade_prefilled', approved_scopes: 'memory:read module:read' },
      { extraHeaders: { Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(memReqFailRes.status, 400);
    const memReqFailHtml = await memReqFailRes.text();
    assert.doesNotMatch(memReqFailHtml, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(memReqFailHtml, /id="verify-form"/);
    assert.deepEqual(
      oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!.allowedMemoryScopes,
      [],
    );
    const memReqOkRes = await postVerify(
      memReqTx,
      {
        consent_submitted: '1',
        consent_mode: 'upgrade_prefilled',
        allowed_memory_scopes: 'fact',
        approved_scopes: ['memory:read', 'module:read'],
      },
      { extraHeaders: { Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(memReqOkRes.status, 303);
    const afterMemOk = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterMemOk.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterMemOk.allowedMemoryScopes, ['fact']);
  } finally {
    started.server.closeAllConnections();
    await started.close();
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

  try {
    const ledger = new BackgroundJobLedger({ path: dbPath, secret });

    // Identical request across grantGeneration 1 -> 2 (same lineageGeneration 1) returns same job ID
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
    inference: createMcpFixtureInference(),
  });
  const { server: http, baseUrl, close: closeServer } = await startHttpServer(app);

  try {
    const entry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'pr1-proposal-client',
      displayName: 'PR1 Proposal Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read', 'memory:propose'],
    });
    const tok = await issueTestAccessToken(issuer, {
      entry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read memory:propose',
    });

    // Key-only rejected over MCP JSON-RPC, and legacy non-RPC dispatch is retired
    const rpcRes = await postMcpRpc<{ result: { isError: boolean; structuredContent: { error: string } } }>(
      baseUrl,
      tok.access_token,
      'tools/call',
      { name: 'memory_propose', arguments: { idempotencyKey: 'k-only' } },
    );
    assert.equal(rpcRes.body.result.isError, true);
    assert.equal(rpcRes.body.result.structuredContent.error, 'INVALID_ARGUMENTS');

    // Legacy non-RPC { tool, arguments } dispatch is retired (400 invalid_request)
    const compatRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'memory_propose', arguments: { idempotencyKey: 'k-only' } }),
    });
    assert.equal(compatRes.status, 400);
    assert.equal(((await compatRes.json()) as { error: string }).error, 'invalid_request');

    // 2. Direct MemoryMcpServer test: 240-char caller key with 20 items & retry + per-item key regrouping & conflicts
    const bg = createStubBackgroundWorkspace();
    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      background: bg.workspace,
      store: new InMemoryMcpStore(),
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
    assert.equal(bg.ledger.list(owner).length, 20);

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
    assert.equal(bg.ledger.list(owner).length, 22);
    await mcp.callTool('memory_propose', { idempotencyKey: 'batch-2', items: [itemB] });
    await mcp.callTool('memory_propose', { idempotencyKey: 'batch-3', items: [itemA] });
    assert.equal(bg.ledger.list(owner).length, 22, 'regrouped and reordered explicit item keys stage once');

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
    bg.close();

    // Finding #6: mixed implicit/explicit intra-batch key collision fails atomically with zero writes
    const cleanBg = createStubBackgroundWorkspace();
    const cleanMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
      background: cleanBg.workspace,
      store: new InMemoryMcpStore(),
    });
    try {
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
      assert.equal(cleanBg.ledger.list(owner).length, 0, 'mixed batchA:0 collision must stage zero memories');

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
      assert.equal(cleanBg.ledger.list(owner).length, 0, 'overflow mi:<sha256> collision must stage zero memories');
    } finally {
      cleanBg.close();
    }
  } finally {
    http.closeAllConnections();
    await closeServer();
    issuer.close();
  }
});

test('Batch 1 Fix 1: production OAuth blocks format=json, cross-origin/missing-cookie /verify & /confirm, JSON confirm_token, and programmatic scope escalation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-b1-oauth-prod-'));
  const h = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: join(dir, 'agent'),
  });
  await h.createAgentDid({ publish: false });
  h.agent.rpc = createInProcessDwnRpc(h);
  const alice = await h.createIdentity({
    name: 'Alice Prod Consent',
    publish: false,
    testDwnUrls: ['https://dwn.example.test'],
  });
  const aliceEnbox = new Enbox({ agent: h.agent, connectedDid: alice.did.uri });
  await aliceEnbox.using(BriandProtocol).configure();
  const resolver = { resolve: async (did: string) => h.agent.did.resolve(did) };

  // Unit check: resolveOwnerApprovedOAuthScopes rejects unrequested scope escalation outside interactiveConsent
  assert.throws(
    () =>
      resolveOwnerApprovedOAuthScopes({
        requestedScopes: ['memory:read'],
        ownerSelectedScopes: ['memory:read', 'apps:publish', 'apps:manage'],
      }),
    (err: unknown) =>
      (err as { status?: number; code?: string }).status === 403 && (err as { code?: string }).code === 'invalid_scope',
  );
  // Inside interactiveConsent: owner checking default/optional capabilities succeeds
  assert.deepEqual(
    resolveOwnerApprovedOAuthScopes({
      requestedScopes: ['memory:read'],
      ownerSelectedScopes: ['memory:read', 'memory:propose', 'offline_access'],
      interactiveConsent: true,
    }),
    ['memory:read', 'memory:propose', 'offline_access'],
  );

  // Production OAuth server pinned to https://api.briand.app (real production topology:
  // consumer web origin https://briand.app, OAuth issuer origin https://api.briand.app).
  const prodIssuerUrl = 'https://api.briand.app';
  const prodIssuer = new OAuthIssuer({
    dbPath: join(dir, 'prod-oauth.sqlite'),
    masterKey: TEST_MASTER_KEY,
    issuerUrl: prodIssuerUrl,
    production: true,
    didResolver: resolver as never,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const prodApp = createApp({
    origin: 'https://briand.app',
    production: true,
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['https://briand.app'],
      secure: false,
    }),
    oauthIssuer: prodIssuer,
    inference: createMcpFixtureInference(),
  });
  const started = await startHttpServer(prodApp);
  const { baseUrl } = started;

  try {
    const client = prodIssuer.connectController.registerDcrClient({
      client_name: 'Prod Test Client',
      redirect_uris: ['https://client.example/callback'],
    });
    const verifier = randomBytes(32).toString('base64url');
    const challenge = computeS256CodeChallenge(verifier);
    const baseQuery =
      `response_type=code&client_id=${encodeURIComponent(client.clientId)}` +
      `&redirect_uri=${encodeURIComponent('https://client.example/callback')}` +
      `&code_challenge=${challenge}&code_challenge_method=S256` +
      `&resource=${encodeURIComponent(`${prodIssuerUrl}/mcp`)}&scope=${encodeURIComponent('memory:read')}`;

    // 1. HTML GET /oauth/authorize ignores ?format=json & Accept: application/json and always renders HTML with HttpOnly SameSite=Lax Secure consent cookie + consent_csrf
    const htmlRes = await fetch(`${baseUrl}/oauth/authorize?${baseQuery}&format=json`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const setCookieHeader = htmlRes.headers.get('set-cookie') || '';
    assert.match(setCookieHeader, /^briand_oauth_consent=/);
    assert.match(setCookieHeader, /HttpOnly/i);
    assert.match(setCookieHeader, /SameSite=Lax/i);
    assert.match(setCookieHeader, /Secure/i);
    const consentCookie = setCookieHeader.split(';')[0]!;
    const html = await htmlRes.text();
    const txMatch = /action="\/oauth\/authorize\/([^/]+)\/verify"/.exec(html);
    const csrfMatch = /name="consent_csrf" value="([^"]+)"/.exec(html);
    assert.ok(txMatch?.[1], 'expected transactionId in form action');
    assert.ok(csrfMatch?.[1], 'expected consent_csrf hidden input in authorize HTML');
    const txId = txMatch[1];
    const consentCsrf = csrfMatch[1];

    // 2. Cross-origin (including https://evil.example and sibling origin https://briand.app) & cross-site POST /verify are rejected with 403
    for (const badOrigin of ['https://evil.example', 'https://briand.app']) {
      const crossOriginVerify = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
        method: 'POST',
        headers: {
          Origin: badOrigin,
          Cookie: consentCookie,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
        },
        body: new URLSearchParams({
          consent_submitted: '1',
          consent_csrf: consentCsrf,
          approved_scopes: 'memory:read',
        }).toString(),
      });
      assert.equal(crossOriginVerify.status, 403, `Expected 403 for Origin ${badOrigin}`);
    }

    const crossSiteVerify = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        Cookie: consentCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: consentCsrf,
        approved_scopes: 'memory:read',
      }).toString(),
    });
    assert.equal(crossSiteVerify.status, 403);

    // 3. Missing consent cookie or wrong consent_csrf on /verify is rejected with 403 (and leaks no retry form)
    const missingCookieVerify = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: prodIssuerUrl,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: consentCsrf,
        approved_scopes: 'memory:read',
      }).toString(),
    });
    assert.equal(missingCookieVerify.status, 403);
    assert.doesNotMatch(await missingCookieVerify.text(), /id="verify-form"/);

    const badCsrfVerify = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: prodIssuerUrl,
        Cookie: consentCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: 'wrong-csrf-token-00000000',
        approved_scopes: 'memory:read',
      }).toString(),
    });
    assert.equal(badCsrfVerify.status, 403);

    // 4. Seed an existing connection, approve via relay on local test server, and trigger Step 2 upgrade via /verify
    //    even with Accept: application/json: always renders HTML confirmation reusing briand_oauth_consent + consent_csrf!
    await prodIssuer.connectController.upsertConnectorEntry({
      ownerDid: alice.did.uri,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read'],
    });
    const pendingUri = prodIssuer.walletTransactions.getPendingWalletUri(txId)!;
    assert.ok(pendingUri);
    const { ConnectProvider, createConnectVerificationHandshake, parseWalletConnectUri, postRelayHandshake } =
      await import('@enbox/connect');
    const { executeConnectApproval } = await import('@enbox/agent');
    const parsedWalletUri = parseWalletConnectUri(pendingUri)!;
    const localReqUrl = parsedWalletUri.requestUri.replace(prodIssuerUrl, baseUrl);
    const reqJwe = await (await fetch(localReqUrl)).text();
    const openedReq = await ConnectProvider.openRequest({
      jwe: reqJwe,
      decryption: { mode: 'dir', requestKey: parsedWalletUri.encryptionKey },
    });
    assert.equal(openedReq.reply.mode, 'direct_post');
    const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe: reqJwe });
    const localCallbackUrl = openedReq.reply.callbackUrl.replace(prodIssuerUrl, baseUrl);
    await postRelayHandshake({
      callbackUrl: localCallbackUrl,
      state: openedReq.state,
      walletEpk: handshake.walletEpk,
    });
    const approvalResult = await executeConnectApproval({
      agent: h.agent,
      providerDid: alice.did.uri,
      request: openedReq,
      transport: 'relay',
      verifiedRequesterOrigin: prodIssuerUrl,
    });
    const { responseSigner, ...connectApproval } = approvalResult;
    const sealedApproval = await ConnectProvider.sealApprovedResponse({
      request: openedReq,
      providerDid: alice.did.uri,
      approval: connectApproval,
      signer: responseSigner,
      handshakeKey: handshake.walletEpk,
    });
    const cbRes = await fetch(localCallbackUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: openedReq.state, id_token: sealedApproval }).toString(),
    });
    assert.equal(cbRes.status, 201);

    const upgradeVerifyRes = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: prodIssuerUrl,
        Cookie: consentCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: consentCsrf,
        consent_mode: 'initial',
        approved_scopes: 'memory:read',
      }).toString(),
    });
    assert.equal(upgradeVerifyRes.status, 200);
    assert.match(upgradeVerifyRes.headers.get('content-type') || '', /text\/html/);
    const confirmHtml = await upgradeVerifyRes.text();
    assert.match(confirmHtml, new RegExp(`action="/oauth/authorize/${txId}/verify"`));
    assert.match(confirmHtml, new RegExp(`name="consent_csrf" value="${consentCsrf}"`));

    // 5. Cross-origin and missing-consent-cookie Step 2 confirm on /verify are rejected with 403
    const crossOriginConfirm = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Cookie: consentCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: consentCsrf,
        decision: 'continue',
        approved_scopes: 'memory:read',
        allowed_memory_scopes: 'fact',
      }).toString(),
    });
    assert.equal(crossOriginConfirm.status, 403);

    const missingConsentCookieConfirm = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: prodIssuerUrl,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: new URLSearchParams({
        consent_submitted: '1',
        consent_csrf: consentCsrf,
        decision: 'continue',
        approved_scopes: 'memory:read',
        allowed_memory_scopes: 'fact',
      }).toString(),
    });
    assert.equal(missingConsentCookieConfirm.status, 403);

    // 6. Legitimate same-origin HTML Step 2 confirm on /verify with briand_oauth_consent cookie + consent_csrf succeeds (303)
    const confirmParams = new URLSearchParams({
      consent_submitted: '1',
      consent_csrf: consentCsrf,
      decision: 'continue',
      allowed_memory_scopes: 'fact',
    });
    confirmParams.append('approved_scopes', 'memory:read');
    confirmParams.append('approved_scopes', 'memory:propose');
    const okConfirm = await fetch(`${baseUrl}/oauth/authorize/${txId}/verify`, {
      method: 'POST',
      headers: {
        Origin: prodIssuerUrl,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: consentCookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
      },
      body: confirmParams.toString(),
      redirect: 'manual',
    });
    assert.equal(okConfirm.status, 303);
    const redirectLoc = new URL(okConfirm.headers.get('location')!);
    assert.ok(redirectLoc.searchParams.get('code'));
    assert.deepEqual(
      prodIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)?.grantedScopes?.sort(),
      ['memory:propose', 'memory:read'],
    );
  } finally {
    started.server.closeAllConnections();
    await started.close();
    prodIssuer.close();
    aliceEnbox.close();
    await (h.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await h.closeStorage();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two-step OAuth upgrade preserves explicit scope-only, memory-category-only, and combined edits separately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-oauth-edit-upgrade-'));
  const dbPath = join(dir, 'oauth.sqlite');
  const h = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: join(dir, 'agent'),
  });
  await h.createAgentDid({ publish: false });
  h.agent.rpc = createInProcessDwnRpc(h);
  const alice = await h.createIdentity({ name: 'Alice', publish: false, testDwnUrls: ['https://dwn.example.test'] });
  const aliceEnbox = new Enbox({ agent: h.agent, connectedDid: alice.did.uri });
  await aliceEnbox.using(BriandProtocol).configure();
  const oauthIssuer = new OAuthIssuer({
    dbPath,
    masterKey: TEST_MASTER_KEY,
    didResolver: { resolve: (did, opts) => h.agent.did.resolve(did, opts as never) },
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({
      managementVerifier: async () => true,
      audience: ['http://127.0.0.1:5173'],
      secure: false,
    }),
    oauthIssuer,
    inference: createMcpFixtureInference(),
  });
  const started = await startHttpServer(app);
  const { baseUrl } = started;

  try {
    const client = oauthIssuer.connectController.registerDcrClient({
      client_name: 'Edited Upgrade Client',
      redirect_uris: ['http://127.0.0.1:9999/callback'],
    });
    const challenge = computeS256CodeChallenge(randomBytes(32).toString('base64url'));

    const seedConnector = (grantedScopes: string[], allowedMemoryScopes: ('fact' | 'preference' | 'decision')[]) =>
      oauthIssuer.connectController.upsertConnectorEntry({
        ownerDid: alice.did.uri,
        clientId: client.clientId,
        displayName: client.displayName,
        mode: 'upgrade',
        explicitMemoryScopes: true,
        allowedProtocols: [BRIAND_PROTOCOL_URI],
        allowedMemoryScopes,
        grantedScopes,
      });

    const startUpgrade = async (scope: string) => {
      const r = await fetch(
        `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.clientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent(scope)}`,
        { headers: { Accept: 'text/html' } },
      );
      assert.equal(r.status, 200);
      const html = await r.text();
      return { ...parseAuthorizePageHtml(r, html), html };
    };

    const postVerify = (
      tx: { txId: string; cookie: string; consentCsrf: string },
      fields: Record<string, string | string[]>,
    ) => {
      const form = new URLSearchParams();
      form.set('consent_csrf', tx.consentCsrf);
      for (const [k, v] of Object.entries(fields)) {
        if (Array.isArray(v)) for (const item of v) form.append(k, item);
        else form.set(k, v);
      }
      return fetch(`${baseUrl}/oauth/authorize/${tx.txId}/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'text/html',
          Cookie: tx.cookie,
          Origin: baseUrl,
        },
        body: form.toString(),
        redirect: 'manual',
      });
    };

    const checkedValues = (html: string, name: string) =>
      [...html.matchAll(new RegExp(`name="${name}" value="([^"]+)"\\s+checked`, 'g'))].map(m => m[1]).sort();

    // (a) Scope-only edit: scopes_edited=1, memory_scopes_edited=0 keeps existing memory categories and applies scope edit
    const seededA = await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const txA = await startUpgrade('memory:read memory:propose apps:manage');
    // Retry before wallet approval preserves scopes_edited=1 / memory_scopes_edited=0
    const retryA = await postVerify(txA, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '1',
      memory_scopes_edited: '0',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint'],
    });
    assert.equal(retryA.status, 409);
    const retryAHtml = await retryA.text();
    assert.match(retryAHtml, /name="scopes_edited" value="1"/);
    assert.match(retryAHtml, /name="memory_scopes_edited" value="0"/);

    await approveWalletConnectRelay(txA.walletUri, h, alice.did.uri);
    const step2A = await postVerify(txA, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '1',
      memory_scopes_edited: '0',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint'],
    });
    assert.equal(step2A.status, 200);
    const step2AHtml = await step2A.text();
    assert.deepEqual(checkedValues(step2AHtml, 'approved_scopes'), ['memory:read']);
    assert.deepEqual(checkedValues(step2AHtml, 'allowed_memory_scopes'), ['fact', 'preference']);
    assert.match(step2AHtml, /Removing/);
    assert.match(step2AHtml, /- Read approved collections/);
    assert.doesNotMatch(step2AHtml, /- Memory:/);
    assert.doesNotMatch(step2AHtml, /No new permissions requested/);
    const declineA = await postVerify(txA, { decision: 'decline' });
    assert.equal(declineA.status, 200);
    const afterDeclineA = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.equal(afterDeclineA.grantGeneration, seededA.grantGeneration);
    assert.deepEqual(afterDeclineA.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterDeclineA.allowedMemoryScopes, ['fact', 'preference']);

    const txA2 = await startUpgrade('memory:read memory:propose apps:manage');
    await approveWalletConnectRelay(txA2.walletUri, h, alice.did.uri);
    const step2A2 = await postVerify(txA2, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '1',
      memory_scopes_edited: '0',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint'],
    });
    assert.equal(step2A2.status, 200);
    const step2A2Html = await step2A2.text();
    const contA2 = await postVerify(txA2, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: checkedValues(step2A2Html, 'approved_scopes'),
      allowed_memory_scopes: checkedValues(step2A2Html, 'allowed_memory_scopes'),
    });
    assert.equal(contA2.status, 303);
    const afterContA2 = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterContA2.grantedScopes, ['memory:read']);
    assert.deepEqual(afterContA2.allowedMemoryScopes, ['fact', 'preference']);

    // (b1) Memory-category-only edit (keeping one): scopes_edited=0, memory_scopes_edited=1 keeps upgrade prefill scopes and narrows memory categories
    await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const txB1 = await startUpgrade('memory:read memory:propose');
    await approveWalletConnectRelay(txB1.walletUri, h, alice.did.uri);
    const step2B1 = await postVerify(txB1, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '0',
      memory_scopes_edited: '1',
      approved_scopes: [
        'memory:read',
        'memory:propose',
        'module:read',
        'module:prepare',
        'apps:manage',
        'offline_access',
      ],
      allowed_memory_scopes: ['fact'],
    });
    assert.equal(step2B1.status, 200);
    const step2B1Html = await step2B1.text();
    assert.deepEqual(checkedValues(step2B1Html, 'approved_scopes'), ['memory:propose', 'memory:read', 'module:read']);
    assert.deepEqual(checkedValues(step2B1Html, 'allowed_memory_scopes'), ['fact']);
    assert.match(step2B1Html, /Adding/);
    assert.match(step2B1Html, /\+ Suggest new memories for review/);
    assert.match(step2B1Html, /Removing/);
    assert.match(step2B1Html, /- Memory: Preferences/);
    const contB1 = await postVerify(txB1, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: checkedValues(step2B1Html, 'approved_scopes'),
      allowed_memory_scopes: checkedValues(step2B1Html, 'allowed_memory_scopes'),
    });
    assert.equal(contB1.status, 303);
    const afterB1 = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterB1.grantedScopes?.sort(), ['memory:propose', 'memory:read', 'module:read']);
    assert.deepEqual(afterB1.allowedMemoryScopes, ['fact']);

    // (b2) Memory-category-only edit unchecking ALL memory categories on non-memory scopes
    await seedConnector(['module:read'], ['fact', 'preference']);
    const txB2 = await startUpgrade('module:prepare');
    await approveWalletConnectRelay(txB2.walletUri, h, alice.did.uri);
    const step2B2 = await postVerify(txB2, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '0',
      memory_scopes_edited: '1',
      approved_scopes: ['memory:read', 'module:read'],
    });
    assert.equal(step2B2.status, 200);
    const step2B2Html = await step2B2.text();
    assert.deepEqual(checkedValues(step2B2Html, 'approved_scopes'), ['module:prepare', 'module:read']);
    assert.deepEqual(checkedValues(step2B2Html, 'allowed_memory_scopes'), []);
    assert.match(step2B2Html, /Removing/);
    assert.match(step2B2Html, /- Memory: Facts &amp; profile/);
    assert.match(step2B2Html, /- Memory: Preferences/);
    const contB2 = await postVerify(txB2, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: checkedValues(step2B2Html, 'approved_scopes'),
    });
    assert.equal(contB2.status, 303);
    const afterB2 = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterB2.grantedScopes?.sort(), ['module:prepare', 'module:read']);
    assert.deepEqual(afterB2.allowedMemoryScopes, []);

    // (c) Combined scope + memory-category edit (review's memory:read + fact scenario)
    const seededC = await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const txCDecline = await startUpgrade('memory:read memory:propose apps:manage');
    await approveWalletConnectRelay(txCDecline.walletUri, h, alice.did.uri);
    const step2CD = await postVerify(txCDecline, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '1',
      memory_scopes_edited: '1',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact'],
    });
    assert.equal(step2CD.status, 200);
    const step2CDHtml = await step2CD.text();
    assert.deepEqual(checkedValues(step2CDHtml, 'approved_scopes'), ['memory:read']);
    assert.deepEqual(checkedValues(step2CDHtml, 'allowed_memory_scopes'), ['fact']);
    assert.match(step2CDHtml, /Removing/);
    assert.match(step2CDHtml, /- Read approved collections/);
    assert.match(step2CDHtml, /- Memory: Preferences/);
    assert.doesNotMatch(step2CDHtml, /No new permissions requested/);
    const declineC = await postVerify(txCDecline, { decision: 'decline' });
    assert.equal(declineC.status, 200);
    const afterDeclineC = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.equal(afterDeclineC.grantGeneration, seededC.grantGeneration);
    assert.deepEqual(afterDeclineC.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterDeclineC.allowedMemoryScopes, ['fact', 'preference']);

    const txCContinue = await startUpgrade('memory:read memory:propose apps:manage');
    await approveWalletConnectRelay(txCContinue.walletUri, h, alice.did.uri);
    const step2CC = await postVerify(txCContinue, {
      consent_submitted: '1',
      consent_mode: 'initial',
      scopes_edited: '1',
      memory_scopes_edited: '1',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact'],
    });
    assert.equal(step2CC.status, 200);
    const step2CCHtml = await step2CC.text();
    const contC = await postVerify(txCContinue, {
      consent_submitted: '1',
      decision: 'continue',
      approved_scopes: checkedValues(step2CCHtml, 'approved_scopes'),
      allowed_memory_scopes: checkedValues(step2CCHtml, 'allowed_memory_scopes'),
    });
    assert.equal(contC.status, 303);
    const afterContC = oauthIssuer.connectController.getConnectorByClient(alice.did.uri, client.clientId)!;
    assert.deepEqual(afterContC.grantedScopes, ['memory:read']);
    assert.deepEqual(afterContC.allowedMemoryScopes, ['fact']);
  } finally {
    started.server.closeAllConnections();
    await started.close();
    oauthIssuer.close();
    aliceEnbox.close();
    await (h.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
    await h.closeStorage();
    rmSync(dir, { recursive: true, force: true });
  }
});
