import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import { connectorLineageGeneration } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { PersonalApp, PersonalAppVersion } from '@briand/shared/personal-apps';
import { createApp } from './app.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceAuth } from './inference-auth.js';
import {
  MAX_INJECTED_CONTEXT_CHARS,
  parseBoundedHookStdin,
  readTranscriptJsonlDelta,
  runLifecycleHook,
} from './mcp/hook-adapter.js';
import { FileHookStateStore, InMemoryHookStateStore } from './test-support/hook-state-stores.js';
import { MEMORY_MCP_TOOLS, MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  CANONICAL_MCP_TOOL_NAMES,
  getToolSchemaValidator,
  MCP_TOOL_INPUT_SCHEMAS,
  validateMcpToolArguments,
} from './mcp/tool-contracts.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

const execFileAsync = promisify(execFile);

const BILLS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'bills')!;
const BILLS_URI = BILLS_BUNDLE.definition.module;
const FILES_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'files')!;
const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const until = async (check: () => boolean, explain: () => string, timeoutMs = 25_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error(`Timed out waiting: ${explain()}`);
};

function findFileReferenceField(bundle: typeof BILLS_BUNDLE, pathName: string): string {
  const schema = Object.values(bundle.schemas).find(
    s => typeof s === 'object' && s && '$id' in s && typeof s.$id === 'string' && s.$id.endsWith(`/${pathName}`),
  ) as Record<string, unknown> | undefined;
  const props = (schema?.properties ?? {}) as Record<string, unknown>;
  for (const field of Object.keys(props)) {
    if (schemaAllowsFileReference(schema, field).allowed) return field;
  }
  throw new Error(`No file reference field found on ${bundle.id}/${pathName}`);
}

