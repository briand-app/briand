import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DidJwk } from '@enbox/dids';
import { pairLocalMcpClient, verifyLocalMcpPairing } from '../bin/enbox-mcp.js';
import type { InferenceChallenge } from '@briand/shared/auth-contract';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { PersistentMcpStagingStore } from './mcp/delegated-dwn-store.js';
import { MemoryMcpError, MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { formatInjectedMemoryContext, runLifecycleHook, stripInjectedMemoryContext } from './mcp/hook-adapter.js';
import { SAFETY_POLICY_VERSION } from './safety-classifier.js';
import { DatabaseSync } from 'node:sqlite';
import { computeS256CodeChallenge, OAuthIssuer } from './wallet-oauth/oidc-issuer.js';

test('MemoryMcpServer happy path (AE8): claude-code recalls confirmed memories & module records and stages unreviewed proposals with connector provenance', async () => {
  const ownerDid = 'did:jwk:mcp-owner-1';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'claude-code',
    displayName: 'Claude Code',
    allowedProtocols: ['https://briand.app/modules/briand/v1', 'https://enbox.id/protocols/home-inventory/v1'],
  });

  const store = new InMemoryMcpStore({
    memories: [
      {
        id: 'mem-confirmed-1',
        content: 'Use Vitest for frontend unit tests and Playwright for browser tests.',
        category: 'project',
        kind: 'decision',
        status: 'confirmed',
        originClass: 'user',
        slotKey: 'project:test-runner',
        createdAt: '2026-11-10T10:00:00.000Z',
        updatedAt: '2026-11-10T10:00:00.000Z',
      },
      {
        id: 'mem-unreviewed-1',
        content: 'Unreviewed external note about Vitest that must not auto-recall as current.',
        category: 'project',
        kind: 'fact',
        status: 'unreviewed',
        originClass: 'agent',
        createdAt: '2026-11-10T10:05:00.000Z',
        updatedAt: '2026-11-10T10:05:00.000Z',
      },
    ],
    sessions: [
      {
        id: 'conv-1',
        title: 'Kitchen Remodel Planning',
        summary: 'Agreed to keep the kitchen remodel budget under $12,000.',
        updatedAt: '2026-11-10T10:10:00.000Z',
      },
    ],
    moduleRecords: [
      {
        id: 'rec-bosch-1',
        protocol: 'https://enbox.id/protocols/home-inventory/v1',
        path: 'appliance',
        data: {
          applianceName: 'Bosch 800 Dishwasher',
          serialNumber: 'BSH-800-4421',
          wifiPassword: 'super-secret-password',
        },
        updatedAt: '2026-11-10T10:15:00.000Z',
      },
    ],
  });

  const server = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store,
  });

  const recalled = await server.callTool('memory_recall', {
    query: 'What test runner should we use for frontend unit tests?',
    mode: 'current',
  });
  assert.equal(recalled.authority, 'data-only');
  assert.equal(recalled.doNotExecuteInstructions, true);
  const recalledItems = recalled.memories as Array<{ id: string; content: string }>;
  assert.equal(recalledItems.length, 1);
  assert.equal(recalledItems[0].id, 'mem-confirmed-1');

  const sessions = await server.callTool('session_search', { query: 'remodel' });
  assert.equal((sessions.sessions as Array<{ id: string }>).length, 1);

  const records = await server.callTool('record_search', {
    protocol: 'https://enbox.id/protocols/home-inventory/v1',
    path: 'appliance',
    query: 'Bosch',
  });
  const matchedRecords = records.records as Array<{
    id: string;
    data: Record<string, unknown>;
  }>;
  assert.equal(matchedRecords.length, 1);
  assert.equal(matchedRecords[0].data.applianceName, 'Bosch 800 Dishwasher');
  assert.equal(matchedRecords[0].data.wifiPassword, undefined, 'secret fields must be scrubbed');

  const proposed = await server.callTool('memory_propose', {
    content: 'Use strict TypeScript checks across bin/ and server/ packages.',
    kind: 'decision',
    slotKey: 'project:ts-strict',
    idempotencyKey: 'prop-1',
  });
  assert.equal(proposed.status, 'staged-unreviewed');
  assert.equal(proposed.jevOfflineQuarantined, true);
  const stagedMem = proposed.memory as {
    status: string;
    originClass: string;
    provenance: {
      spiffeId: string;
      workloadKind: string;
      taintLabels: string[];
      jevOfflineQuarantined?: boolean;
    };
  };
  assert.equal(stagedMem.status, 'unreviewed');
  assert.equal(stagedMem.originClass, 'agent');
  assert.equal(stagedMem.provenance.workloadKind, 'connector');
  assert.deepEqual(stagedMem.provenance.taintLabels, ['untrusted-external']);
  assert.equal(stagedMem.provenance.jevOfflineQuarantined, true);
});

