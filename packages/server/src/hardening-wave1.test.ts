import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { buildAccountOverview } from './account-overview.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { CloudCoordinator } from './cloud-coordinator.js';
import { EntitlementError, EntitlementLedger } from './entitlement-ledger.js';
import { FleetLedger } from './fleet-ledger.js';
import type { MachineProvisioner } from './machine-provisioner.js';
import { InferenceAuth } from './inference-auth.js';
import type { InferenceProvider } from './inference.js';
import { MemoryMcpError, MemoryMcpServer } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { GuardedInferenceProvider } from './policy.js';
import { SafetyClassifier } from './safety-classifier.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter, withUsageScope } from './usage-meter.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';

const SECRET_32 = 'wave1-hardening-test-secret-key-32b';

async function establishAuthCookie(baseUrl: string, origin: string): Promise<{ cookie: string; ownerDid: string }> {
  const keys = generateKeyPairSync('ed25519');
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  const did = 'did:jwk:' + Buffer.from(JSON.stringify(publicJwk)).toString('base64url');
  const chRes = await fetch(`${baseUrl}/api/auth/challenge`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(chRes.status, 200);
  const challenge = await chRes.json();
  const association = await syntheticAccountGrant(did);
  const proof = await syntheticAccountProof(challenge, did, association, async data =>
    sign(null, data, keys.privateKey),
  );
  const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(proof),
  });
  assert.equal(sessRes.status, 200);
  const setCookie = sessRes.headers.getSetCookie().find(v => v.startsWith('enbox_inference_v2=')) ?? '';
  const cookie = setCookie.split(';')[0] ?? '';
  assert.ok(cookie);
  return { cookie, ownerDid: association.ownerDid };
}

test('injected adminRouter enforces CORS isolation and case-sensitive routing in production', async () => {
  const { Router } = await import('express');
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: false });
  const fleetLedger = new FleetLedger({ path: ':memory:' });
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const coordinator = new CloudCoordinator({
    fleetLedger,
    beforeMachineWake: () => {},
  });
  const stubAdminRouter = Router();
  stubAdminRouter.get('/overview', (_req, res) => res.json({ ok: true }));

  const app = createApp({
    origin: 'https://briand.app,https://briand.pages.dev',
    publicIssuerUrl: 'https://api.briand.app',
    oauthMasterKey: SECRET_32,
    production: true,
    auth: new InferenceAuth({ audience: ['https://briand.app', 'https://briand.pages.dev'], secure: false }),
    coordinator,
    usageLedger,
    entitlementLedger,
    inference: {
      model: 'fixture',
      run: async () => {
        throw new Error('unused');
      },
      generate: async () => {
        throw new Error('unused');
      },
    },
    adminRouter: stubAdminRouter,
    adminOrigins: ['https://admin.example.test'],
  });

  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Preview origin and consumer origin are blocked on /api/admin* AND case variants (/API/admin*) in production
    for (const path of ['/api/admin/overview', '/API/admin/overview']) {
      for (const badOrigin of ['https://preview-abc.briand.pages.dev', 'https://briand.app', 'https://evil.example']) {
        const res = await fetch(`${base}${path}`, {
          headers: { Origin: badOrigin },
        });
        assert.equal(res.status, 403, `${path} with ${badOrigin} must be 403`);
      }
    }

    // Configured admin origin is accepted on /api/admin/overview
    const okRes = await fetch(`${base}/api/admin/overview`, {
      headers: { Origin: 'https://admin.example.test' },
    });
    assert.equal(okRes.status, 200);

    // Case-insensitive admin route bypass returns 404 JSON even without Origin header
    const upperRes = await fetch(`${base}/API/admin/overview`);
    assert.equal(upperRes.status, 404);
    assert.equal(upperRes.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await coordinator.close();
    fleetLedger.close();
    usageLedger.close();
    entitlementLedger.close();
  }
});