test('Item 0: OAuth scope upgrade preserves lineage (apps, jobs, collections, idempotency), rejects old token, while replace/revoke severs all', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'item0-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'item0-jobs.sqlite'),
    secret: 'item0-ledger-secret-32-bytes-long!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => {},
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;

  const issuer = new OAuthIssuer({ masterKey: 'item0-issuer-secret-at-least-32-bytes' });
  const grants = issuer.connectController;
  const workspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: grants,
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

  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({ audience: 'http://127.0.0.1:5173' }),
    coordinator,
    oauthIssuer: issuer,
    didResolver: f.harness.agent.did,
    dwnRpcClient: f.rpc,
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
    await f.approveModule(BILLS_BUNDLE, 'write');

    // 1. Initial connection with apps:manage + module:read + module:prepare (no apps:publish yet)
    const entry1 = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'module:read', 'module:prepare', 'memory:read'],
    });
    assert.equal(entry1.grantGeneration, 1);
    assert.equal(connectorLineageGeneration(entry1), 1);

    // Approve Bills read+write on this connector
    grants.approveConnectorModules(owner, entry1.spiffeId, connectorLineageGeneration(entry1), [BILLS_URI], 'write');
    // Seed a bill record directly in DWN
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
      versionSecret: issuer.deriveSecret(`briand-mcp-version-v1:${owner}`),
    });

    // Seed an app owned by this connector under generation 1 + verified preview version
    const nowIso = new Date().toISOString();
    const appId = 'app-item0-preview';
    const versionId = `v-${'a'.repeat(40)}`;
    const manifest: PersonalApp['manifest'] = {
      schemaVersion: 1,
      appId,
      name: 'Bills Tracker',
      description: 'Tracks monthly bills.',
      runtimeVersion: 1,
      bindings: [
        {
          module: BILLS_URI,
          fingerprint: 'bills-fp',
          paths: ['bill'],
          permissions: ['read'],
        },
      ],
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
        requestedCheckIds: ['boot'],
        executedCheckIds: ['boot'],
        passedCheckIds: ['boot'],
        failedChecks: [],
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
      sourceArchive: '',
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

    // Create a pending job created under generation 1 before reauthorization
    // Stop runner briefly so we can deterministically put the job into waiting_review with a question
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
    // Put job into waiting_review with an app-builder question
    const claimed = ledger.claim(30_000, ['apps.build']);
    assert.equal(claimed?.job.id, pendingJob.id);
    ledger.wait(
      claimed!,
      'waiting_review',
      { code: 'APP_CLARIFICATION_REQUIRED', message: 'Should bills be grouped by month?' },
      { question: 'Should bills be grouped by month?', questionRound: 1 },
    );

    // Mint an old token at grantGeneration 1 before upgrade
    const oldToken = await issuer.mintConnectorAccessToken({
      entry: entry1,
      resource: `${baseUrl}/mcp`,
      scope: 'apps:manage module:read module:prepare memory:read',
    });

    // Confirm publishing is rejected before adding apps:publish
    await assert.rejects(
      () =>
        mcp.callTool(
          'app_publish',
          { appId, versionId, idempotencyKey: 'pub-before-upgrade' },
          {
            expectedGrantGeneration: 1,
            grantedScopes: ['apps:manage', 'module:read'],
          },
        ),
      (err: unknown) => (err as { code?: string }).code === 'INSUFFICIENT_SCOPE',
    );

    // 2. OAuth scope UPGRADE: same owner + same clientId, adding apps:publish
    const entry2 = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'apps:publish', 'module:read', 'module:prepare', 'memory:read'],
      mode: 'upgrade',
    });
    assert.equal(entry2.grantGeneration, 2, 'grantGeneration bumps on upgrade');
    assert.equal(connectorLineageGeneration(entry2), 1, 'lineageGeneration stays stable across upgrade');
    assert.equal(entry2.moduleAccess?.[BILLS_URI], 'write', 'approved collection access carried forward');

    // Old access token (gen 1) MUST be rejected with HTTP 401 after upgrade
    const oldTokenRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldToken.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(oldTokenRes.status, 401, 'old token from gen 1 is rejected after upgrade');

    // After upgrade (gen 2, lineage 1):
    // a) App is STILL listed in app_list
    const listedAfter = (await mcp.callTool(
      'app_list',
      {},
      {
        expectedGrantGeneration: 2,
        grantedScopes: entry2.grantedScopes,
      },
    )) as { apps: Array<{ appId: string }> };
    assert.ok(
      listedAfter.apps.some(a => a.appId === appId),
      'app built before upgrade stays listed after upgrade',
    );

    // b) App is STILL publishable with the newly added apps:publish scope
    const pubAfter = (await mcp.callTool(
      'app_publish',
      { appId, versionId, idempotencyKey: 'pub-after-upgrade' },
      {
        expectedGrantGeneration: 2,
        grantedScopes: entry2.grantedScopes,
      },
    )) as { jobId: string };
    assert.ok(pubAfter.jobId, 'app_publish succeeds after scope upgrade');

    // c) Pending job from before upgrade can STILL be read and answered
    const jobBeforeAnswer = (await mcp.callTool(
      'job_status',
      { jobId: pendingJob.id },
      {
        expectedGrantGeneration: 2,
        grantedScopes: entry2.grantedScopes,
      },
    )) as { jobId: string; status: string };
    assert.equal(jobBeforeAnswer.jobId, pendingJob.id);
    const answered = (await mcp.callTool(
      'job_respond',
      {
        jobId: pendingJob.id,
        action: 'answer',
        answer: 'Yes, group by month.',
        expectedRound: 1,
      },
      {
        expectedGrantGeneration: 2,
        grantedScopes: entry2.grantedScopes,
      },
    )) as { jobId: string };
    assert.equal(answered.jobId, pendingJob.id, 'pending job from gen 1 is answerable after upgrade');

    // d) Previously approved Bills collection is STILL readable without re-prompting
    const billsAfter = (await mcp.callTool(
      'record_search',
      { protocol: BILLS_URI, path: 'bill' },
      {
        expectedGrantGeneration: 2,
        grantedScopes: entry2.grantedScopes,
      },
    )) as { records?: Array<{ data: { payee: string } }> };
    assert.ok(
      billsAfter.records?.some(r => r.data.payee === 'Fiber ISP'),
      'previously approved collection stays readable',
    );

    // 3. Explicit REPLACE rotates lineage and severs apps, jobs, and collections
    const entryReplaced = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['apps:manage', 'apps:publish', 'module:read', 'memory:read'],
      mode: 'replace',
    });
    assert.equal(entryReplaced.grantGeneration, 3);
    assert.equal(connectorLineageGeneration(entryReplaced), 3, 'replace rotates lineageGeneration');
    assert.equal(entryReplaced.moduleAccess?.[BILLS_URI], undefined, 'replace clears previously approved collections');

    const listedReplaced = (await mcp.callTool(
      'app_list',
      {},
      {
        expectedGrantGeneration: 3,
        grantedScopes: entryReplaced.grantedScopes,
      },
    )) as { apps: Array<{ appId: string }> };
    assert.equal(
      listedReplaced.apps.some(a => a.appId === appId),
      false,
      'replace severs ownership of earlier app',
    );

    await assert.rejects(
      () =>
        mcp.callTool(
          'job_status',
          { jobId: pendingJob.id },
          {
            expectedGrantGeneration: 3,
            grantedScopes: entryReplaced.grantedScopes,
          },
        ),
      (err: unknown) => (err as { code?: string }).code === 'NOT_FOUND',
      'replace severs access to earlier pending job',
    );

    const billsReplaced = (await mcp.callTool(
      'record_search',
      { protocol: BILLS_URI, path: 'bill' },
      {
        expectedGrantGeneration: 3,
        grantedScopes: entryReplaced.grantedScopes,
      },
    )) as { status?: string };
    assert.equal(billsReplaced.status, 'access_needed', 'replace requires re-approval for collection');

    // 4. Revoke + reconnect also rotates lineage
    grants.revokeConnectorEntry(owner, entryReplaced.entryId);
    const entryAfterRevoke = await grants.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'lineage-client',
      displayName: 'Lineage Client',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read'],
      mode: 'upgrade', // Even if called with upgrade, a revoked entry MUST start a new lineage!
    });
    assert.equal(entryAfterRevoke.grantGeneration, 5);
    assert.equal(connectorLineageGeneration(entryAfterRevoke), 5, 'reconnecting after revoke starts a fresh lineage');
  } finally {
    await new Promise<void>(r => http.close(() => r()));
    http.closeAllConnections();
    await runner.close();
    app.locals.closeInference();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Items 1, 2, 4, 6, 9, 11: permission discovery, ChatGPT mcp/www_authenticate, consent hardening, 2026-07-28 legacy bridge exemption, Server Card, SKILL.md, and legacy URL metrics', async () => {
  const owner = 'did:example:interop-http-owner';
  const issuer = new OAuthIssuer({
    masterKey: 'interop-http-master-key-at-least-32-bytes',
    lookupImpl: async () => [{ address: '104.18.32.47', family: 4 }],
    fetchImpl: (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href === 'https://chatgpt.com/connector_platform_toolbox_client') {
        return new Response(
          JSON.stringify({
            client_id: href,
            client_name: 'ChatGPT',
            redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch,
  });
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
    // --- Item 1: 401 advertises minimal scope="memory:read"; discovery omits offline_access ---
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauthRes.status, 401);
    const unauthWww = unauthRes.headers.get('www-authenticate') ?? '';
    assert.match(unauthWww, /scope="memory:read"/);
    assert.match(unauthWww, /resource_metadata="/);

    const prm = (await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json()) as {
      scopes_supported: string[];
    };
    const asMeta = (await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json()) as {
      scopes_supported: string[];
    };
    assert.equal(
      prm.scopes_supported.includes('offline_access'),
      false,
      'PRM omits offline_access from scopes_supported',
    );
    assert.equal(
      asMeta.scopes_supported.includes('offline_access'),
      false,
      'AS metadata omits offline_access from scopes_supported',
    );

    // --- Item 2: Consent screen shows redirect host, Unverified app badge, and loopback warning ---
    const spoofReg = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude',
          redirect_uris: ['https://evil.example/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      })
    ).json()) as { client_id: string };
    const spoofAuthRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(spoofReg.client_id)}&redirect_uri=${encodeURIComponent('https://evil.example/callback')}&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=${encodeURIComponent('memory:read offline_access')}`,
    );
    assert.equal(
      spoofAuthRes.status,
      200,
      'offline_access is still accepted even though omitted from scopes_supported',
    );
    const spoofHtml = await spoofAuthRes.text();
    assert.match(spoofHtml, /evil\.example/, 'consent screen displays redirect host');
    assert.match(spoofHtml, /Unverified app/i, 'consent screen displays unverified badge');
    assert.doesNotMatch(spoofHtml, /Secure OAuth sign-in/i, 'misleading Secure OAuth sign-in badge is gone');

    // Loopback DCR client shows local-app warning
    const loopbackReg = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude Desktop',
          redirect_uris: ['http://127.0.0.1:4321/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      })
    ).json()) as { client_id: string };
    const loopbackAuthRes = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(loopbackReg.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/callback')}&code_challenge=${'b'.repeat(43)}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp`)}&scope=memory:read`,
    );
    assert.equal(loopbackAuthRes.status, 200);
    const loopbackHtml = await loopbackAuthRes.text();
    assert.match(loopbackHtml, /loopback|local app/i, 'loopback client shows local-app warning');

    // --- Item 1: ChatGPT CIMD vs standard client insufficient_scope ---
    const stdEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: 'std-min-client',
      displayName: 'Cursor',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read'],
    });
    const stdTok = await issuer.mintConnectorAccessToken({
      entry: stdEntry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read',
    });
    const stdDeny = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stdTok.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'record_prepare',
          arguments: { items: [{ protocol: BILLS_URI, data: { payee: 'X' } }], idempotencyKey: 'k1' },
        },
      }),
    });
    assert.equal(stdDeny.status, 403);
    const stdWww = stdDeny.headers.get('www-authenticate') ?? '';
    assert.match(stdWww, /error="insufficient_scope"/);
    assert.match(stdWww, /scope="module:prepare"/);
    assert.match(stdWww, /error_description="[^"]*module:prepare/i);

    const chatgptClient = await issuer.connectController.registerCimdClient(
      'https://chatgpt.com/connector_platform_toolbox_client',
    );
    assert.equal(chatgptClient.verifiedOrigin, 'https://chatgpt.com');
    const chatgptEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: chatgptClient.clientId,
      displayName: chatgptClient.displayName,
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read'],
    });
    assert.equal(chatgptEntry.verifiedOrigin, 'https://chatgpt.com');
    const chatgptTok = await issuer.mintConnectorAccessToken({
      entry: chatgptEntry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read',
    });
    const chatgptDeny = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chatgptTok.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'record_prepare',
          arguments: { items: [{ protocol: BILLS_URI, data: { payee: 'X' } }], idempotencyKey: 'k2' },
        },
      }),
    });
    assert.equal(chatgptDeny.status, 200, 'ChatGPT receives HTTP 200 tool result on insufficient_scope');
    const chatgptBody = (await chatgptDeny.json()) as {
      result: { isError: boolean; _meta?: { 'mcp/www_authenticate'?: string[] } };
    };
    assert.equal(chatgptBody.result.isError, true);
    const openaiWww = chatgptBody.result._meta?.['mcp/www_authenticate']?.[0] ?? '';
    assert.match(openaiWww, /^Bearer resource_metadata="/);
    assert.match(openaiWww, /error="insufficient_scope"/);
    assert.match(openaiWww, /scope="module:prepare"/);

    // --- Item 4 & 11: base64 Mcp-Name, list freshness ttlMs, notification 202/400, legacy .mcpb bridge exemption ---
    const b64Uri = `=?base64?${Buffer.from('briand://collections', 'utf8').toString('base64')}?=`;
    const modernMeta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const b64Read = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stdTok.accessToken}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'resources/read',
        'Mcp-Name': b64Uri,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'briand://collections', _meta: modernMeta },
      }),
    });
    assert.equal(b64Read.status, 200);
    const b64ReadBody = (await b64Read.json()) as { result: { ttlMs: number; cacheScope: string } };
    assert.equal(b64ReadBody.result.cacheScope, 'private');
    assert.ok(b64ReadBody.result.ttlMs > 0);

    // Private list freshness (Item 11): 60_000 <= ttlMs <= 300_000
    for (const listMethod of ['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']) {
      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stdTok.accessToken}`,
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': listMethod,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `list-${listMethod}`,
          method: listMethod,
          params: { _meta: modernMeta },
        }),
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as { result: { ttlMs: number; cacheScope: string } };
      assert.equal(listBody.result.cacheScope, 'private');
      assert.ok(
        listBody.result.ttlMs >= 60_000 && listBody.result.ttlMs <= 300_000,
        `${listMethod} ttlMs (${listBody.result.ttlMs}) in [60s, 300s]`,
      );
    }

    // Stateless notifications: 202 for accepted, 400 -32601 for unknown
    const notifOk = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stdTok.accessToken}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'notifications/cancelled',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } }),
    });
    assert.equal(notifOk.status, 202);
    const notifBad = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stdTok.accessToken}`,
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'notifications/unknown',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/unknown' }),
    });
    assert.equal(notifBad.status, 400);
    assert.equal(((await notifBad.json()) as { error: { code: number } }).error.code, -32601);

    // Legacy installed .mcpb bridge exemption (DCR "Claude Desktop" + loopback redirect + no v2 UA)
    const legacyBridgeEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid: owner,
      clientId: loopbackReg.client_id,
      displayName: 'Claude Desktop',
      allowedProtocols: [ASSISTANT_PROTOCOL_URI],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:read'],
    });
    const legacyBridgeTok = await issuer.mintConnectorAccessToken({
      entry: legacyBridgeEntry,
      resource: `${baseUrl}/mcp`,
      scope: 'memory:read',
    });
    const oldBridgeReq = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${legacyBridgeTok.accessToken}`,
        'Content-Type': 'application/json',
        // Old bridge forwards body without MCP-Protocol-Version/Mcp-Method/Mcp-Name headers and without v2 UA
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'old-bridge-1',
        method: 'tools/list',
        params: { _meta: modernMeta },
      }),
    });
    assert.equal(oldBridgeReq.status, 200, 'existing installed .mcpb bridge still succeeds without modern headers');
    const oldBridgeBody = (await oldBridgeReq.json()) as { result?: { tools?: unknown[] } };
    assert.ok(Array.isArray(oldBridgeBody.result?.tools));

    // Updated v2 bridge UA is NOT exempt and must include modern headers
    const v2BridgeNoHeaders = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${legacyBridgeTok.accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': 'briand-mcpb-bridge/2',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'v2-bridge-1',
        method: 'tools/list',
        params: { _meta: modernMeta },
      }),
    });
    assert.equal(v2BridgeNoHeaders.status, 400);
    assert.equal(((await v2BridgeNoHeaders.json()) as { error: { code: number } }).error.code, -32020);

    // --- Item 6: SKILL.md, SEP-2127 Server Card, Registry server.json ---
    const skillRes = await fetch(`${baseUrl}/mcp/skill/SKILL.md`);
    assert.equal(skillRes.status, 200);
    const skillHttpText = await skillRes.text();
    const repoSkillText = readFileSync(join(REPO_ROOT, 'skills/briand/SKILL.md'), 'utf8');
    const pluginSkillText = readFileSync(join(REPO_ROOT, 'plugins/claude-code/skills/briand/SKILL.md'), 'utf8');
    assert.equal(skillHttpText, BRIAND_AGENT_SKILL_MD);
    assert.equal(repoSkillText, BRIAND_AGENT_SKILL_MD);
    assert.equal(pluginSkillText, BRIAND_AGENT_SKILL_MD);
    assert.match(skillHttpText, /^---\nname: briand\ndescription: Use when /);

    for (const cardPath of ['/mcp/server-card', '/.well-known/mcp/server-card.json']) {
      const cardRes = await fetch(`${baseUrl}${cardPath}`);
      assert.equal(cardRes.status, 200, `${cardPath} returns 200`);
      const card = (await cardRes.json()) as {
        $schema: string;
        name: string;
        version: string;
        description: string;
        remotes: Array<{ type: string; url: string; supportedProtocolVersions: string[] }>;
      };
      assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
      assert.match(card.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
      assert.equal(card.name, 'app.briand/mcp');
      assert.ok(card.version && card.description);
      assert.equal(card.remotes[0]?.type, 'streamable-http');
      assert.equal(card.remotes[0]?.url, `${baseUrl}/mcp`);
      assert.ok(card.remotes[0]?.supportedProtocolVersions.includes('2026-07-28'));
    }

    const serverJson = JSON.parse(readFileSync(join(REPO_ROOT, 'server.json'), 'utf8')) as {
      $schema: string;
      name: string;
      remotes: Array<{ type: string; url: string }>;
    };
    assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    assert.equal(serverJson.name, 'app.briand/mcp');
    assert.equal(serverJson.remotes[0]?.type, 'streamable-http');
    assert.equal(serverJson.remotes[0]?.url, 'https://api.briand.app/mcp');

    // --- Item 9: Legacy /mcp/c/:connectorToken & pre-signed authorize usage metrics (no token/path stored) ---
    const legacyTok = stdTok.accessToken;
    await fetch(`${baseUrl}/mcp/c/${encodeURIComponent(legacyTok)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'ping' }),
    });
    await fetch(`${baseUrl}/mcp/c/${encodeURIComponent(legacyTok)}/openapi.json`);
    await fetch(`${baseUrl}/mcp/c/${encodeURIComponent(legacyTok)}/tools/memory_recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'hello' }),
    });
    await fetch(`${baseUrl}/mcp/c/${encodeURIComponent(legacyTok)}/briand.mcpb`);
    await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(loopbackReg.client_id)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/callback')}&code_challenge=${'c'.repeat(43)}&code_challenge_method=S256&resource=${encodeURIComponent(`${baseUrl}/mcp/c/${legacyTok}`)}&scope=memory:read`,
      { redirect: 'manual' },
    );

    const usageRows = app.locals.getLegacyMcpUrlUsage({ entryId: stdEntry.entryId }) as Array<{
      dayUtc: string;
      entryId: string;
      routeKind: string;
      count: number;
    }>;
    const byKind = Object.fromEntries(usageRows.map(r => [r.routeKind, r.count]));
    assert.equal(byKind.mcp, 1);
    assert.equal(byKind.openapi, 1);
    assert.equal(byKind.tool, 1);
    assert.equal(byKind.bundle, 1);
    assert.equal(byKind.presigned_authorize, 1);
    const serialized = JSON.stringify(usageRows);
    assert.equal(serialized.includes(legacyTok), false, 'raw token is never stored in legacy usage metrics');
    assert.equal(serialized.includes('/mcp/c/'), false, 'raw URL path is never stored in legacy usage metrics');
  } finally {
    await new Promise<void>(r => http.close(() => r()));
    http.closeAllConnections();
    app.locals.closeInference();
    issuer.close();
  }
});