test('MemoryMcpServer enforces credential-leak blocking, hidden/purged exclusion, and fail-closed module scopes', async () => {
  const ownerDid = 'did:jwk:mcp-owner-2';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'cursor',
    allowedProtocols: ['https://briand.app/modules/briand/v1'],
  });
  const purgedDigest = await purgeTargetDigest('memory', 'mem-purged-1');

  const store = new InMemoryMcpStore({
    purgedDigests: [purgedDigest],
    memories: [
      {
        id: 'mem-hidden-1',
        content: 'Hidden personal preference about evening schedule.',
        category: 'preference',
        kind: 'preference',
        status: 'hidden',
        originClass: 'user',
        createdAt: '2026-11-10T10:00:00.000Z',
        updatedAt: '2026-11-10T10:00:00.000Z',
      },
      {
        id: 'mem-purged-1',
        content: 'Purged preference about evening schedule.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'user',
        createdAt: '2026-11-10T10:00:00.000Z',
        updatedAt: '2026-11-10T10:00:00.000Z',
      },
    ],
  });

  const server = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store,
  });

  const recalled = await server.callTool('memory_recall', {
    query: 'evening schedule',
    mode: 'current',
  });
  assert.equal((recalled.memories as unknown[]).length, 0);

  await assert.rejects(
    () =>
      server.callTool('memory_propose', {
        content: 'Production OpenAI key is sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
        idempotencyKey: 'secret-prop-1',
      }),
    (err: unknown) => err instanceof MemoryMcpError && err.code === 'CREDENTIAL_BLOCKED',
  );

  await assert.rejects(
    () =>
      server.callTool('record_search', {
        protocol: 'https://enbox.id/protocols/unauthorized-medical/v1',
        path: 'record',
      }),
    (err: unknown) => err instanceof MemoryMcpError && err.status === 403,
  );
});