test('EntitlementError propagates intact across SafetyClassifier, GuardedInferenceProvider, BackgroundWorkspace, MemoryMcpServer, and /api/inference/*', async () => {
  // 1. SafetyClassifier rethrows EntitlementError untouched
  const classifier = new SafetyClassifier({
    apiKey: 'k',
    fetch: async () => {
      throw new EntitlementError('Out of credits', 402, 'LLM_CREDITS_REQUIRED');
    },
  });
  await assert.rejects(
    () => classifier.check({ stage: 'input', content: 'hello' }),
    (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
  );

  // 2. GuardedInferenceProvider rethrows EntitlementError from both run() and generate()
  const rawProvider: InferenceProvider = {
    model: 'fixture',
    run: async () => {
      throw new EntitlementError('Out of credits', 402, 'LLM_CREDITS_REQUIRED');
    },
    generate: async () => {
      throw new EntitlementError('Out of credits', 402, 'LLM_CREDITS_REQUIRED');
    },
  };
  const guarded = new GuardedInferenceProvider(rawProvider, {
    check: async () => ({
      allowed: true,
      categories: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      model: 'g',
      version: 'v',
      durationMs: 1,
    }),
  });
  await assert.rejects(
    () => guarded.run({ messages: [{ role: 'user', content: 'hi' }] }),
    (err: unknown) => err instanceof EntitlementError && err.code === 'LLM_CREDITS_REQUIRED',
  );
  await assert.rejects(
    () => guarded.generate({ purpose: 'memory', system: 'sys', prompt: 'hi' }),
    (err: unknown) => err instanceof EntitlementError && err.code === 'LLM_CREDITS_REQUIRED',
  );

  // 3. BackgroundWorkspace converts EntitlementError in job execution to non-retryable JobExecutionError and rethrows in data()/apps()
  const fleetLedger = new FleetLedger({ path: ':memory:' });
  const coordinator = new CloudCoordinator({ fleetLedger, beforeMachineWake: () => {} });
  const workspace = new BackgroundWorkspace(coordinator);
  workspace.register('memory.propose', async () => {
    throw new EntitlementError('Quota empty', 402, 'LLM_CREDITS_REQUIRED');
  });
  const submitted = workspace.submit('did:dht:alice', 'memory.propose', { test: true }, 'req-ent-1');
  coordinator.jobRunner.tick();
  await new Promise(r => setTimeout(r, 40));
  const failedJob = coordinator.jobs.get('did:dht:alice', submitted.id);
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.error?.code, 'LLM_CREDITS_REQUIRED');

  coordinator.executeBackgroundData = async () => {
    throw new EntitlementError('Account suspended', 403, 'ACCOUNT_SUSPENDED');
  };
  await assert.rejects(
    () => workspace.apps('did:dht:alice'),
    (err: unknown) => err instanceof EntitlementError && err.status === 403 && err.code === 'ACCOUNT_SUSPENDED',
  );
  await assert.rejects(
    () => workspace.data('did:dht:alice', { operation: 'status' }),
    (err: unknown) => err instanceof EntitlementError && err.status === 403 && err.code === 'ACCOUNT_SUSPENDED',
  );

  // 4. MemoryMcpServer surfaces EntitlementError as MemoryMcpError with settings URL
  const issuer = new OAuthIssuer({ masterKey: SECRET_32 });
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid: 'did:dht:alice',
    clientId: 'client-1',
    displayName: 'Test Tool',
    allowedProtocols: [],
    allowedMemoryScopes: ['*'],
  });
  const mcp = new MemoryMcpServer({
    ownerDid: 'did:dht:alice',
    connectorEntry: () => issuer.connectController.getConnectorById(entry.entryId),
    store: new InMemoryMcpStore(),
    background: workspace,
    siteOrigin: 'https://briand.app',
  });
  coordinator.executeBackgroundData = async () => {
    throw new EntitlementError('Out of credits', 402, 'LLM_CREDITS_REQUIRED');
  };
  await assert.rejects(
    () => mcp.callTool('app_list', {}),
    (err: unknown) =>
      err instanceof MemoryMcpError &&
      err.status === 402 &&
      err.code === 'LLM_CREDITS_REQUIRED' &&
      err.message.includes('https://briand.app/?view=settings'),
  );

  // 5. /api/inference/attachment & /api/inference/memory enforce pre-flight assertLlmAllowed
  const entLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const origin = 'http://127.0.0.1:5173';
  const simpleAuth = new InferenceAuth({ audience: origin, secure: false, managementVerifier: async () => true });
  const simpleApp = createApp({
    origin,
    auth: simpleAuth,
    entitlementLedger: entLedger,
    usageLedger,
    coordinator,
    oauthIssuer: issuer,
    attachmentAnalyzer: {
      analyze: async () => {
        throw new Error('must not analyze');
      },
    },
    inference: {
      model: 'fixture',
      run: async () => {
        throw new Error('unused');
      },
      generate: async () => {
        throw new Error('must not generate');
      },
    },
  });
  simpleAuth.configureManagementVerifier(async () => true);
  const srv2 = createServer(simpleApp);
  await new Promise<void>(resolve => srv2.listen(0, '127.0.0.1', resolve));
  const b2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;

  try {
    const { cookie, ownerDid } = await establishAuthCookie(b2, origin);

    const attRes = await fetch(`${b2}/api/inference/attachment`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'a.png', mimeType: 'image/png', data: 'AA==', question: 'what' }),
    });
    assert.equal(attRes.status, 402);
    const attJson = (await attRes.json()) as { code?: string };
    assert.equal(attJson.code, 'LLM_CREDITS_REQUIRED');

    const memRes = await fetch(`${b2}/api/inference/memory`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userMessage: 'hello', assistantMessage: 'world', existing: [] }),
    });
    assert.equal(memRes.status, 402);
    const memJson = (await memRes.json()) as { code?: string };
    assert.equal(memJson.code, 'LLM_CREDITS_REQUIRED');

    // Verify /api/entitlements omits internal operator notes
    entLedger.adminAdjustAccount(ownerDid, { llmUsdCents: 100, notes: 'OPERATOR_ONLY_NOTE' });
    const entRes = await fetch(`${b2}/api/entitlements`, { headers: { Origin: origin, Cookie: cookie } });
    assert.equal(entRes.status, 200);
    const entJson = (await entRes.json()) as Record<string, unknown>;
    assert.equal('notes' in entJson, false);

    // Verify buildAccountOverview also omits notes
    const overview = await buildAccountOverview({
      accountId: ownerDid,
      entitlementLedger: entLedger,
      usageLedger,
      coordinator,
      mintUrl: 'https://mint.example',
      fetchFn: async () => new Response(JSON.stringify({}), { status: 200 }),
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(overview.entitlements && 'notes' in overview.entitlements, false);
  } finally {
    await new Promise<void>(resolve => srv2.close(() => resolve()));
    await coordinator.close();
    issuer.close();
    fleetLedger.close();
    usageLedger.close();
    entLedger.close();
  }
});