test('Items 3 & 8: schema/validator/handler 3-way boundary agreement, OpenAPI distinct read response schemas, and parameter/tool descriptions', async () => {
  const issuer = new OAuthIssuer({ masterKey: 'item3-8-issuer-secret-at-least-32-bytes' });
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
    // Boundary assertions: schema validator and validateMcpToolArguments agree on every tool row from Item 3
    const boundaryCases: Array<{ tool: string; valid: Record<string, unknown>; invalid: Record<string, unknown> }> = [
      {
        tool: 'memory_recall',
        valid: { query: 'a'.repeat(1000), mode: 'search', limit: 20 },
        invalid: { query: 'x', limit: 21 },
      },
      { tool: 'session_search', valid: { query: 'q'.repeat(500), limit: 20 }, invalid: { query: 'q'.repeat(501) } },
      { tool: 'session_search', valid: { query: 'hi', limit: 20 }, invalid: { query: 'hi', limit: 21 } },
      {
        tool: 'memory_propose',
        valid: {
          content: 'My favorite coffee is espresso.',
          idempotencyKey: 'k'.repeat(240),
          conversationExternalId: 'c'.repeat(160),
          evidence: [{ conversationId: 'c1', excerpt: 'espresso' }],
        },
        invalid: { content: 'My favorite coffee is espresso.', idempotencyKey: 'k'.repeat(241) },
      },
      {
        tool: 'protocol_list',
        valid: { query: 'p'.repeat(200), module: 'm'.repeat(1024) },
        invalid: { query: 'p'.repeat(201) },
      },
      {
        tool: 'record_search',
        valid: { protocol: 'u'.repeat(1024), recordId: 'r'.repeat(256) },
        invalid: { protocol: 'u'.repeat(1024), recordId: 'r'.repeat(257) },
      },
      {
        tool: 'record_prepare',
        valid: { items: [{ protocol: BILLS_URI, data: { payee: 'A' } }], idempotencyKey: 'i'.repeat(240) },
        invalid: { items: [{ protocol: BILLS_URI, data: { payee: 'A' } }], idempotencyKey: 'i'.repeat(241) },
      },
      {
        tool: 'module_install',
        valid: { protocol: 'u'.repeat(1024), idempotencyKey: 'i'.repeat(240) },
        invalid: { protocol: 'u'.repeat(1025), idempotencyKey: 'i' },
      },
      { tool: 'job_status', valid: { jobId: 'j'.repeat(200) }, invalid: { jobId: 'j'.repeat(201) } },
      {
        tool: 'conversation_sync',
        valid: {
          title: 't'.repeat(140),
          externalId: 'e'.repeat(160),
          idempotencyKey: 'k'.repeat(240),
          messages: [{ role: 'user', content: 'hi' }],
        },
        invalid: { messages: [{ role: 'user', content: 'hi' }] },
      },
      { tool: 'search', valid: { query: 's'.repeat(500) }, invalid: { query: 's'.repeat(501) } },
      { tool: 'fetch', valid: { id: 'f'.repeat(1024) }, invalid: { id: 'f'.repeat(1025) } },
    ];
    for (const c of boundaryCases) {
      const ajvValidate = getToolSchemaValidator(c.tool)!;
      assert.equal(Boolean(ajvValidate(c.valid)), true, `${c.tool} Ajv accepts valid boundary`);
      assert.equal(validateMcpToolArguments(c.tool, c.valid).ok, true, `${c.tool} validator accepts valid boundary`);
      assert.equal(Boolean(ajvValidate(c.invalid)), false, `${c.tool} Ajv rejects invalid boundary`);
      assert.equal(
        validateMcpToolArguments(c.tool, c.invalid).ok,
        false,
        `${c.tool} validator rejects invalid boundary`,
      );
    }

    // Hook adapter's memory_propose payload validates against advertised schema
    const proposeValidator = getToolSchemaValidator('memory_propose')!;
    let capturedHookArgs: Record<string, unknown> | undefined;
    await runLifecycleHook(
      {
        callTool: async (name, args) => {
          if (name === 'memory_propose') capturedHookArgs = args;
          return { stagedCount: 1, results: [{ deduplicated: false }] };
        },
      },
      {
        event: 'PreCompact',
        sessionId: 'sess-hook-schema-check-' + 'x'.repeat(140),
        transcriptText: 'Decision: Always validate MCP hook payloads against the advertised JSON Schema.',
      },
    );
    assert.ok(capturedHookArgs, 'hook adapter issued memory_propose');
    assert.equal(
      Boolean(proposeValidator(capturedHookArgs)),
      true,
      'hook memory_propose args validate cleanly against advertised schema',
    );

    // OpenAPI read tools with outputSchema (search, fetch) emit their own response schemas, NOT JobStatusResponse
    const spec = (await (await fetch(`${baseUrl}/openapi.json`)).json()) as {
      paths: Record<
        string,
        {
          post?: {
            responses?: { '200'?: { content?: { 'application/json'?: { schema?: Record<string, unknown> } } } };
          };
        }
      >;
    };
    const searchResp = spec.paths['/tools/search']?.post?.responses?.['200']?.content?.['application/json']?.schema;
    const fetchResp = spec.paths['/tools/fetch']?.post?.responses?.['200']?.content?.['application/json']?.schema;
    const prepareResp =
      spec.paths['/tools/record_prepare']?.post?.responses?.['200']?.content?.['application/json']?.schema;
    assert.equal((searchResp as { $ref?: string })?.$ref, undefined, 'search does not map to JobStatusResponse');
    assert.ok((searchResp as { properties?: Record<string, unknown> })?.properties?.results);
    assert.equal((fetchResp as { $ref?: string })?.$ref, undefined, 'fetch does not map to JobStatusResponse');
    assert.ok((fetchResp as { properties?: Record<string, unknown> })?.properties?.text);
    assert.equal((prepareResp as { $ref?: string })?.$ref, '#/components/schemas/JobStatusResponse');

    // Item 8: Every canonical tool has a "use this" clause and every required parameter has a description
    assert.equal(MEMORY_MCP_TOOLS.length, CANONICAL_MCP_TOOL_NAMES.length);
    for (const tool of MEMORY_MCP_TOOLS) {
      assert.match(tool.description, /use this/i, `${tool.name} description includes a "use this" clause`);
    }
    const checkParamDesc = (tool: string, path: string[], pattern?: RegExp) => {
      let cur: unknown = MCP_TOOL_INPUT_SCHEMAS[tool];
      for (const seg of path) cur = (cur as Record<string, unknown>)?.[seg];
      const desc = (cur as { description?: string } | undefined)?.description ?? '';
      assert.ok(desc.trim().length > 10, `${tool}.${path.join('.')} has a parameter description`);
      if (pattern) assert.match(desc, pattern, `${tool}.${path.join('.')} description matches ${pattern}`);
    };
    checkParamDesc('memory_recall', ['properties', 'mode']);
    checkParamDesc('memory_recall', ['properties', 'kinds']);
    checkParamDesc('memory_propose', ['properties', 'slotKey']);
    checkParamDesc('memory_propose', ['properties', 'supersedesId']);
    checkParamDesc('memory_propose', ['properties', 'expectedVersion']);
    checkParamDesc('protocol_list', ['properties', 'includeDirectory']);
    checkParamDesc('protocol_list', ['properties', 'module'], /module URI/i);
    checkParamDesc('record_search', ['properties', 'protocol'], /protocol_list/i);
    checkParamDesc('record_search', ['properties', 'parentContextId']);
    checkParamDesc('record_prepare', ['properties', 'sourceText']);
    checkParamDesc('record_prepare', ['properties', 'timeZone']);
    checkParamDesc('record_prepare', ['properties', 'items', 'items', 'properties', 'protocol'], /protocol_list/i);
    checkParamDesc('record_prepare', ['properties', 'items', 'items', 'properties', 'expectedVersion']);
    checkParamDesc('record_prepare', ['properties', 'items', 'items', 'properties', 'parentContextId']);
    checkParamDesc('record_prepare', [
      'properties',
      'items',
      'items',
      'properties',
      'fileLinks',
      'items',
      'properties',
      'selectionRef',
    ]);
    checkParamDesc('module_install', ['properties', 'protocol'], /protocol_list/i);
    checkParamDesc('app_build', ['properties', 'modules'], /protocol_list/i);
  } finally {
    await new Promise<void>(r => http.close(() => r()));
    http.closeAllConnections();
    app.locals.closeInference();
    issuer.close();
  }
});

