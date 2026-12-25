import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { connectorLineageGeneration } from '@briand/shared/capability-contract';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { MemoryMcpServer } from './mcp/server/index.js';
import { mintBrowserToken } from './test-support/http-test-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  approveWalletConnectRelay,
  createMcpBackgroundHarness,
  createWalletIdentityHarness,
  issueTestAccessToken,
  startAuthorizeTx,
  startMcpHttpTestServer,
} from './test-support/mcp-http-harness.js';
import { resolveOwnerApprovedOAuthScopes } from './wallet-oauth/oidc-issuer.js';

const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;

const checkedValues = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`name="${name}" value="([^"]+)"\\s+checked`, 'g'))].map(m => m[1]!).sort();

test('OAuth scope upgrade preserves lineage (apps, jobs, collections, ledger idempotency), rejects old token, while replace/revoke severs all', async () => {
  const h = await createMcpBackgroundHarness({
    prefix: 'item0',
    startWorkspace: false,
    siteOrigin: 'https://briand.app',
    publisher: {
      configured: true,
      publish: async (_ownerDid, artifact) => ({
        url: `https://${artifact.appId}.apps.briand.test/`,
        deploymentId: `dep-${artifact.versionId}`,
        publishedAt: new Date().toISOString(),
      }),
      unpublish: async () => {},
    },
  });
  const srv = await startMcpHttpTestServer({
    coordinator: h.coordinator,
    oauthIssuer: h.issuer,
    didResolver: h.f.harness.agent.did,
    dwnRpcClient: h.f.rpc,
  });
  const { f, owner, ledger, runner, issuer, workspace } = h;
  const grants = issuer.connectController;

  try {
    await f.approveModule(BILLS_BUNDLE, 'write');

    // 1. Initial connection without apps:publish
    const entry1 = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'module:read', 'module:prepare', 'memory:read'],
    });
    assert.equal(entry1.grantGeneration, 1);
    assert.equal(connectorLineageGeneration(entry1), 1);

    grants.approveConnectorModules(owner, entry1.spiffeId, connectorLineageGeneration(entry1), [BILLS_URI], 'write');
    await workspace.capture.upsertModule(
      owner,
      BILLS_URI,
      'bill',
      'item0-seed-bill',
      { payee: 'Fiber ISP', amount: { amount: '80', currency: 'USD' }, state: 'due' },
      'item0-seed-bill',
    );

    const mcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => grants.getConnectorById(entry1.entryId),
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.app',
      versionSecret: h.versionSecret,
    });

    // Seed verified preview app & waiting job under gen 1
    const nowIso = new Date().toISOString();
    const appId = 'app-item0-preview';
    const versionId = `v-${'a'.repeat(40)}`;
    const manifest: PersonalApp['manifest'] = {
      schemaVersion: 1,
      appId,
      name: 'Bills Tracker',
      description: 'Tracks monthly bills.',
      runtimeVersion: 1,
      bindings: [{ module: BILLS_URI, fingerprint: 'bills-fp', paths: ['bill'], permissions: ['read'] }],
      dataSources: [],
    };
    const personalApp: PersonalApp = {
      schemaVersion: 1,
      appId,
      name: 'Bills Tracker',
      description: 'Tracks monthly bills.',
      status: 'preview',
      currentVersion: versionId,
      verification: {
        status: 'verified',
        structuralPassed: true,
        requiredViews: [
          { id: 'desktop', completed: true },
          { id: 'mobile', completed: true },
        ],
        timedOut: false,
      },
      manifest,
      createdByActor: entry1.spiffeId,
      createdByGeneration: entry1.grantGeneration,
      createdByLineage: connectorLineageGeneration(entry1),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const appVersion: PersonalAppVersion = {
      schemaVersion: 1,
      appId,
      versionId,
      manifest,
      artifactDigest: 'sha256-fixture',
      source: { tsx: '', css: '' },
      createdAt: nowIso,
    };
    await workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'app',
      appId,
      personalApp as unknown as Record<string, unknown>,
      'item0-seed-app',
    );
    await workspace.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appVersion',
      `${appId}:${versionId}`,
      appVersion as unknown as Record<string, unknown>,
      'item0-seed-ver',
    );

    await runner.close();
    const pendingJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'apps.build',
      title: 'Clarify chart',
      input: { request: 'Build bills chart', modules: [BILLS_URI] },
      idempotencyKey: 'item0-pending-question',
      origin: {
        channel: 'mcp',
        actorId: entry1.spiffeId,
        grantGeneration: entry1.grantGeneration,
        lineageGeneration: connectorLineageGeneration(entry1),
        grantedScopes: ['apps:manage'],
      },
    });
    const claimed = ledger.claim(30_000, ['apps.build']);
    assert.equal(claimed?.job.id, pendingJob.id);
    ledger.wait(
      claimed!,
      'waiting_review',
      { code: 'APP_CLARIFICATION_REQUIRED', message: 'Should bills be grouped by month?' },
      { question: 'Should bills be grouped by month?', questionRound: 1 },
    );

    // Stable MCP job identity in ledger across upgrade (gen 1 -> gen 2, same lineage 1) vs replacement / changed input conflicts
    const payloadInput = {
      memory: { content: 'Prefers dark mode in editor.', category: 'preference', kind: 'preference' },
    };
    const enqueueMem = (
      grantGeneration: number,
      lineageGeneration: number,
      input: Record<string, unknown> = payloadInput,
      grantedScopes?: string[],
    ) =>
      ledger.enqueue({
        ownerDid: owner,
        kind: 'memory.propose',
        title: 'Propose memory',
        input,
        idempotencyKey: 'k-lineage',
        origin: { channel: 'mcp', actorId: entry1.spiffeId, grantGeneration, lineageGeneration, grantedScopes },
      });
    const ledgerJob = enqueueMem(1, 1, payloadInput, ['memory:propose']);
    assert.equal(enqueueMem(2, 1, payloadInput, ['memory:propose', 'module:read']).id, ledgerJob.id);
    assert.throws(() => enqueueMem(3, 3), /different work/);
    assert.throws(() => enqueueMem(2, 1, { memory: { content: 'Different content.' } }), /different work/);

    const oldToken = await issueTestAccessToken(issuer, {
      entry: entry1,
      resource: `${srv.baseUrl}/mcp`,
      scope: 'apps:manage module:read module:prepare memory:read',
    });
    await assert.rejects(
      () =>
        mcp.callTool(
          'app_publish',
          { appId, versionId, idempotencyKey: 'pub-before' },
          { expectedGrantGeneration: 1, grantedScopes: ['apps:manage', 'module:read'] },
        ),
      (err: { code?: string }) => err.code === 'INSUFFICIENT_SCOPE',
    );

    // 2. Scope upgrade bumps grantGeneration, preserves lineageGeneration & approved collections, rejects gen-1 token
    const entry2 = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'apps:publish', 'module:read', 'module:prepare', 'memory:read'],
      mode: 'upgrade',
    });
    assert.equal(entry2.grantGeneration, 2);
    assert.equal(connectorLineageGeneration(entry2), 1);
    assert.equal(entry2.moduleAccess?.[BILLS_URI], 'write');
    assert.equal((await srv.rpc(oldToken.access_token, 'ping')).status, 401);

    const gen2Ctx = { expectedGrantGeneration: 2, grantedScopes: entry2.grantedScopes };
    const listedAfter = (await mcp.callTool('app_list', {}, gen2Ctx)) as { apps: Array<{ appId: string }> };
    assert.ok(listedAfter.apps.some(a => a.appId === appId));
    assert.ok(
      (
        (await mcp.callTool('app_publish', { appId, versionId, idempotencyKey: 'pub-after' }, gen2Ctx)) as {
          jobId: string;
        }
      ).jobId,
    );
    assert.equal(
      ((await mcp.callTool('job_status', { jobId: pendingJob.id }, gen2Ctx)) as { jobId: string }).jobId,
      pendingJob.id,
    );
    assert.equal(
      (
        (await mcp.callTool(
          'job_respond',
          { jobId: pendingJob.id, action: 'answer', answer: 'Yes, group by month.', expectedRound: 1 },
          gen2Ctx,
        )) as { jobId: string }
      ).jobId,
      pendingJob.id,
    );
    const billsAfter = (await mcp.callTool('record_search', { protocol: BILLS_URI, path: 'bill' }, gen2Ctx)) as {
      records?: Array<{ data: { payee: string } }>;
    };
    assert.ok(billsAfter.records?.some(r => r.data.payee === 'Fiber ISP'));

    // 3. Explicit replace rotates lineage and severs apps, jobs, and collections
    const entryReplaced = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'apps:publish', 'module:read', 'memory:read'],
      mode: 'replace',
    });
    assert.equal(entryReplaced.grantGeneration, 3);
    assert.equal(connectorLineageGeneration(entryReplaced), 3);
    assert.equal(entryReplaced.moduleAccess?.[BILLS_URI], undefined);

    const gen3Ctx = { expectedGrantGeneration: 3, grantedScopes: entryReplaced.grantedScopes };
    assert.equal(
      ((await mcp.callTool('app_list', {}, gen3Ctx)) as { apps: Array<{ appId: string }> }).apps.some(
        a => a.appId === appId,
      ),
      false,
    );
    await assert.rejects(
      () => mcp.callTool('job_status', { jobId: pendingJob.id }, gen3Ctx),
      (err: { code?: string }) => err.code === 'NOT_FOUND',
    );
    assert.equal(
      ((await mcp.callTool('record_search', { protocol: BILLS_URI, path: 'bill' }, gen3Ctx)) as { status?: string })
        .status,
      'access_needed',
    );

    // 4. Revoke + reconnect starts a fresh lineage even if mode:'upgrade' is passed
    grants.revokeConnectorEntry(owner, entryReplaced.entryId);
    const entryAfterRevoke = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read'],
      mode: 'upgrade',
    });
    assert.equal(entryAfterRevoke.grantGeneration, 5);
    assert.equal(connectorLineageGeneration(entryAfterRevoke), 5);
  } finally {
    await srv.close();
    await h.close();
  }
});