test('concurrent reserveLlm prevents overspend, dust balances still run, and reconcileOnce settles charged cancellations', async () => {
  const entLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const alice = 'did:dht:concurrent-alice';
  // Grant $0.03 = 30,000 micros
  entLedger.adminAdjustAccount(alice, { llmUsdCents: 3 });

  let releaseFirst!: () => void;
  const firstHold = new Promise<void>(r => {
    releaseFirst = r;
  });

  const meter = new UsageMeter({
    ledger: usageLedger,
    apiKey: 'master',
    beforeDispatch: async scope => {
      if (!scope.accountId || scope.accountId.startsWith('system:')) return;
      const spent = usageLedger.accountSpentMicros(scope.accountId);
      const resv = entLedger.reserveLlm(scope.accountId, spent, 25_000);
      return { release: resv.release };
    },
    fetch: async (input, init) => {
      if (String(input).includes('/generation')) {
        return new Response(
          JSON.stringify({
            data: {
              id: 'gen-cancelled-cost',
              total_cost: 0.0025,
              finish_reason: null,
              generation_time: 120,
              cancelled: true,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const stream = new ReadableStream({
        async start(controller) {
          await firstHold;
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"id":"gen-1","usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.025}}\n\n',
            ),
          );
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });

  try {
    // Launch 2 overlapping dispatches: #1 reserves 25,000, #2 reserves remaining 5,000, #3 must fail with 402!
    const p1 = withUsageScope({ accountId: alice, operationId: 'op-1', purpose: 'answer' }, () =>
      meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ stream: true }),
      }),
    );
    const p2 = withUsageScope({ accountId: alice, operationId: 'op-2', purpose: 'answer' }, () =>
      meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ stream: true }),
      }),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(entLedger.reservedLlmMicros(alice), 30_000);

    await assert.rejects(
      () =>
        withUsageScope({ accountId: alice, operationId: 'op-3', purpose: 'answer' }, () =>
          meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            body: JSON.stringify({ stream: true }),
          }),
        ),
      (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
    );

    releaseFirst();
    await Promise.all([r1.text(), r2.text()]);
    await meter.drain();
    assert.equal(entLedger.reservedLlmMicros(alice), 0);

    // Dust balance (1 micro remaining) still admits 1 request
    const rDust = entLedger.reserveLlm(alice, 29_999, 25_000);
    assert.equal(rDust.reservedMicros, 1);
    assert.throws(
      () => entLedger.reserveLlm(alice, 29_999, 25_000),
      (err: unknown) => err instanceof EntitlementError && err.status === 402,
    );
    rDust.release();

    // Cancelled generation with positive generation_time & total_cost reconciles instead of staying pending forever
    const cancelAttempt = usageLedger.begin({
      accountId: alice,
      operationId: 'op-cancel',
      purpose: 'answer',
      requestedModel: 'm',
      streaming: true,
    });
    usageLedger.finish(cancelAttempt, { status: 'cancelled', generationId: 'gen-cancelled-cost' });
    await meter.reconcileOnce();
    const settled = usageLedger.list(alice).entries.find(e => e.id === cancelAttempt);
    assert.equal(settled?.reconciliation, 'reconciled');
    assert.equal(settled?.reportedCostDecimal, '0.0025');
  } finally {
    await meter.close();
    usageLedger.close();
    entLedger.close();
  }
});