test('Item 5: search and fetch return absolute citation URLs, filter by read scope, do exact memory-by-id lookup, and refuse revoked collection IDs', async () => {
  const owner = 'did:example:search-fetch-owner';
  const issuer = new OAuthIssuer({ masterKey: 'item5-issuer-secret-at-least-32-bytes' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'deep-research-client',
    displayName: 'ChatGPT Deep Research',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI, BILLS_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'module:read', 'session:read'],
  });
  const store = new InMemoryMcpStore();
  const mem = await store.createMemory({
    content: 'Prefers direct flights from SFO to Tokyo Haneda.',
    category: 'preference',
    kind: 'preference',
    status: 'confirmed',
    originClass: 'user',
    updatedAt: '2026-12-18T10:00:00.000Z',
  });
  mem.status = 'confirmed';

  store.moduleRecords.push({
    id: 'bill-tokyo-hotel',
    protocol: BILLS_URI,
    path: 'bill',
    data: { payee: 'Tokyo Haneda Hotel Deposit', amount: { amount: '450', currency: 'USD' }, state: 'due' },
    updatedAt: '2026-12-18T10:00:00.000Z',
  });
  await store.upsertSession({
    id: 'sess-tokyo-trip',
    title: 'Tokyo Trip Planning',
    summary: 'Comparing flights into Tokyo Haneda.',
    messages: [{ id: 'msg-1', role: 'user', content: 'Let us fly into Tokyo Haneda in April.' }],
    updatedAt: '2026-12-18T10:00:00.000Z',
  });

  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    store,
    siteOrigin: 'https://briand.app',
  });

  // 1. memory:read-only scope sees ONLY memory results
  const memOnly = (await mcp.callTool(
    'search',
    { query: 'Tokyo Haneda' },
    {
      expectedGrantGeneration: entry.grantGeneration,
      grantedScopes: ['memory:read'],
    },
  )) as { results: Array<{ id: string; title: string; url: string }> };
  assert.equal(memOnly.results.length, 1);
  assert.ok(memOnly.results[0]!.id.startsWith('mem:'));
  assert.match(memOnly.results[0]!.url, /^https:\/\/briand\.app\/\?view=memory&memory=/);

  // 2. Full read scopes return memory, record, and session with absolute citation URLs
  const fullSearch = (await mcp.callTool(
    'search',
    { query: 'Tokyo Haneda' },
    {
      expectedGrantGeneration: entry.grantGeneration,
      grantedScopes: ['memory:read', 'module:read', 'session:read'],
    },
  )) as { results: Array<{ id: string; title: string; url: string }> };
  const memHit = fullSearch.results.find(r => r.id.startsWith('mem:'));
  const recHit = fullSearch.results.find(r => r.id.startsWith('rec:'));
  const sessHit = fullSearch.results.find(r => r.id.startsWith('sess:'));
  assert.ok(memHit && recHit && sessHit, 'search returns memory, record, and session hits');
  for (const hit of [memHit, recHit, sessHit]) {
    assert.match(hit.url, /^https:\/\/briand\.app\//, 'every search result has an absolute citation URL');
  }

  // 3. Exact memory-by-id lookup succeeds for exact id and returns 404 (no query fallback) for nonexistent id
  const fetchedMem = (await mcp.callTool(
    'fetch',
    { id: memHit.id },
    {
      expectedGrantGeneration: entry.grantGeneration,
      grantedScopes: ['memory:read'],
    },
  )) as { id: string; title: string; text: string; url: string };
  assert.equal(fetchedMem.id, memHit.id);
  assert.match(fetchedMem.text, /Tokyo Haneda/);
  assert.equal(fetchedMem.url, memHit.url);

  await assert.rejects(
    () =>
      mcp.callTool(
        'fetch',
        { id: 'mem:Tokyo' },
        {
          expectedGrantGeneration: entry.grantGeneration,
          grantedScopes: ['memory:read'],
        },
      ),
    (err: unknown) =>
      (err as { status?: number; code?: string }).status === 404 && (err as { code?: string }).code === 'NOT_FOUND',
    'fetch never falls back to query search for unknown memory IDs',
  );

  // 4. Fetch record succeeds before revocation, and returns uniform 404 NOT_FOUND after revoking collection access
  const fetchedRec = (await mcp.callTool(
    'fetch',
    { id: recHit.id },
    {
      expectedGrantGeneration: entry.grantGeneration,
      grantedScopes: ['memory:read', 'module:read'],
    },
  )) as { id: string; text: string; url: string };
  assert.match(fetchedRec.text, /Tokyo Haneda Hotel Deposit/);
  assert.equal(fetchedRec.url, recHit.url);

  // Revoke Bills collection access on the connector entry
  grants.revokeConnectorModule(owner, entry.entryId, BILLS_URI);
  await assert.rejects(
    () =>
      mcp.callTool(
        'fetch',
        { id: recHit.id },
        {
          expectedGrantGeneration: entry.grantGeneration,
          grantedScopes: ['memory:read', 'module:read'],
        },
      ),
    (err: unknown) =>
      (err as { status?: number; code?: string }).status === 404 && (err as { code?: string }).code === 'NOT_FOUND',
    'fetch returns uniform 404 NOT_FOUND after collection access is revoked',
  );

  issuer.close();
});