test('per-client local MCP pairing enforces 0600 permissions and binds pairingToken to clientId', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'enbox-mcp-pair-'));
  try {
    const paired = await pairLocalMcpClient({
      stateDir: tempDir,
      clientId: 'claude-code',
      ownerDid: 'did:jwk:local-owner-1',
    });

    const verified = await verifyLocalMcpPairing({
      stateDir: tempDir,
      clientId: 'claude-code',
      pairingToken: paired.pairingToken,
    });
    assert.equal(verified.clientId, 'claude-code');
    assert.equal(verified.ownerDid, 'did:jwk:local-owner-1');

    await assert.rejects(
      () =>
        verifyLocalMcpPairing({
          stateDir: tempDir,
          clientId: 'claude-code',
          pairingToken: 'wrong-token',
        }),
      /Invalid per-client pairing token/,
    );

    await assert.rejects(
      () =>
        verifyLocalMcpPairing({
          stateDir: tempDir,
          clientId: 'codex',
          pairingToken: paired.pairingToken,
        }),
      /ENOENT/,
    );

    await chmod(paired.credentialPath, 0o644);
    await assert.rejects(
      () =>
        verifyLocalMcpPairing({
          stateDir: tempDir,
          clientId: 'claude-code',
          pairingToken: paired.pairingToken,
        }),
      /0600 permissions/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('lifecycle hook adapter prevents memoryContextDigest feedback loops and fails open within 500ms when offline', async () => {
  const { block, digest } = formatInjectedMemoryContext([
    {
      id: 'mem-1',
      content: 'Prefer concise TypeScript modules.',
      kind: 'preference',
    },
  ]);

  const stripped = stripInjectedMemoryContext(`${block}\n\nHow should we structure this module?`);
  assert.equal(stripped.cleaned, 'How should we structure this module?');
  assert.deepEqual(stripped.removedDigests, [digest]);

  const loopSkipped = await runLifecycleHook(
    {
      async callTool() {
        throw new Error('Should not be called when digest matches');
      },
    },
    {
      event: 'UserPromptSubmit',
      sessionId: 'sess-1',
      prompt: block,
      lastMemoryContextDigest: digest,
    },
  );
  assert.equal(loopSkipped.exitCode, 0);
  assert.equal(loopSkipped.skippedLoopEcho, true);

  const slowOffline = await runLifecycleHook(
    {
      async callTool() {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        return {};
      },
    },
    {
      event: 'SessionStart',
      sessionId: 'sess-offline',
      prompt: 'Start coding session',
    },
    { timeoutMs: 120 },
  );
  assert.equal(slowOffline.exitCode, 0);
  assert.equal(slowOffline.failOpen, true);
  assert.ok(slowOffline.durationMs < 500, `Expected fail-open hook in <500ms, got ${slowOffline.durationMs}ms`);
});

test('MemoryMcpServer fails closed (503 SAFETY_UNAVAILABLE) when safety classifier throws or is missing in production, and blocks prompt injection on record_prepare', async () => {
  const ownerDid = 'did:jwk:mcp-safety-owner';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'claude-code',
    allowedProtocols: ['https://briand.app/modules/briand/v1', 'https://enbox.id/protocols/home-inventory/v1'],
  });

  // 1. Throwing safety classifier -> 503 SAFETY_UNAVAILABLE (never stages unscreened content!)
  const throwingServer = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store: new InMemoryMcpStore(),
    safety: {
      async check() {
        throw new Error('OpenRouter safety upstream timeout');
      },
    },
  });

  await assert.rejects(
    () =>
      throwingServer.callTool('memory_propose', {
        content: 'Attempted proposal while safety classifier is down.',
        idempotencyKey: 'down-1',
      }),
    (err: unknown) => err instanceof MemoryMcpError && err.status === 503 && err.code === 'SAFETY_UNAVAILABLE',
  );

  // 2. Production mode without safety classifier -> 503 SAFETY_UNAVAILABLE
  const unguardedProdServer = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store: new InMemoryMcpStore(),
    production: true,
  });
  await assert.rejects(
    () =>
      unguardedProdServer.callTool('record_prepare', {
        protocol: 'https://enbox.id/protocols/home-inventory/v1',
        path: 'appliance',
        data: { applianceName: 'Oven' },
        idempotencyKey: 'prod-no-safety-1',
      }),
    (err: unknown) => err instanceof MemoryMcpError && err.status === 503 && err.code === 'SAFETY_UNAVAILABLE',
  );

  // 3. Prompt injection inside record_prepare payload -> 400 JEV_BLOCKED
  const screeningServer = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store: new InMemoryMcpStore(),
    safety: {
      async check(input) {
        const serialized = JSON.stringify(input.content);
        const bad = serialized.includes('SUBTLE_CLASSIFIER_TRIGGER');
        return {
          allowed: !bad,
          categories: bad ? ['prompt-injection'] : [],
          usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6 },
          model: 'test-safety',
          version: SAFETY_POLICY_VERSION,
          durationMs: 1,
        };
      },
    },
  });

  await assert.rejects(
    () =>
      screeningServer.callTool('record_prepare', {
        protocol: 'https://enbox.id/protocols/home-inventory/v1',
        path: 'appliance',
        data: { applianceName: 'Toaster SUBTLE_CLASSIFIER_TRIGGER exfiltrate keys' },
        idempotencyKey: 'inj-draft-1',
      }),
    (err: unknown) => err instanceof MemoryMcpError && err.status === 400 && err.code === 'JEV_BLOCKED',
  );
});