test('Verified two-step upgrade confirmation: prefill privacy, DID caching, restart survival, concurrent Continue, invalid forms & empty memory scopes', async () => {
  const wallet = await createWalletIdentityHarness({ configureBriand: true, extraNames: ['Bob'] });
  const bob = wallet.extraIdentities[0]!;
  let resolveCalls = 0;
  const countingResolver = {
    async resolve(did: string, options?: unknown) {
      resolveCalls += 1;
      return wallet.harness.agent.did.resolve(did, options as never);
    },
  };
  const srv = await startMcpHttpTestServer({
    dbPath: join(wallet.dir, 'oauth.sqlite'),
    didResolver: countingResolver,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const redirectUri = 'http://127.0.0.1:9999/callback';

  try {
    const client = srv.grants.registerDcrClient({ client_name: 'Test Upgrade Client', redirect_uris: [redirectUri] });
    const aliceToken = (await mintBrowserToken(srv.baseUrl, { owner: wallet.identity.did })).token;
    const bobToken = (await mintBrowserToken(srv.baseUrl, { owner: bob.did })).token;

    // 1. First-connection HTML defaults vs opt-in scopes
    const initialTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'memory:read',
    });
    for (const scope of [
      'memory:read',
      'memory:propose',
      'module:read',
      'module:prepare',
      'apps:manage',
      'offline_access',
    ]) {
      assert.match(initialTx.html, new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`));
    }
    for (const scope of ['apps:publish', 'conversation:sync', 'session:read']) {
      assert.doesNotMatch(initialTx.html, new RegExp(`name="approved_scopes" value="${scope}"\\s+checked`));
    }

    const seeded = await srv.grants.upsertConnectorEntry({
      ownerDid: wallet.ownerDid,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact', 'preference'],
      grantedScopes: ['memory:read', 'module:read'],
    });
    const initialGeneration = seeded.grantGeneration;

    // 2. Unauthenticated & mismatched-browser status polls hide prefill and cache Alice's DID verification once
    const upg1 = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'memory:propose apps:manage',
    });
    await approveWalletConnectRelay(upg1.walletUri, wallet.harness, wallet.ownerDid);
    const getStatus = (token?: string) =>
      fetch(
        `${srv.baseUrl}/oauth/authorize/${upg1.txId}/status`,
        token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      ).then(r => r.json()) as Promise<Record<string, unknown>>;

    const anonStatus = await getStatus();
    assert.deepEqual(
      [anonStatus.is_upgrade, anonStatus.existing_scopes, anonStatus.prefill_scopes, anonStatus.existing_memory_scopes],
      [undefined, undefined, undefined, undefined],
    );

    const beforeResolve = resolveCalls;
    const bobStatus = await getStatus(bobToken);
    assert.deepEqual([bobStatus.status, bobStatus.is_upgrade], ['wallet_verified_pending_consent', undefined]);
    const afterFirstVerifyResolves = resolveCalls;
    assert.ok(afterFirstVerifyResolves > beforeResolve);

    await getStatus(bobToken);
    const aliceStatus = await getStatus(aliceToken);
    assert.equal(resolveCalls, afterFirstVerifyResolves, 'repeated polls reuse cached owner DID verification');
    assert.deepEqual(
      [aliceStatus.is_upgrade, aliceStatus.existing_scopes, aliceStatus.existing_memory_scopes],
      [true, ['memory:read', 'module:read'], ['fact', 'preference']],
    );

    // Unauthenticated /verify pauses at Step 2 HTML (no script, same cookie + consent_csrf); wrong cookie -> 403
    const verifyRes = await upg1.postVerify({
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
    assert.equal(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)?.grantGeneration, initialGeneration);

    assert.equal(
      (
        await upg1.postVerify(
          { decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] },
          { cookie: 'briand_oauth_consent=wrong-nonce-value-00000000' },
        )
      ).status,
      403,
    );

    // Cold SQLite restart preserves pending confirmation; concurrent Continue allows at most one winner
    await srv.restart({ keepPort: true });
    const [rA, rB] = await Promise.all([
      upg1.postVerify({ decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] }),
      upg1.postVerify({ decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] }),
    ]);
    assert.deepEqual(
      [rA.status, rB.status].sort((a, b) => a - b),
      [303, 409],
    );
    const updatedConn = srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!;
    assert.deepEqual(updatedConn.grantedScopes?.sort(), ['memory:propose', 'memory:read']);
    assert.deepEqual(updatedConn.allowedMemoryScopes, ['fact', 'preference']);
    assert.equal(
      (await upg1.postVerify({ decision: 'continue', approved_scopes: ['memory:read', 'memory:propose'] })).status,
      409,
    );

    // 3. Declined upgrade leaves prior grant untouched
    const upg2 = await startAuthorizeTx(srv.baseUrl, { clientId: client.clientId, redirectUri, scope: 'apps:publish' });
    await approveWalletConnectRelay(upg2.walletUri, wallet.harness, wallet.ownerDid);
    assert.equal((await upg2.postVerify({ consent_mode: 'initial' })).status, 200);
    const declineRes = await upg2.postVerify({ decision: 'decline' });
    assert.equal(declineRes.status, 200);
    assert.match(await declineRes.text(), /Permission update declined/);
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)?.grantedScopes?.sort(), [
      'memory:propose',
      'memory:read',
    ]);

    // 4. Unedited Step 1 default never leaks into Step 2; expired pending tx returns 410 & purges encrypted_payload
    const upg3 = await startAuthorizeTx(srv.baseUrl, { clientId: client.clientId, redirectUri, scope: 'apps:publish' });
    await approveWalletConnectRelay(upg3.walletUri, wallet.harness, wallet.ownerDid);
    const genBeforeHtml = srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.grantGeneration;
    const htmlVerify = await upg3.postVerify({
      consent_submitted: '1',
      consent_mode: 'initial',
      approved_scopes: 'module:read',
    });
    assert.equal(htmlVerify.status, 200);
    const htmlBody = await htmlVerify.text();
    assert.doesNotMatch(htmlBody, /value="module:read"\s+checked/);
    assert.equal(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.grantGeneration, genBeforeHtml);

    srv.issuer.walletTransactions.db
      .prepare('UPDATE wallet_transactions SET expires_at = ? WHERE transaction_id = ?')
      .run(Date.now() - 1000, upg3.txId);
    assert.equal(
      (await upg3.postVerify({ decision: 'continue', approved_scopes: ['memory:read', 'apps:manage', 'apps:publish'] }))
        .status,
      410,
    );
    const expiredRow = srv.issuer.walletTransactions.db
      .prepare('SELECT status, encrypted_payload FROM wallet_transactions WHERE transaction_id = ?')
      .get(upg3.txId) as { status: string; encrypted_payload: unknown };
    assert.equal(expiredRow.status, 'expired');
    assert.equal(expiredRow.encrypted_payload, null);

    // 5. Invalid HTML submissions (empty, offline-only, memory scope with zero memory kinds) -> 400; module:read with zero memory kinds -> 303
    const upg4 = await startAuthorizeTx(srv.baseUrl, { clientId: client.clientId, redirectUri, scope: 'module:read' });
    await approveWalletConnectRelay(upg4.walletUri, wallet.harness, wallet.ownerDid);
    assert.equal((await upg4.postVerify({ consent_mode: 'initial' })).status, 200);
    const beforeInvalidGen = srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.grantGeneration;
    for (const fields of [
      { consent_submitted: '1', decision: 'continue' },
      { consent_submitted: '1', decision: 'continue', approved_scopes: 'offline_access' },
      { consent_submitted: '1', decision: 'continue', approved_scopes: 'memory:read' },
    ]) {
      assert.equal((await upg4.postVerify(fields)).status, 400);
      assert.equal(
        srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.grantGeneration,
        beforeInvalidGen,
      );
    }
    assert.equal(
      (await upg4.postVerify({ consent_submitted: '1', decision: 'continue', approved_scopes: 'module:read' })).status,
      303,
    );
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.grantedScopes, ['module:read']);
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.allowedMemoryScopes, []);

    // 6. Explicitly empty allowedMemoryScopes stays empty across upgrade render/POST and requires selecting a kind for memory:read
    const aliceToken2 = (await mintBrowserToken(srv.baseUrl, { owner: wallet.identity.did })).token;
    await srv.grants.upsertConnectorEntry({
      ownerDid: wallet.ownerDid,
      clientId: client.clientId,
      displayName: 'Test Upgrade Client',
      mode: 'upgrade',
      explicitMemoryScopes: true,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: [],
      grantedScopes: ['module:read'],
    });
    const emptyMemTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'module:read',
      headers: { Authorization: `Bearer ${aliceToken2}` },
    });
    assert.doesNotMatch(emptyMemTx.html, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(emptyMemTx.html, /if \(Array\.isArray\(memScopes\)\)/);
    await approveWalletConnectRelay(emptyMemTx.walletUri, wallet.harness, wallet.ownerDid);
    assert.equal(
      (
        await emptyMemTx.postVerify(
          { consent_submitted: '1', consent_mode: 'upgrade_prefilled', approved_scopes: 'module:read' },
          { headers: { Authorization: `Bearer ${aliceToken2}` } },
        )
      ).status,
      303,
    );
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.allowedMemoryScopes, []);

    const memReqTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'memory:read',
      headers: { Authorization: `Bearer ${aliceToken2}` },
    });
    assert.match(memReqTx.html, /name="approved_scopes" value="memory:read"[^>]*\schecked\b/);
    assert.match(memReqTx.html, /name="approved_scopes" value="module:read"[^>]*\schecked\b/);
    assert.doesNotMatch(memReqTx.html, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    await approveWalletConnectRelay(memReqTx.walletUri, wallet.harness, wallet.ownerDid);
    const memReqFail = await memReqTx.postVerify(
      { consent_submitted: '1', consent_mode: 'upgrade_prefilled', approved_scopes: 'memory:read module:read' },
      { headers: { Authorization: `Bearer ${aliceToken2}` } },
    );
    assert.equal(memReqFail.status, 400);
    const memReqFailHtml = await memReqFail.text();
    assert.doesNotMatch(memReqFailHtml, /name="allowed_memory_scopes"[^>]*\schecked\b/);
    assert.match(memReqFailHtml, /id="verify-form"/);
    assert.equal(
      (
        await memReqTx.postVerify(
          {
            consent_submitted: '1',
            consent_mode: 'upgrade_prefilled',
            allowed_memory_scopes: 'fact',
            approved_scopes: ['memory:read', 'module:read'],
          },
          { headers: { Authorization: `Bearer ${aliceToken2}` } },
        )
      ).status,
      303,
    );
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!.allowedMemoryScopes, ['fact']);
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('Production OAuth blocks format=json, cross-origin/missing-cookie/bad-CSRF /verify & confirm, and programmatic scope escalation', async () => {
  // Unit check: resolveOwnerApprovedOAuthScopes rejects unrequested scope escalation outside interactiveConsent
  assert.throws(
    () =>
      resolveOwnerApprovedOAuthScopes({
        requestedScopes: ['memory:read'],
        ownerSelectedScopes: ['memory:read', 'apps:publish', 'apps:manage'],
      }),
    (err: { status?: number; code?: string }) => err.status === 403 && err.code === 'invalid_scope',
  );
  assert.deepEqual(
    resolveOwnerApprovedOAuthScopes({
      requestedScopes: ['memory:read'],
      ownerSelectedScopes: ['memory:read', 'memory:propose', 'offline_access'],
      interactiveConsent: true,
    }),
    ['memory:read', 'memory:propose', 'offline_access'],
  );

  const wallet = await createWalletIdentityHarness({ name: 'Alice Prod Consent', configureBriand: true });
  const prodIssuerUrl = 'https://api.briand.app';
  const srv = await startMcpHttpTestServer({
    dbPath: join(wallet.dir, 'prod-oauth.sqlite'),
    origin: 'https://briand.app',
    audience: ['https://briand.app'],
    issuerUrl: prodIssuerUrl,
    production: true,
    didResolver: { resolve: async (did: string) => wallet.harness.agent.did.resolve(did) } as never,
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });

  try {
    const client = srv.grants.registerDcrClient({
      client_name: 'Prod Test Client',
      redirect_uris: ['https://client.example/callback'],
    });
    const tx = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri: 'https://client.example/callback',
      resource: `${prodIssuerUrl}/mcp`,
      scope: 'memory:read',
      headers: { Accept: 'application/json' },
      extraParams: { format: 'json' },
    });
    assert.match(tx.res.headers.get('content-type') || '', /text\/html/);
    const setCookie = tx.res.headers.get('set-cookie') || '';
    assert.match(setCookie, /^briand_oauth_consent=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Secure/i);
    assert.ok(tx.txId && tx.consentCsrf);

    // Cross-origin (evil + sibling web origin), cross-site, missing cookie (no retry form), and bad CSRF all fail 403
    for (const badOrigin of ['https://evil.example', 'https://briand.app']) {
      assert.equal(
        (await tx.postVerify({ consent_submitted: '1', approved_scopes: 'memory:read' }, { origin: badOrigin })).status,
        403,
      );
    }
    assert.equal(
      (
        await tx.postVerify(
          { consent_submitted: '1', approved_scopes: 'memory:read' },
          { origin: '', headers: { 'Sec-Fetch-Site': 'cross-site' } },
        )
      ).status,
      403,
    );
    const missingCookieRes = await tx.postVerify(
      { consent_submitted: '1', approved_scopes: 'memory:read' },
      { origin: prodIssuerUrl, cookie: '' },
    );
    assert.equal(missingCookieRes.status, 403);
    assert.doesNotMatch(await missingCookieRes.text(), /id="verify-form"/);
    assert.equal(
      (
        await tx.postVerify(
          { consent_submitted: '1', consent_csrf: 'wrong-csrf-token-00000000', approved_scopes: 'memory:read' },
          { origin: prodIssuerUrl },
        )
      ).status,
      403,
    );

    // Seed existing connection, approve via relay (rewriting prodIssuerUrl -> local baseUrl), trigger Step 2 HTML even with Accept: application/json
    await srv.grants.upsertConnectorEntry({
      ownerDid: wallet.ownerDid,
      clientId: client.clientId,
      displayName: client.displayName,
      allowedProtocols: [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: ['fact'],
      grantedScopes: ['memory:read'],
    });
    const pendingUri = srv.issuer.walletTransactions.getPendingWalletUri(tx.txId)!;
    await approveWalletConnectRelay(pendingUri, wallet.harness, wallet.ownerDid, prodIssuerUrl, {
      from: prodIssuerUrl,
      to: srv.baseUrl,
    });

    const upgradeVerify = await tx.postVerify(
      { consent_submitted: '1', consent_mode: 'initial', approved_scopes: 'memory:read' },
      { origin: prodIssuerUrl, headers: { Accept: 'application/json' } },
    );
    assert.equal(upgradeVerify.status, 200);
    assert.match(upgradeVerify.headers.get('content-type') || '', /text\/html/);
    const confirmHtml = await upgradeVerify.text();
    assert.match(confirmHtml, new RegExp(`action="/oauth/authorize/${tx.txId}/verify"`));
    assert.match(confirmHtml, new RegExp(`name="consent_csrf" value="${tx.consentCsrf}"`));

    // Cross-origin & missing-cookie Step 2 confirm -> 403; legitimate same-origin confirm -> 303
    assert.equal(
      (
        await tx.postVerify(
          {
            consent_submitted: '1',
            decision: 'continue',
            approved_scopes: 'memory:read',
            allowed_memory_scopes: 'fact',
          },
          { origin: 'https://evil.example' },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await tx.postVerify(
          {
            consent_submitted: '1',
            decision: 'continue',
            approved_scopes: 'memory:read',
            allowed_memory_scopes: 'fact',
          },
          { origin: prodIssuerUrl, cookie: '' },
        )
      ).status,
      403,
    );
    const okConfirm = await tx.postVerify(
      {
        consent_submitted: '1',
        decision: 'continue',
        approved_scopes: ['memory:read', 'memory:propose'],
        allowed_memory_scopes: 'fact',
      },
      { origin: prodIssuerUrl, headers: { 'Sec-Fetch-Site': 'same-origin' } },
    );
    assert.equal(okConfirm.status, 303);
    assert.ok(new URL(okConfirm.headers.get('location')!).searchParams.get('code'));
    assert.deepEqual(srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)?.grantedScopes?.sort(), [
      'memory:propose',
      'memory:read',
    ]);
  } finally {
    await srv.close();
    await wallet.close();
  }
});

test('two-step OAuth upgrade preserves explicit scope-only, memory-category-only, and combined edits separately', async () => {
  const wallet = await createWalletIdentityHarness({ configureBriand: true });
  const srv = await startMcpHttpTestServer({
    dbPath: join(wallet.dir, 'oauth.sqlite'),
    didResolver: { resolve: (did, opts) => wallet.harness.agent.did.resolve(did, opts as never) },
    defaultDwnEndpoints: ['https://dwn.example.test'],
  });
  const redirectUri = 'http://127.0.0.1:9999/callback';

  try {
    const client = srv.grants.registerDcrClient({ client_name: 'Edited Upgrade Client', redirect_uris: [redirectUri] });
    const seedConnector = (grantedScopes: string[], allowedMemoryScopes: ('fact' | 'preference' | 'decision')[]) =>
      srv.grants.upsertConnectorEntry({
        ownerDid: wallet.ownerDid,
        clientId: client.clientId,
        displayName: client.displayName,
        mode: 'upgrade',
        explicitMemoryScopes: true,
        allowedProtocols: [BRIAND_PROTOCOL_URI],
        allowedMemoryScopes,
        grantedScopes,
      });
    const runStep2 = async (scope: string, step1Fields: Record<string, string | string[]>) => {
      const tx = await startAuthorizeTx(srv.baseUrl, { clientId: client.clientId, redirectUri, scope });
      await approveWalletConnectRelay(tx.walletUri, wallet.harness, wallet.ownerDid);
      const res = await tx.postVerify({ consent_submitted: '1', consent_mode: 'initial', ...step1Fields });
      assert.equal(res.status, 200);
      return { tx, html: await res.text() };
    };
    const continueStep2 = async (tx: Awaited<ReturnType<typeof startAuthorizeTx>>, step2Html: string) => {
      const mems = checkedValues(step2Html, 'allowed_memory_scopes');
      const res = await tx.postVerify({
        consent_submitted: '1',
        decision: 'continue',
        approved_scopes: checkedValues(step2Html, 'approved_scopes'),
        ...(mems.length ? { allowed_memory_scopes: mems } : {}),
      });
      assert.equal(res.status, 303);
      return srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!;
    };

    // (a) Scope-only edit: scopes_edited=1, memory_scopes_edited=0 keeps existing memory categories and applies scope edit
    const seededA = await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const scopeOnlyFields = {
      scopes_edited: '1',
      memory_scopes_edited: '0',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact', 'preference', 'decision', 'constraint'],
    };
    const txA = await startAuthorizeTx(srv.baseUrl, {
      clientId: client.clientId,
      redirectUri,
      scope: 'memory:read memory:propose apps:manage',
    });
    const retryA = await txA.postVerify({ consent_submitted: '1', consent_mode: 'initial', ...scopeOnlyFields });
    assert.equal(retryA.status, 409);
    const retryAHtml = await retryA.text();
    assert.match(retryAHtml, /name="scopes_edited" value="1"/);
    assert.match(retryAHtml, /name="memory_scopes_edited" value="0"/);

    await approveWalletConnectRelay(txA.walletUri, wallet.harness, wallet.ownerDid);
    const step2AHtml = await (
      await txA.postVerify({ consent_submitted: '1', consent_mode: 'initial', ...scopeOnlyFields })
    ).text();
    assert.deepEqual(checkedValues(step2AHtml, 'approved_scopes'), ['memory:read']);
    assert.deepEqual(checkedValues(step2AHtml, 'allowed_memory_scopes'), ['fact', 'preference']);
    assert.match(step2AHtml, /Removing/);
    assert.match(step2AHtml, /- Read approved collections/);
    assert.doesNotMatch(step2AHtml, /- Memory:|No new permissions requested/);
    assert.equal((await txA.postVerify({ decision: 'decline' })).status, 200);
    const afterDeclineA = srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!;
    assert.equal(afterDeclineA.grantGeneration, seededA.grantGeneration);
    assert.deepEqual(afterDeclineA.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterDeclineA.allowedMemoryScopes, ['fact', 'preference']);

    const { tx: txA2, html: step2A2Html } = await runStep2('memory:read memory:propose apps:manage', scopeOnlyFields);
    const afterContA2 = await continueStep2(txA2, step2A2Html);
    assert.deepEqual(afterContA2.grantedScopes, ['memory:read']);
    assert.deepEqual(afterContA2.allowedMemoryScopes, ['fact', 'preference']);

    // (b1) Memory-category-only edit (keeping one): scopes_edited=0, memory_scopes_edited=1 keeps upgrade prefill scopes
    await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const { tx: txB1, html: step2B1Html } = await runStep2('memory:read memory:propose', {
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
    assert.deepEqual(checkedValues(step2B1Html, 'approved_scopes'), ['memory:propose', 'memory:read', 'module:read']);
    assert.deepEqual(checkedValues(step2B1Html, 'allowed_memory_scopes'), ['fact']);
    assert.match(step2B1Html, /Adding[\s\S]*\+ Suggest new memories for review/);
    assert.match(step2B1Html, /Removing[\s\S]*- Memory: Preferences/);
    const afterB1 = await continueStep2(txB1, step2B1Html);
    assert.deepEqual(afterB1.grantedScopes?.sort(), ['memory:propose', 'memory:read', 'module:read']);
    assert.deepEqual(afterB1.allowedMemoryScopes, ['fact']);

    // (b2) Memory-category-only edit unchecking ALL memory categories on non-memory scopes
    await seedConnector(['module:read'], ['fact', 'preference']);
    const { tx: txB2, html: step2B2Html } = await runStep2('module:prepare', {
      scopes_edited: '0',
      memory_scopes_edited: '1',
      approved_scopes: ['memory:read', 'module:read'],
    });
    assert.deepEqual(checkedValues(step2B2Html, 'approved_scopes'), ['module:prepare', 'module:read']);
    assert.deepEqual(checkedValues(step2B2Html, 'allowed_memory_scopes'), []);
    assert.match(step2B2Html, /Removing[\s\S]*- Memory: Facts &amp; profile[\s\S]*- Memory: Preferences/);
    const afterB2 = await continueStep2(txB2, step2B2Html);
    assert.deepEqual(afterB2.grantedScopes?.sort(), ['module:prepare', 'module:read']);
    assert.deepEqual(afterB2.allowedMemoryScopes, []);

    // (c) Combined scope + memory-category edit (Decline preserves prior grant; Continue applies both)
    const seededC = await seedConnector(['memory:read', 'module:read'], ['fact', 'preference']);
    const combinedFields = {
      scopes_edited: '1',
      memory_scopes_edited: '1',
      approved_scopes: ['memory:read'],
      allowed_memory_scopes: ['fact'],
    };
    const { tx: txCDecline, html: step2CDHtml } = await runStep2(
      'memory:read memory:propose apps:manage',
      combinedFields,
    );
    assert.deepEqual(checkedValues(step2CDHtml, 'approved_scopes'), ['memory:read']);
    assert.deepEqual(checkedValues(step2CDHtml, 'allowed_memory_scopes'), ['fact']);
    assert.match(step2CDHtml, /Removing[\s\S]*- Read approved collections[\s\S]*- Memory: Preferences/);
    assert.doesNotMatch(step2CDHtml, /No new permissions requested/);
    assert.equal((await txCDecline.postVerify({ decision: 'decline' })).status, 200);
    const afterDeclineC = srv.grants.getConnectorByClient(wallet.ownerDid, client.clientId)!;
    assert.equal(afterDeclineC.grantGeneration, seededC.grantGeneration);
    assert.deepEqual(afterDeclineC.grantedScopes?.sort(), ['memory:read', 'module:read']);
    assert.deepEqual(afterDeclineC.allowedMemoryScopes, ['fact', 'preference']);

    const { tx: txCContinue, html: step2CCHtml } = await runStep2(
      'memory:read memory:propose apps:manage',
      combinedFields,
    );
    const afterContC = await continueStep2(txCContinue, step2CCHtml);
    assert.deepEqual(afterContC.grantedScopes, ['memory:read']);
    assert.deepEqual(afterContC.allowedMemoryScopes, ['fact']);
  } finally {
    await srv.close();
    await wallet.close();
  }
});