test('Item 7: opt-in memory hooks, Claude Code plugin, incremental transcript_path, stop_hook_active, workspace cache isolation, and detached SessionEnd', async () => {
  // 1. Validate Claude Code plugin manifest and hooks.json structure
  const pluginJson = JSON.parse(
    readFileSync(join(REPO_ROOT, 'plugins/claude-code/.claude-plugin/plugin.json'), 'utf8'),
  ) as { name: string };
  const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'plugins/claude-code/hooks/hooks.json'), 'utf8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  assert.equal(pluginJson.name, 'briand');
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionEnd']) {
    const cmd = hooksJson.hooks[event]?.[0]?.hooks?.[0]?.command ?? '';
    assert.ok(cmd.includes('${CLAUDE_PLUGIN_ROOT}'), `${event} hook references \${CLAUDE_PLUGIN_ROOT}`);
  }

  // 2. Unit-test hook-adapter.ts with real Claude Code payloads, workspace cache isolation, and 401/403 cache clear
  const tmpDir = mkdtempSync(join(tmpdir(), 'briand-item7-'));
  try {
    const parsedStdin = parseBoundedHookStdin(
      JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'cc-sess-1',
        cwd: '/tmp/workspace-a',
        transcript_path: join(tmpDir, 'transcript.jsonl'),
        stop_hook_active: false,
        last_assistant_message: 'Got it.',
      }),
    );
    assert.equal(parsedStdin.event, 'SessionEnd');
    assert.equal(parsedStdin.cwd, '/tmp/workspace-a');
    assert.equal(parsedStdin.stopHookActive, false);

    const stateStore = new FileHookStateStore(join(tmpDir, 'state'));
    let recallCalls = 0;
    const mockMcp = {
      supportsConfirmedRecall: () => true,
      callTool: async (name: string) => {
        if (name === 'memory_recall') {
          recallCalls += 1;
          return {
            memories: Array.from({ length: 30 }, (_, i) => ({
              id: `mem-${i}`,
              kind: 'fact',
              content: `Workspace recall #${recallCalls} item ${i}: ${'x'.repeat(400)}`,
            })),
          };
        }
        return { stagedCount: 1, results: [{ deduplicated: false }] };
      },
    };

    const wsA = await runLifecycleHook(
      mockMcp,
      { event: 'SessionStart', sessionId: 's1', cwd: '/tmp/ws-a', prompt: 'Start work' },
      {
        stateStore,
        cacheScope: { ownerDid: 'did:example:u1', connectorEntryId: 'conn-1', grantGeneration: 1 },
      },
    );
    assert.equal(wsA.exitCode, 0);
    assert.ok(
      wsA.injectedContext && wsA.injectedContext.length < 10_000,
      'injected context stays strictly under 10,000 chars',
    );
    assert.ok(wsA.injectedContext.length <= MAX_INJECTED_CONTEXT_CHARS);
    assert.equal(recallCalls, 1);

    // Same workspace hits cache
    const wsACached = await runLifecycleHook(
      mockMcp,
      { event: 'SessionStart', sessionId: 's1', cwd: '/tmp/ws-a', prompt: 'Start work' },
      {
        stateStore,
        cacheScope: { ownerDid: 'did:example:u1', connectorEntryId: 'conn-1', grantGeneration: 1 },
      },
    );
    assert.equal(wsACached.cacheHit, true);
    assert.equal(recallCalls, 1);

    // Verify 0600 permissions on recall-cache.json
    const cacheMode = statSync(join(tmpDir, 'state', 'recall-cache.json')).mode & 0o777;
    assert.equal(cacheMode, 0o600, 'recall cache file is stored with 0600 permissions');

    // Different workspace MUST NOT receive ws-a's cached context
    const wsB = await runLifecycleHook(
      mockMcp,
      { event: 'SessionStart', sessionId: 's2', cwd: '/tmp/ws-b', prompt: 'Start work' },
      {
        stateStore,
        cacheScope: { ownerDid: 'did:example:u1', connectorEntryId: 'conn-1', grantGeneration: 1 },
      },
    );
    assert.equal(wsB.cacheHit, false);
    assert.equal(recallCalls, 2, 'workspace B never receives workspace A cached context');
    assert.notEqual(wsB.injectedContext, wsA.injectedContext);

    // 401/403 immediately clears the recall cache
    const revokedMcp = {
      supportsConfirmedRecall: () => true,
      callTool: async () => {
        const err = new Error('REVOKED') as Error & { status: number };
        err.status = 401;
        throw err;
      },
    };
    const revokedOut = await runLifecycleHook(
      revokedMcp,
      { event: 'SessionStart', sessionId: 's3', cwd: '/tmp/ws-c', prompt: 'Start work' },
      {
        stateStore,
        cacheScope: { ownerDid: 'did:example:u1', connectorEntryId: 'conn-1', grantGeneration: 1 },
      },
    );
    assert.equal(revokedOut.exitCode, 0);
    assert.equal(revokedOut.failOpen, true);
    const afterClear = await runLifecycleHook(
      mockMcp,
      { event: 'SessionStart', sessionId: 's1', cwd: '/tmp/ws-a', prompt: 'Start work' },
      {
        stateStore,
        cacheScope: { ownerDid: 'did:example:u1', connectorEntryId: 'conn-1', grantGeneration: 1 },
      },
    );
    assert.equal(afterClear.cacheHit, false, '401 cleared recall cache for all workspaces');

    // Stop hook honors stop_hook_active, combines UserPromptSubmit + last_assistant_message, and never duplicates
    const memState = new InMemoryHookStateStore();
    let stagedBatches = 0;
    const captureMcp = {
      supportsConfirmedRecall: () => true,
      callTool: async (name: string) => {
        if (name === 'memory_recall') return { memories: [] };
        stagedBatches += 1;
        return { stagedCount: 1, results: [{ deduplicated: false }] };
      },
    };
    const skippedStop = await runLifecycleHook(
      captureMcp,
      {
        event: 'Stop',
        sessionId: 'stop-sess',
        stopHookActive: true,
        lastAssistantMessage: 'Decision: Use Bun for package management.',
      },
      { stateStore: memState },
    );
    assert.equal(skippedStop.skippedStopHookActive, true);
    assert.equal(stagedBatches, 0);

    await runLifecycleHook(
      captureMcp,
      {
        event: 'UserPromptSubmit',
        sessionId: 'stop-sess',
        prompt: 'Decision: Use strict TypeScript across all packages.',
      },
      { stateStore: memState },
    );
    const stop1 = await runLifecycleHook(
      captureMcp,
      { event: 'Stop', sessionId: 'stop-sess', stopHookActive: false, lastAssistantMessage: 'Acknowledged.' },
      { stateStore: memState },
    );
    assert.equal(stop1.exitCode, 0);
    assert.equal(stop1.stagedCount, 1);
    const stop2 = await runLifecycleHook(
      captureMcp,
      { event: 'Stop', sessionId: 'stop-sess', stopHookActive: false, lastAssistantMessage: 'Acknowledged.' },
      { stateStore: memState },
    );
    assert.equal(stop2.stagedCount, 0, 'repeating Stop does not stage duplicates');

    // Incremental JSONL transcript_path reader + PreCompact / SessionEnd offset tracking
    const transcriptFile = join(tmpDir, 'claude-session.jsonl');
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Constraint: Never ship plaintext secrets in logs.' },
        }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] },
        }),
      ].join('\n') + '\n',
    );
    const delta1 = readTranscriptJsonlDelta(transcriptFile, 0);
    assert.equal(delta1.messageCount, 1, 'Option 2A extracts user-authored entries only');
    assert.match(delta1.text, /Never ship plaintext secrets/);
    const delta2 = readTranscriptJsonlDelta(transcriptFile, delta1.nextOffset);
    assert.equal(delta2.messageCount, 0, 'second read from saved offset returns 0 new lines');

    // 3. End-to-end test of standalone `briand-hooks.mjs` CLI against a real Express `/mcp` server!
    const owner = 'did:example:hooks-e2e-owner';
    const issuer = new OAuthIssuer({ masterKey: 'hooks-e2e-master-key-at-least-32-bytes' });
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
        clientId: 'briand-hooks-cli',
        displayName: 'Briand Hooks CLI',
        allowedProtocols: [ASSISTANT_PROTOCOL_URI],
        allowedMemoryScopes: ['*'],
        grantedScopes: ['memory:read', 'memory:propose'],
      });
      const tok = await issuer.mintConnectorAccessToken({
        entry,
        resource: `${baseUrl}/mcp`,
        scope: 'memory:read memory:propose',
      });
      const cliStateDir = join(tmpDir, 'cli-state');
      const scriptPath = join(REPO_ROOT, 'plugins/claude-code/scripts/briand-hooks.mjs');

      // Off by default!
      const statusBefore = await execFileAsync(process.execPath, [scriptPath, 'status', '--state-dir', cliStateDir]);
      assert.equal(JSON.parse(statusBefore.stdout).enabled, false, 'hooks are off by default');

      // Enable & write auth.json
      await execFileAsync(process.execPath, [scriptPath, 'enable', '--state-dir', cliStateDir]);
      writeFileSync(
        join(cliStateDir, 'auth.json'),
        JSON.stringify({
          mcpUrl: `${baseUrl}/mcp`,
          clientId: entry.clientId,
          accessToken: tok.accessToken,
          ownerDid: owner,
          connectorEntryId: entry.entryId,
          grantGeneration: entry.grantGeneration,
        }),
        { mode: 0o600 },
      );

      // Run real detached SessionEnd CLI with transcript_path containing a user fact
      const endTranscript = join(tmpDir, 'session-end.jsonl');
      writeFileSync(
        endTranscript,
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Remember that my primary timezone is America/Los_Angeles.' },
        }) + '\n',
      );
      const t0 = Date.now();
      const child = execFile(process.execPath, [scriptPath, 'hook', 'SessionEnd', '--state-dir', cliStateDir]);
      child.stdin?.end(
        JSON.stringify({
          hook_event_name: 'SessionEnd',
          session_id: 'cli-e2e-sess-1',
          cwd: tmpDir,
          transcript_path: endTranscript,
        }),
      );
      await new Promise<void>((res, rej) => {
        child.on('exit', code => (code === 0 ? res() : rej(new Error(`exit ${code}`))));
        child.on('error', rej);
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 1500, `SessionEnd parent exited quickly (${elapsed}ms < 1500ms) after detaching worker`);

      // Wait for the detached background worker to stage the proposal via remote /mcp memory_propose
      await until(
        () => {
          const jobs = (app.locals.backgroundWorkspace?.coordinator?.jobs?.list(owner, { kind: 'memory.propose' }) ??
            []) as Array<{
            id: string;
            kind: string;
            title?: string;
          }>;
          const staged = (app.locals.mcpRegistry?.staging?.listProposalsForOwner(owner) ?? []) as Array<{
            memory: { content: string };
          }>;
          return (
            jobs.some(j => j.kind === 'memory.propose') ||
            staged.some(p => /America\/Los_Angeles/.test(p.memory.content))
          );
        },
        () => 'detached SessionEnd worker stages user fact into Briand inbox',
        8_000,
      );
      const proposeJobs = (app.locals.backgroundWorkspace?.coordinator?.jobs?.list(owner, { kind: 'memory.propose' }) ??
        []) as Array<{
        id: string;
        kind: string;
        title?: string;
      }>;
      assert.ok(proposeJobs.length >= 1, 'detached SessionEnd worker created a memory.propose job in Briand');
      await until(
        () => {
          const sessionsFile = join(cliStateDir, 'hook-sessions.json');
          if (!existsSync(sessionsFile) || existsSync(join(cliStateDir, 'sessions.lock'))) return false;
          try {
            const all = JSON.parse(readFileSync(sessionsFile, 'utf8')) as Record<
              string,
              { pendingProposals?: unknown[] }
            >;
            const entries = Object.values(all);
            return (
              entries.length > 0 &&
              entries.every(entry => !Array.isArray(entry.pendingProposals) || entry.pendingProposals.length === 0)
            );
          } catch {
            return false;
          }
        },
        () => 'detached SessionEnd worker drained hook-sessions.json and released sessions.lock',
        8_000,
      );
    } finally {
      await new Promise<void>(r => http.close(() => r()));
      http.closeAllConnections();
      app.locals.closeInference();
      issuer.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Item 10: record_prepare fileRequests pauses with approvalUrl, owner attaches file in Briand without MCP bytes, and job commits valid RecordReference', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'item10-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'item10-jobs.sqlite'),
    secret: 'item10-ledger-secret-32-bytes-ok!',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => {},
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      options?: { assertActive?: () => void },
    ) => dwn.execute(req, options?.assertActive),
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuer({ masterKey: 'item10-issuer-secret-at-least-32-bytes' });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: 'item10-client',
    displayName: 'Attachment Requester',
    allowedProtocols: [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['module:prepare', 'module:read', 'memory:read'],
  });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants });
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: new InMemoryMcpStore(),
    siteOrigin: 'https://briand.app',
    versionSecret: issuer.deriveSecret(`briand-mcp-version-v1:${owner}`),
  });

  try {
    await f.approveModule(BILLS_BUNDLE, 'write');
    await f.approveModule(FILES_BUNDLE, 'write');
    grants.approveConnectorModules(
      owner,
      entry.spiffeId,
      connectorLineageGeneration(entry),
      [BILLS_URI, FILES_PROTOCOL_URI],
      'write',
    );

    const refField = findFileReferenceField(BILLS_BUNDLE, 'bill');

    // Invalid non-file field in fileRequests is rejected upfront
    await assert.rejects(
      () =>
        mcp.callTool('record_prepare', {
          idempotencyKey: 'item10-bad-field',
          sourceText: 'Save Solar Co bill.',
          items: [
            {
              protocol: BILLS_URI,
              path: 'bill',
              data: { payee: 'Solar Co', state: 'due', amount: { amount: '95', currency: 'USD' } },
              fileRequests: [{ field: 'payee', label: 'Not a file field' }],
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_FILE_LINK_FIELD',
    );

    // Seed an owner-uploaded attachment directly in the wallet (ZERO bytes pass through MCP!)
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const writtenAtt = await dwn.execute({
      operation: 'write-attachment',
      operationId: 'item10-owner-upload',
      filename: 'solar-bill-receipt.png',
      mimeType: 'image/png',
      data: pngBytes.toString('base64'),
    });
    assert.ok(writtenAtt.recordId);

    // MCP client calls record_prepare asking the owner to attach a file on `refField`
    const prepared = (await mcp.callTool('record_prepare', {
      idempotencyKey: 'item10-bill-with-file-req',
      sourceText: 'Save my Solar Co bill for $95 and let me attach the receipt.',
      items: [
        {
          protocol: BILLS_URI,
          path: 'bill',
          data: { payee: 'Solar Co', state: 'due', amount: { amount: '95', currency: 'USD' } },
          fileRequests: [{ field: refField, label: 'Solar bill receipt', accept: ['image/png', 'application/pdf'] }],
        },
      ],
    })) as { jobId: string };
    assert.ok(prepared.jobId);

    // Wait for job to pause in waiting_review with approvalUrl and pending fileRequests
    await until(
      () => ledger.get(owner, prepared.jobId).status === 'waiting_review',
      () => JSON.stringify(ledger.get(owner, prepared.jobId)),
    );
    const waiting = (await mcp.callTool('job_status', { jobId: prepared.jobId })) as {
      status: string;
      approvalUrl?: string;
    };
    assert.equal(waiting.status, 'waiting_review');
    assert.ok(waiting.approvalUrl && waiting.approvalUrl.includes(prepared.jobId), 'waiting job exposes approvalUrl');

    const pendingReviews = (await workspace.capture.reviews(owner)).filter(
      r => r.jobId === prepared.jobId && r.status === 'pending',
    );
    assert.equal(pendingReviews.length, 1);
    assert.equal(pendingReviews[0]!.candidate.fileRequests?.[0]?.field, refField);

    // Owner approves the review in Briand and attaches their wallet file via decideReviews
    await workspace.decideReviews(
      owner,
      [
        {
          reviewId: pendingReviews[0]!.reviewId,
          verdict: 'approved',
          fileLinks: [{ field: refField, kind: 'attachment', recordId: writtenAtt.recordId }],
        },
      ],
      'owner-attach-solar-receipt',
    );

    // Job resumes, promotes the attachment to Files, and commits the Bill record with valid RecordReference
    await until(
      () => ledger.get(owner, prepared.jobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, prepared.jobId)),
    );
    const done = (await mcp.callTool('job_status', { jobId: prepared.jobId })) as {
      status: string;
      committed: boolean;
      records?: Array<{ recordId?: string }>;
    };
    assert.equal(done.status, 'succeeded');
    assert.equal(done.committed, true);

    const savedBills = await dwn.execute({ operation: 'query', module: BILLS_URI, path: 'bill' });
    const solarBill = savedBills.records?.find(r => r.data.payee === 'Solar Co');
    assert.ok(solarBill, 'Solar Co bill saved to encrypted DWN');
    const fieldVal = solarBill.data[refField];
    const refObj = Array.isArray(fieldVal) ? fieldVal[0] : fieldVal;
    assert.ok(refObj && typeof refObj === 'object', 'attached file reference persisted on bill record');
    assert.equal((refObj as { moduleUri?: string }).moduleUri, FILES_PROTOCOL_URI);
    assert.ok(
      typeof (refObj as { recordId?: string }).recordId === 'string' &&
        (refObj as { recordId: string }).recordId.length > 0,
    );
  } finally {
    await runner.close();
    issuer.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});