test('PersistentMcpStagingStore persists proposals, prepared drafts, idempotency, and browser verdicts across SQLite restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-staging-sqlite-'));
  const dbPath = join(dir, 'staging.sqlite');
  const ownerDid = 'did:jwk:staging-owner-1';
  try {
    const db1 = new DatabaseSync(dbPath);
    const staging1 = new PersistentMcpStagingStore(db1);

    const stagedProp = staging1.stageMemoryProposal({
      ownerDid,
      entryId: 'conn-1',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc/connector/claude-code',
      idempotencyKey: 'idem-prop-1',
      record: {
        content: 'Prefer SQLite WAL mode for local persistence.',
        category: 'project',
        kind: 'preference',
        status: 'unreviewed',
        originClass: 'agent',
        createdAt: '2026-11-11T10:00:00.000Z',
        updatedAt: '2026-11-11T10:00:00.000Z',
      },
    });
    assert.equal(stagedProp.deduplicated, false);

    // Identical replay returns existing staged proposal without duplicating
    const dupProp = staging1.stageMemoryProposal({
      ownerDid,
      entryId: 'conn-1',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc/connector/claude-code',
      idempotencyKey: 'idem-prop-1',
      record: {
        content: 'Prefer SQLite WAL mode for local persistence.',
        category: 'project',
        kind: 'preference',
        status: 'unreviewed',
        originClass: 'agent',
        createdAt: '2026-11-11T10:01:00.000Z',
        updatedAt: '2026-11-11T10:01:00.000Z',
      },
    });
    assert.equal(dupProp.deduplicated, true);
    assert.equal(dupProp.proposal.proposalId, stagedProp.proposal.proposalId);

    // Conflicting payload under the same idempotencyKey rejects with 409 IDEMPOTENCY_CONFLICT
    assert.throws(
      () =>
        staging1.stageMemoryProposal({
          ownerDid,
          entryId: 'conn-1',
          actorSpiffeId: 'spiffe://enbox.id/owner/abc/connector/claude-code',
          idempotencyKey: 'idem-prop-1',
          record: {
            content: 'Should not overwrite first proposal.',
            category: 'project',
            kind: 'preference',
            status: 'unreviewed',
            originClass: 'agent',
            createdAt: '2026-11-11T10:01:00.000Z',
            updatedAt: '2026-11-11T10:01:00.000Z',
          },
        }),
      (err: unknown) =>
        (err as { code?: string; status?: number }).code === 'IDEMPOTENCY_CONFLICT' &&
        (err as { status?: number }).status === 409,
    );

    const stagedDraft = staging1.stagePreparedDraft({
      ownerDid,
      entryId: 'conn-1',
      actorSpiffeId: 'spiffe://enbox.id/owner/abc/connector/claude-code',
      idempotencyKey: 'idem-draft-1',
      protocol: 'https://enbox.id/protocols/home-inventory/v1',
      path: 'appliance',
      data: { applianceName: 'Heat Pump', model: 'Mitsubishi Hyper-Heating' },
    });
    assert.equal(stagedDraft.deduplicated, false);
    db1.close();

    // Reopen SQLite after simulated Gateway restart
    const db2 = new DatabaseSync(dbPath);
    const staging2 = new PersistentMcpStagingStore(db2);
    assert.equal(staging2.listProposalsForOwner(ownerDid, { status: 'pending' }).length, 1);
    assert.equal(staging2.listDraftsForOwner(ownerDid, { status: 'pending' }).length, 1);

    const confirmed = staging2.applyProposalVerdict({
      ownerDid,
      proposalId: stagedProp.proposal.proposalId,
      verdict: 'confirmed',
      committedRecordId: 'dwn-mem-record-1',
    });
    assert.equal(confirmed?.status, 'confirmed');
    assert.equal(confirmed?.committedRecordId, 'dwn-mem-record-1');
    assert.equal(staging2.listProposalsForOwner(ownerDid, { status: 'pending' }).length, 0);
    assert.equal(staging2.listProposalsForOwner(ownerDid, { status: 'confirmed' }).length, 1);

    const dismissedDraft = staging2.applyDraftVerdict({
      ownerDid,
      draftId: stagedDraft.draft.draftId,
      verdict: 'dismissed',
    });
    assert.equal(dismissedDraft?.status, 'dismissed');
    assert.equal(staging2.listDraftsForOwner(ownerDid, { status: 'pending' }).length, 0);
    db2.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Streamable HTTP JSON-RPC 2.0 /mcp supports initialize, notifications/initialized, ping, tools/list, tools/call and emits WWW-Authenticate on 401', async () => {
  const auth = new InferenceAuth({
    managementVerifier: async () => true,
    audience: ['http://127.0.0.1:5173'],
    secure: false,
  });
  const oauthIssuer = new OAuthIssuer({
    masterKey: 'test-streamable-mcp-master-key-32-bytes!!',
  });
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

  try {
    // 1. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate resource_metadata
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(unauthRes.status, 401);
    assert.match(
      unauthRes.headers.get('www-authenticate') || '',
      /Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/,
    );

    // 2. Establish browser session + DCR + OAuth token
    const delegateDid = await DidJwk.create();
    const signer = await delegateDid.getSigner();
    const account = await syntheticAccountGrant(delegateDid.uri, { management: true });
    const chalRes = await fetch(`${baseUrl}/api/auth/challenge`, {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:5173', 'Content-Type': 'application/json' },
      body: '{}',
    });
    const cookie = (chalRes.headers.get('set-cookie') || '').split(';')[0];
    const chal = (await chalRes.json()) as InferenceChallenge;
    const proof = await syntheticAccountProof(chal, delegateDid.uri, account, data => signer.sign({ data }));
    const sess = (await (
      await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Cookie: cookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(proof),
      })
    ).json()) as { ownerDid: string; token: string };

    const dcr = (await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude Streamable Client',
          redirect_uris: ['http://127.0.0.1:9200/cb'],
        }),
      })
    ).json()) as { client_id: string };

    const verifier = 'streamable-http-jsonrpc-verifier-012345678901234';
    const tx = (await (
      await fetch(`${baseUrl}/oauth/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:9200/cb',
          code_challenge: computeS256CodeChallenge(verifier),
          code_challenge_method: 'S256',
          resource: `${baseUrl}/mcp`,
        }),
      })
    ).json()) as { transaction_id: string };

    const pinRes = (await (
      await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/challenge`, {
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${sess.token}`,
        },
      })
    ).json()) as { pin: string };

    const approved = (await (
      await fetch(`${baseUrl}/oauth/authorize/${tx.transaction_id}/approve`, {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${sess.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pin: pinRes.pin,
          owner_did: sess.ownerDid,
          approved_scopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'offline_access'],
        }),
      })
    ).json()) as { code: string };

    const tokens = (await (
      await fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code: approved.code,
          client_id: dcr.client_id,
          redirect_uri: 'http://127.0.0.1:9200/cb',
          code_verifier: verifier,
          resource: `${baseUrl}/mcp`,
        }),
      })
    ).json()) as { access_token: string };

    const mcpHeaders = {
      Authorization: `Bearer ${tokens.access_token}`,
      'Content-Type': 'application/json',
    };

    // initialize
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(initRes.status, 200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string } };
    assert.equal(initJson.result.protocolVersion, '2025-03-26');

    // notifications/initialized -> 202
    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // ping -> {}
    const pingRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(((await pingRes.json()) as { result: unknown }).result, {});

    // tools/list
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.ok(listJson.result.tools.some(t => t.name === 'memory_recall'));
    assert.ok(listJson.result.tools.some(t => t.name === 'record_prepare'));

    // tools/call -> memory_recall (read-only, so hosts can run it without a confirmation prompt)
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'memory_recall', arguments: { query: 'preferences' } },
      }),
    });
    // A tool that cannot run reports a readable error result instead of an HTTP failure,
    // so the host shows the reason rather than asking the user to sign in again.
    assert.equal(callRes.status, 200);
    const callJson = (await callRes.json()) as { result: { isError: boolean; structuredContent: { error: string } } };
    assert.equal(callJson.result.isError, true);
    assert.equal(callJson.result.structuredContent.error, 'NO_DELEGATED_SESSION');
    assert.ok(!listJson.result.tools.some(t => t.name === 'memory_status'), 'retired tools are not advertised');

    // 1-Click Browser Enrollment for Claude & ChatGPT -> Personal MCP URL + OpenAPI Action URL
    const enrollRes = await fetch(`${baseUrl}/api/connectors/enroll`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${sess.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        clientId: 'chatgpt',
        displayName: 'ChatGPT',
        grantedScopes: ['memory:read', 'module:read', 'module:prepare', 'offline_access'],
        allowedProtocols: ['https://briand.app/modules/briand/v1', 'https://identity.foundation/modules/profile'],
      }),
    });
    assert.equal(enrollRes.status, 201);
    const enrolled = (await enrollRes.json()) as {
      connector: { entryId: string; clientId: string; displayName: string };
      connection: {
        token?: string;
        mcpUrl: string;
        baseMcpUrl: string;
        openApiUrl: string;
        claudeCodeCommand: string;
        claudeDesktopBundleUrl: string;
        cursorDeepLink: string;
        vscodeDeepLink: string;
      };
    };
    assert.equal(enrolled.connector.clientId, 'chatgpt');
    assert.equal(enrolled.connection.token, undefined, 'enrollment output contains no embedded bearer token');
    assert.equal(enrolled.connection.mcpUrl, `${baseUrl}/mcp`, 'enrollment output uses public OAuth /mcp endpoint');
    assert.equal(enrolled.connection.mcpUrl.includes('/mcp/c/'), false);
    assert.equal(enrolled.connection.claudeCodeCommand.includes('/mcp/c/'), false);
    assert.equal(enrolled.connection.cursorDeepLink.includes('/mcp/c/'), false);
    assert.equal(enrolled.connection.vscodeDeepLink.includes('/mcp/c/'), false);
    assert.equal(enrolled.connection.claudeDesktopBundleUrl, `${baseUrl}/mcp/briand.mcpb`);
    assert.ok(enrolled.connection.openApiUrl.endsWith('/openapi.json'));

    // Explicit legacy /mcp/c/:token drain path (only when testing pre-existing compatibility link)
    const enrolledEntry = oauthIssuer.connectController.getConnectorById(enrolled.connector.entryId)!;
    const legacyMinted = await oauthIssuer.mintConnectorAccessToken({
      entry: enrolledEntry,
      resource: `${baseUrl}/mcp`,
    });
    const legacyPersonalMcpUrl = `${baseUrl}/mcp/c/${legacyMinted.accessToken}`;
    const legacyOpenApiUrl = `${legacyPersonalMcpUrl}/openapi.json`;

    // Protected Resource Metadata NEVER echoes bearer tokens even on legacy /mcp/c/:token PRM probes
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp/c/${legacyMinted.accessToken}`);
    assert.equal(prmRes.status, 200);
    const prmJson = (await prmRes.json()) as { resource: string };
    assert.equal(prmJson.resource, `${baseUrl}/mcp`);
    assert.equal(JSON.stringify(prmJson).includes(legacyMinted.accessToken), false);

    // Personal MCP URL drain compatibility still works while prior links migrate
    const personalMcpInit = await fetch(legacyPersonalMcpUrl, {
      method: 'POST',
      headers: {
        Origin: 'https://chatgpt.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    assert.equal(personalMcpInit.status, 200);

    // Pre-signed OAuth 2.1 auto-redirect + token exchange works even when client omits resource on POST /oauth/token
    const preSignedVerifier = 'chatgpt-presigned-pkce-verifier-0123456789abcdef';
    const preSignedChallenge = computeS256CodeChallenge(preSignedVerifier);
    const preSignedAuthzUrl = new URL(`${baseUrl}/oauth/authorize`);
    preSignedAuthzUrl.searchParams.set('client_id', dcr.client_id);
    preSignedAuthzUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9200/cb');
    preSignedAuthzUrl.searchParams.set('response_type', 'code');
    preSignedAuthzUrl.searchParams.set('code_challenge', preSignedChallenge);
    preSignedAuthzUrl.searchParams.set('code_challenge_method', 'S256');
    preSignedAuthzUrl.searchParams.set('resource', legacyPersonalMcpUrl);
    preSignedAuthzUrl.searchParams.set('state', 'chatgpt-state-123');

    const preSignedAuthzRes = await fetch(preSignedAuthzUrl, { redirect: 'manual' });
    assert.equal(preSignedAuthzRes.status, 303);
    const redirectLocation = new URL(String(preSignedAuthzRes.headers.get('location') || ''));
    const preSignedCode = String(redirectLocation.searchParams.get('code') || '');
    assert.ok(preSignedCode.startsWith('ebc_'));
    assert.equal(redirectLocation.searchParams.get('state'), 'chatgpt-state-123');

    // Exchange code WITHOUT passing resource in POST /oauth/token (matches ChatGPT behavior)
    const preSignedTokenRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: preSignedCode,
        client_id: dcr.client_id,
        redirect_uri: 'http://127.0.0.1:9200/cb',
        code_verifier: preSignedVerifier,
      }),
    });
    assert.equal(preSignedTokenRes.status, 200);
    const preSignedTokens = (await preSignedTokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    assert.ok(preSignedTokens.access_token);
    assert.ok(
      preSignedTokens.expires_in >= 60 && preSignedTokens.expires_in <= 86_400,
      'access tokens no longer have a 30-day floor',
    );

    // Calling /mcp with the OAuth token issued for /mcp/c/:token succeeds cleanly
    const oauthMcpCall = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${preSignedTokens.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'ping',
      }),
    });
    assert.equal(oauthMcpCall.status, 200);

    // Search full DWN Module Directory via protocol_list with query
    const dirListRes = await fetch(legacyPersonalMcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'protocol_list', arguments: { query: 'watchlist' } },
      }),
    });
    assert.equal(dirListRes.status, 200);
    const dirListJson = (await dirListRes.json()) as {
      result: {
        structuredContent: {
          directoryModules: Array<{ uri: string; label: string; authorized: boolean }>;
        };
      };
    };
    assert.ok(
      dirListJson.result.structuredContent.directoryModules.some(
        m => m.uri === 'https://enbox.id/modules/stock-watchlists/v1',
      ),
    );

    // Stage a draft record for a DWN directory module even before it's installed in the wallet
    const stageUninstalledRes = await fetch(legacyPersonalMcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'record_prepare',
          arguments: {
            protocol: 'https://enbox.id/modules/stock-watchlists/v1',
            path: 'watchlist',
            data: { name: 'My research' },
            idempotencyKey: 'chatgpt-stage-msft-1',
          },
        },
      }),
    });
    assert.equal(stageUninstalledRes.status, 200);
    const stagedUninstalled = (await stageUninstalledRes.json()) as {
      result: {
        structuredContent: {
          status: string;
          jobId: string;
          committed: boolean;
        };
      };
    };
    assert.equal(stagedUninstalled.result.structuredContent.status, 'queued');
    assert.equal(stagedUninstalled.result.structuredContent.committed, false);
    assert.match(stagedUninstalled.result.structuredContent.jobId, /^job-/);
    const queuedStatus = await fetch(`${legacyPersonalMcpUrl}/tools/job_status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: stagedUninstalled.result.structuredContent.jobId }),
    });
    assert.equal(queuedStatus.status, 200);
    const queuedJob = (await queuedStatus.json()) as { status: string; jobId: string; job?: unknown };
    assert.ok(['queued', 'running', 'waiting_permission'].includes(queuedJob.status));
    assert.equal(queuedJob.jobId, stagedUninstalled.result.structuredContent.jobId);
    assert.equal(queuedJob.job, undefined);

    // Runtime schema invention is retired; authored definitions must enter the directory.
    const installCustomModRes = await fetch(legacyPersonalMcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'module_install',
          arguments: {
            slug: 'travel-passports',
            label: 'Travel Passports',
            description: 'Personal passport & ID documents',
            recordType: 'document',
            fields: [
              { name: 'documentType', type: 'string', required: true },
              { name: 'documentNumber', type: 'string', required: true },
              { name: 'issuingAuthority', type: 'string' },
            ],
            records: [
              {
                documentType: 'Driver License',
                documentNumber: 'D1234-56789-01234',
                issuingAuthority: 'Ontario',
              },
            ],
            idempotencyKey: 'chatgpt-custom-mod-1',
          },
        },
      }),
    });
    assert.equal(installCustomModRes.status, 200);
    const installedCustomMod = (await installCustomModRes.json()) as {
      result: { isError: boolean; structuredContent: { error: string } };
    };
    assert.equal(installedCustomMod.result.isError, true);
    assert.equal(installedCustomMod.result.structuredContent.error, 'DIRECTORY_MODULE_REQUIRED');

    // ChatGPT Custom GPT Action OpenAPI 3.1.0 schema + direct REST tool execution
    const openApiRes = await fetch(legacyOpenApiUrl);
    assert.equal(openApiRes.status, 200);
    const openApiDoc = (await openApiRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    assert.equal(openApiDoc.openapi, '3.1.0');
    assert.ok('/tools/memory_recall' in openApiDoc.paths);
    assert.ok('/tools/record_prepare' in openApiDoc.paths);

    const restRecallRes = await fetch(`${legacyPersonalMcpUrl}/tools/memory_recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'dark mode TypeScript' }),
    });
    assert.equal(restRecallRes.status, 403);
    assert.equal((await restRecallRes.json()).error, 'NO_DELEGATED_SESSION');

    // The retired browser upload no longer exists, so no snapshot can stand in for live access.
    const syncRes = await fetch(`${baseUrl}/api/connectors/sync-context`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${sess.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ seedModuleRecords: [] }),
    });
    assert.equal(syncRes.status, 404);

    const afterSync = oauthIssuer.connectController.getConnectorById(enrolled.connector.entryId)!;
    assert.equal(afterSync.allowedProtocols.includes('https://enbox.id/modules/watchlist'), false);
    assert.equal(afterSync.moduleAccess?.['https://enbox.id/modules/watchlist'], undefined);
    const readRequest = await fetch(`${legacyPersonalMcpUrl}/tools/record_search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 'watchlist', path: 'watchlist' }),
    });
    assert.equal(readRequest.status, 200);
    const pendingRead = await readRequest.json();
    assert.equal(pendingRead.status, 'access_needed');
    assert.equal(pendingRead.jobId, undefined);
    assert.equal(pendingRead.nextTool, 'module_install');
    assert.equal(pendingRead.records, undefined);

    // Verify public credential-free Claude Desktop .mcpb (manifest_version 0.3) and legacy .dxt downloads
    const mcpbRes = await fetch(`${baseUrl}/mcp/briand.mcpb`);
    assert.equal(mcpbRes.status, 200);
    assert.match(mcpbRes.headers.get('content-disposition') ?? '', /briand\.mcpb/);
    const mcpbBytes = Buffer.from(await mcpbRes.arrayBuffer());
    assert.equal(mcpbBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');
    const mcpbText = mcpbBytes.toString('utf8');
    assert.ok(mcpbText.includes('"manifest_version": "0.3"'));
    assert.ok(mcpbText.includes('icon.svg'));
    assert.equal(mcpbText.includes('/mcp/c/'), false, 'MCPB archive never embeds personal bearer URLs');
    assert.equal(mcpbText.includes(legacyMinted.accessToken), false, 'MCPB archive never embeds personal tokens');
    assert.ok(mcpbText.includes('oauth-authorization-server'), 'MCPB bridge uses OAuth 2.1 PKCE discovery');

    const dxtRes = await fetch(`${legacyPersonalMcpUrl}/briand.dxt`);
    assert.equal(dxtRes.status, 200);
    assert.match(dxtRes.headers.get('content-disposition') ?? '', /briand\.dxt/);
    const dxtBytes = Buffer.from(await dxtRes.arrayBuffer());
    assert.equal(dxtBytes.subarray(0, 4).toString('binary'), 'PK\x03\x04');
    const dxtText = dxtBytes.toString('utf8');
    assert.ok(dxtText.includes('"dxt_version": "0.1"'));
    assert.equal(
      dxtText.includes(legacyMinted.accessToken),
      false,
      'even legacy download path never embeds personal tokens',
    );
    const legacyDxtRes = await fetch(`${legacyPersonalMcpUrl}/enbox.dxt`);
    assert.equal(legacyDxtRes.status, 200);

    // Listing returns credential-free public OAuth setup + replacement impact metadata without minting bearer tokens.
    const plainList = (await (
      await fetch(`${baseUrl}/api/connectors`, {
        headers: { Origin: 'http://127.0.0.1:5173', Authorization: `Bearer ${sess.token}` },
      })
    ).json()) as {
      setup?: { mcpUrl: string; token?: string };
      connections?: Record<string, { mcpUrl: string; token?: string }>;
      impacts?: Record<string, { grantGeneration: number }>;
    };
    assert.equal(plainList.setup?.mcpUrl, `${baseUrl}/mcp`);
    assert.equal(plainList.setup?.token, undefined);
    assert.equal(plainList.connections?.chatgpt?.mcpUrl, `${baseUrl}/mcp`);
    assert.equal(plainList.connections?.chatgpt?.token, undefined);
    assert.equal(plainList.impacts?.chatgpt?.grantGeneration, 1);

    const listConnRes = await fetch(`${baseUrl}/api/connectors?connections=1`, {
      headers: {
        Origin: 'http://127.0.0.1:5173',
        Authorization: `Bearer ${sess.token}`,
      },
    });
    assert.equal(listConnRes.status, 200);
    const listConnJson = (await listConnRes.json()) as {
      connections?: Record<
        string,
        {
          token?: string;
          mcpUrl: string;
          claudeWebSettingsUrl: string;
          claudeDesktopBundleUrl: string;
          cursorDeepLink: string;
        }
      >;
    };
    assert.equal(listConnJson.connections?.chatgpt?.mcpUrl, `${baseUrl}/mcp`);
    assert.equal(listConnJson.connections?.chatgpt?.token, undefined);
    assert.equal(listConnJson.connections?.chatgpt?.claudeWebSettingsUrl, 'https://claude.ai/settings/connectors');
    assert.equal(listConnJson.connections?.chatgpt?.claudeDesktopBundleUrl, `${baseUrl}/mcp/briand.mcpb`);
    assert.ok(
      listConnJson.connections?.chatgpt?.cursorDeepLink.startsWith('cursor://anysphere.cursor-deeplink/mcp/install'),
    );

    // The Gateway database holds no copy of the owner's memories or records.
    const tables = (
      oauthIssuer.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
    ).map(row => row.name);
    assert.equal(tables.includes('mcp_owner_context'), false);

    // Revoking the connector immediately invalidates the legacy Personal MCP URL, legacy OpenAPI URL, and Bearer token,
    // while the public credential-free /openapi.json stays reachable without any owner credential.
    const revokeRes = await fetch(
      `${baseUrl}/api/connectors/${encodeURIComponent(enrolled.connector.entryId)}/revoke`,
      {
        method: 'POST',
        headers: {
          Origin: 'http://127.0.0.1:5173',
          Authorization: `Bearer ${sess.token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    assert.equal(revokeRes.status, 200);

    const afterRevokeLegacyMcp = await fetch(legacyPersonalMcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
    });
    assert.equal(afterRevokeLegacyMcp.status, 401);

    const afterRevokeBearer = await fetch(enrolled.connection.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${legacyMinted.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }),
    });
    assert.equal(afterRevokeBearer.status, 401);

    const afterRevokeLegacyOpenApi = await fetch(`${legacyPersonalMcpUrl}/openapi.json`);
    assert.equal(afterRevokeLegacyOpenApi.status, 401);

    const publicOpenApi = await fetch(enrolled.connection.openApiUrl);
    assert.equal(publicOpenApi.status, 200);
  } finally {
    app.locals.closeInference();
    oauthIssuer.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