test('poison schedule & outbox rows are isolated and interrupted runner shutdown requeues without burning retries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-wave1-jobs-'));
  const dbPath = join(dir, 'jobs.sqlite');
  let now = 100_000;
  const ledger = new BackgroundJobLedger({ path: dbPath, secret: SECRET_32, now: () => now });
  const rawDb = new DatabaseSync(dbPath);
  const runner = new BackgroundJobRunner(ledger, { pollMs: 5000 });

  try {
    // 1. Poison schedule isolation
    ledger.upsertSchedule({
      ownerDid: 'did:dht:poison',
      id: 'poison-sched',
      kind: 'apps.refresh',
      title: 'Poison',
      input: {},
      intervalMs: 60_000,
      enabled: true,
    });
    ledger.upsertSchedule({
      ownerDid: 'did:dht:healthy',
      id: 'good-sched',
      kind: 'apps.refresh',
      title: 'Good',
      input: {},
      intervalMs: 60_000,
      enabled: true,
    });
    rawDb.prepare(`UPDATE background_schedules SET payload = 'corrupt-ciphertext' WHERE id = 'poison-sched'`).run();
    now += 60_000;
    const enqueuedCount = ledger.enqueueDueSchedules();
    assert.equal(enqueuedCount, 1);
    assert.equal(ledger.list('did:dht:healthy').length, 1);
    const poisonRow = rawDb.prepare(`SELECT enabled FROM background_schedules WHERE id = 'poison-sched'`).get() as {
      enabled: number;
    };
    assert.equal(poisonRow.enabled, 0);
    // Complete healthy's scheduled job so part 2 claims bob's jobs cleanly
    const healthyLease = ledger.claim(5000)!;
    assert.equal(healthyLease.ownerDid, 'did:dht:healthy');
    ledger.complete(healthyLease, {});

    // 2. Poison outbox isolation
    const bobRoot = ledger.enqueue({
      ownerDid: 'did:dht:bob',
      kind: 'assistant.turn',
      title: 'root',
      input: { text: 'hi' },
      idempotencyKey: 'bob-root',
    });
    const bobLease = ledger.claim(5000)!;
    assert.equal(bobLease.ownerDid, 'did:dht:bob');
    ledger.complete(bobLease, { ok: true });
    rawDb
      .prepare(
        `INSERT INTO background_job_outbox(id, owner_did, parent_id, payload, created_at) VALUES('corrupt-outbox', 'did:dht:poison', ?, 'bad-payload', 1)`,
      )
      .run(bobRoot.id);
    ledger.enqueue({
      ownerDid: 'did:dht:bob',
      kind: 'assistant.turn',
      title: 'p2',
      input: { text: 'p2' },
      idempotencyKey: 'bob-p2',
    });
    const l2 = ledger.claim(5000)!;
    let cancelTargetId = '';
    for (let i = 0; i < 99; i++) {
      const enqueued = ledger.enqueue({
        ownerDid: 'did:dht:bob',
        kind: 'assistant.turn',
        title: `q-${i}`,
        input: {},
        idempotencyKey: `q-${i}`,
      });
      if (i === 0) cancelTargetId = enqueued.id;
    }
    ledger.complete(l2, {}, [
      { kind: 'apps.suggest', title: 'First followup', input: { modules: [] }, idempotencyKey: 'fup-1' },
      { kind: 'apps.suggest', title: 'Good followup', input: { modules: [] }, idempotencyKey: 'good-fup' },
    ]);
    ledger.cancel('did:dht:bob', cancelTargetId);
    const processed = ledger.enqueuePendingFollowups();
    assert.ok(processed >= 1);
    const followupExists = ledger.list('did:dht:bob', { limit: 100 }).some(j => j.title === 'Good followup');
    assert.equal(followupExists, true);
    const corruptStillThere = rawDb.prepare(`SELECT 1 FROM background_job_outbox WHERE id = 'corrupt-outbox'`).get();
    assert.equal(corruptStillThere, undefined);

    // 3. Runner close() requeues interrupted job without consuming attempts
    const job = ledger.enqueue({
      ownerDid: 'did:dht:requeue',
      kind: 'memory.propose',
      title: 'Interrupted job',
      input: {},
      idempotencyKey: 'req-1',
      maxAttempts: 1,
    });
    let startedResolve!: () => void;
    const started = new Promise<void>(r => {
      startedResolve = r;
    });
    runner.register('memory.propose', async (_input, ctx) => {
      startedResolve();
      await new Promise<void>((_, reject) =>
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      );
      return { result: {} };
    });
    runner.tick();
    await started;
    await runner.close();
    const afterClose = ledger.get('did:dht:requeue', job.id);
    assert.equal(afterClose.status, 'queued');
    assert.equal(afterClose.attempts, 0);
  } finally {
    rawDb.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CloudCoordinator failed wake still retries wake on next request and drops terminal 409 pending machine ops', async () => {
  const fleetLedger = new FleetLedger({ path: ':memory:' });
  const owner = 'did:dht:coord-alice';
  fleetLedger.ensureMachine(owner, { machineId: 'm-1', volumeId: 'v-1', region: 'iad', tier: 'starter' });

  let failWake = true;
  let wakeAttempts = 0;
  const mockProvisioner: MachineProvisioner = {
    ensureMachine: async () => ({
      machineId: 'm-1',
      volumeId: 'v-1',
      region: 'iad',
      state: 'suspended',
      vcpus: 1,
      memoryMb: 256,
      volumeGb: 1,
    }),
    wakeMachine: async () => {
      wakeAttempts++;
      if (failWake) throw new Error('Fly API timeout');
      return {
        machineId: 'm-1',
        state: 'awake',
        wokeAt: new Date().toISOString(),
        wakeLatencyMs: 5,
        internalUrl: 'http://127.0.0.1:9999',
      };
    },
    suspendMachine: async () => ({ machineId: 'm-1', state: 'suspended', suspendedAt: new Date().toISOString() }),
    getMachineStatus: async () => ({
      machineId: 'm-1',
      volumeId: 'v-1',
      region: 'iad',
      state: 'suspended',
      vcpus: 1,
      memoryMb: 256,
      volumeGb: 1,
    }),
  };

  let calls = 0;
  const coordinator = new CloudCoordinator({
    fleetLedger,
    provisioner: mockProvisioner,
    fetchImpl: async (_url, init) => {
      calls++;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { contextId?: string };
      if (parsed.contextId === 'stale-409') {
        return new Response(JSON.stringify({ code: 'CONFLICT', error: 'stale context' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  try {
    await coordinator.ready();
    await assert.rejects(() => coordinator.wakeMachine(owner), /Fly API timeout/);
    assert.equal(wakeAttempts, 1);

    // Queue a 409-returning op and a healthy op before waking
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
      'deriveKey',
    ])) as CryptoKeyPair;
    const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const sealed1 = await sealDelegatedSessionForMachine({
      ownerDid: owner,
      contextId: 'stale-409',
      grantGeneration: 1,
      sessionPayload: { dummy: 1 },
      machinePublicKeyJwk: pubJwk,
    });
    const sealed2 = await sealDelegatedSessionForMachine({
      ownerDid: owner,
      contextId: 'healthy-op',
      grantGeneration: 2,
      sessionPayload: { dummy: 2 },
      machinePublicKeyJwk: pubJwk,
    });

    await coordinator.storeMachineDelegatedSession({
      ownerDid: owner,
      contextId: 'stale-409',
      grantGeneration: 1,
      allowedProtocols: [],
      envelope: sealed1,
    });
    await coordinator.storeMachineDelegatedSession({
      ownerDid: owner,
      contextId: 'healthy-op',
      grantGeneration: 2,
      allowedProtocols: [],
      envelope: sealed2,
    });
    assert.equal(fleetLedger.countMachineOps(owner), 2);

    // Succeed wake: verifiedAwake was not poisoned by the failure so wakeMachine retries and drops the terminal 409 op!
    failWake = false;
    const woke = await coordinator.wakeMachine(owner);
    assert.equal(wakeAttempts, 2);
    assert.equal(woke.state, 'awake');
    assert.equal(fleetLedger.countMachineOps(owner), 0);
    assert.equal(calls, 2);
  } finally {
    await coordinator.close();
    fleetLedger.close();
  }
});
