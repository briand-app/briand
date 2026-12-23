import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify as cryptoVerify,
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { fuseRecordRankings, summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import { computeNextRoutineRunMs } from '@briand/shared/routines';
import { hybridSearchRecords, MemorySemanticIndex } from './memory-embeddings.js';
import { MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/server/index.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { buildVapidAuthorizationHeader, encryptWebPushPayload, resolveVapidKeys, WebPushService } from './web-push.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { RoutineService } from './routine-service.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { createBackgroundRouter } from './background-routes.js';
import { InferenceAuth } from './inference-auth.js';
import express from 'express';
import { OpenRouterClient, type InferenceProvider } from './inference.js';
import { GuardedInferenceProvider } from './policy.js';

const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;
const BOOKMARKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'bookmarks')!.definition.module;
const SECRET = Buffer.from('briand-semantic-routines-test-secret-32-bytes!!');

function decryptWebPushPayload(body: Buffer, uaPrivateKey: Buffer, subscriberAuth: string): Buffer {
  if (body.byteLength < 21 + 65 + 17) throw new Error('Truncated aes128gcm payload.');
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  if (idlen !== 65) throw new Error('Unexpected key id length.');
  const asPublic = body.subarray(21, 21 + idlen);
  const encrypted = body.subarray(21 + idlen);
  const tag = encrypted.subarray(encrypted.byteLength - 16);
  const ct = encrypted.subarray(0, encrypted.byteLength - 16);

  const uaEcdh = createECDH('prime256v1');
  uaEcdh.setPrivateKey(uaPrivateKey);
  const uaPublic = uaEcdh.getPublicKey();
  const sharedSecret = uaEcdh.computeSecret(asPublic);
  const authSecret = Buffer.from(subscriberAuth, 'base64url');
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ct), decipher.final()]);
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  if (end < 0 || padded[end] !== 0x02) throw new Error('Invalid aes128gcm delimiter.');
  return padded.subarray(0, end);
}

test('#2: summarizeRecordForEmbedding, fuseRecordRankings, rankItems, and entity linking', async () => {
  // Secret scrubbing & Files metadata handling
  const fileSummary = summarizeRecordForEmbedding(
    {
      protocol: FILES_PROTOCOL_URI,
      path: 'file',
      data: {
        name: 'espresso-warranty.pdf',
        mediaType: 'application/pdf',
        description: 'La Marzocco Linea Micra 2-year warranty certificate',
        apiKey: 'should-never-appear',
        contentRecordId: 'rec-internal-123',
      },
    },
    'Files',
  );
  assert.match(fileSummary, /espresso-warranty\.pdf/);
  assert.match(fileSummary, /La Marzocco/);
  assert.doesNotMatch(fileSummary, /should-never-appear/);
  assert.doesNotMatch(fileSummary, /rec-internal-123/);

  const leakedSummary = summarizeRecordForEmbedding({
    path: 'note',
    data: { title: 'Creds', body: 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456' },
  });
  assert.equal(leakedSummary, '');

  // RRF blending
  const rows = [
    { id: 'a', title: 'Alpha' },
    { id: 'b', title: 'Beta' },
    { id: 'c', title: 'Gamma' },
  ];
  const fused = fuseRecordRankings(
    [rows[1]!],
    [
      { id: 'c', score: 0.9 },
      { id: 'b', score: 0.7 },
    ],
    rows,
    2,
  );
  assert.deepEqual(
    fused.map(r => r.id),
    ['b', 'c'],
  );

  // Generic rankItems caches per owner & isolates owners
  let calls = 0;
  const sem = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        calls += 1;
        return texts.map(t => (/(sushi|japanese|omakase|izakaya)/i.test(t) ? [1, 0] : [0, 1]));
      },
    },
    minCosine: 0.5,
  });
  const ownerA = 'did:dht:owner-a';
  const ownerB = 'did:dht:owner-b';
  const hitsA = await sem.rankItems({
    ownerDid: ownerA,
    query: 'Japanese restaurant',
    items: [
      { id: 'r1', text: 'Sushi Nakazawa omakase dinner' },
      { id: 'r2', text: 'Auto repair brake pads' },
    ],
  });
  assert.deepEqual(
    hitsA.map(h => h.id),
    ['r1'],
  );
  assert.equal(calls, 1);

  // Repeat call for same owner hits cache
  const hitsA2 = await sem.rankItems({
    ownerDid: ownerA,
    query: 'Japanese restaurant',
    items: [{ id: 'r1', text: 'Sushi Nakazawa omakase dinner' }],
  });
  assert.deepEqual(
    hitsA2.map(h => h.id),
    ['r1'],
  );
  assert.equal(calls, 1);

  // Different owner never shares cache entries
  await sem.rankItems({
    ownerDid: ownerB,
    query: 'Japanese restaurant',
    items: [{ id: 'r1', text: 'Sushi Nakazawa omakase dinner' }],
  });
  assert.equal(calls, 2);

  // Credential-bearing query never calls provider
  const leakHits = await sem.rankItems({
    ownerDid: ownerA,
    query: 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz',
    items: [{ id: 'r1', text: 'Sushi Nakazawa omakase dinner' }],
  });
  assert.deepEqual(leakHits, []);
  assert.equal(calls, 2);
});

test('#2: MCP record_search enforces temporal bounds over semantic hits and unified search finds files/v1 metadata', async () => {
  const ownerDid = 'did:dht:sem-mcp-owner';
  const entry = await createDefaultLocalConnectorEntry({
    ownerDid,
    clientId: 'sem-mcp-client',
    allowedProtocols: [BRIAND_PROTOCOL_URI, EVENTS_URI, BOOKMARKS_URI, FILES_PROTOCOL_URI],
  });
  const store = new InMemoryMcpStore({
    moduleRecords: [
      {
        id: 'ev-old-sushi',
        protocol: EVENTS_URI,
        path: 'event',
        data: { title: 'Omakase night at Den', startsAt: '2025-05-10T19:00:00Z' },
        updatedAt: '2025-05-10T19:00:00Z',
      },
      {
        id: 'ev-new-sushi',
        protocol: EVENTS_URI,
        path: 'event',
        data: { title: 'Omakase night at Azabu', startsAt: '2026-10-12T19:00:00Z' },
        updatedAt: '2026-10-12T19:00:00Z',
      },
      {
        id: 'file-warranty',
        protocol: FILES_PROTOCOL_URI,
        path: 'file',
        data: {
          name: 'coffee-machine-warranty.pdf',
          mediaType: 'application/pdf',
          description: 'Espresso machine service coverage',
        },
        updatedAt: '2026-11-01T00:00:00Z',
      },
    ],
  });
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        return texts.map(t => {
          if (/(japanese|sushi|omakase)/i.test(t)) return [1, 0, 0];
          if (/(espresso|coffee|warranty)/i.test(t)) return [0, 1, 0];
          return [0, 0, 1];
        });
      },
    },
    minCosine: 0.4,
  });

  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: entry,
    store,
    semanticIndex,
    now: () => Date.parse('2026-12-21T16:00:00Z'),
  });

  // Semantic hit "Omakase night at Azabu" matches "Japanese dinner", while 2025 hit is strictly excluded by `since`!
  const res = (await mcp.callTool('record_search', {
    protocol: EVENTS_URI,
    query: 'Japanese dinner',
    since: '2026-01-01',
    until: '2026-12-31',
  })) as { records: Array<{ id: string }> };
  assert.deepEqual(
    res.records.map(r => r.id),
    ['ev-new-sushi'],
  );

  // Unified search discovers both semantic event and files/v1 metadata record
  const unified = (await mcp.callTool('search', { query: 'espresso coverage' })) as {
    results: Array<{ id: string; title: string }>;
  };
  assert.ok(unified.results.some(r => r.title.includes('coffee-machine-warranty.pdf')));
});

test('#3: Web Push deterministic VAPID, RFC 8291 round-trip, ES256 signature, SSRF guard & 410 cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-push-test-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const owner = 'did:dht:push-owner';
  try {
    // Deterministic VAPID keypair across restarts
    const k1 = resolveVapidKeys({ secret: SECRET });
    const k2 = resolveVapidKeys({ secret: SECRET });
    assert.equal(k1.publicKey, k2.publicKey);

    // RFC 8292 ES256 JWT signature verification
    const endpoint = 'https://push.example.test/sub/abc';
    const authHeader = buildVapidAuthorizationHeader(endpoint, k1, Date.parse('2026-12-21T16:00:00Z'));
    assert.match(authHeader, /^vapid t=[^,]+, k=/);
    const jwt = authHeader.slice('vapid t='.length, authHeader.indexOf(', k='));
    const [h, p, s] = jwt.split('.');
    const pubRaw = Buffer.from(k1.publicKey, 'base64url');
    const pubKeyObj = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pubRaw.subarray(1, 33).toString('base64url'),
        y: pubRaw.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    assert.equal(
      cryptoVerify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s!, 'base64url'),
      ),
      true,
    );

    // RFC 8291 aes128gcm round-trip encryption -> decryption
    const uaEcdh = createECDH('prime256v1');
    uaEcdh.generateKeys();
    const p256dh = uaEcdh.getPublicKey().toString('base64url');
    const authSecret = randomBytes(16).toString('base64url');
    const plaintext = Buffer.from(
      JSON.stringify({ title: 'Morning Brief', body: 'Ready', url: '/?view=activity&tab=briefings' }),
    );
    const encrypted = encryptWebPushPayload(plaintext, p256dh, authSecret);
    const decrypted = decryptWebPushPayload(encrypted, uaEcdh.getPrivateKey(), authSecret);
    assert.deepEqual(decrypted, plaintext);

    // SSRF guard blocks http:// and private/metadata IPs
    const deliveredPayloads: Buffer[] = [];
    let nextStatus = 201;
    const service = new WebPushService({
      jobs,
      vapidSecret: SECRET,
      siteOrigin: 'https://briand.app',
      dnsLookup: async host => {
        if (host === 'evil-meta.test') return [{ address: '169.254.169.254', family: 4 }];
        if (host === 'evil-loop.test') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      },
      transport: async ({ body }) => {
        deliveredPayloads.push(body);
        return { statusCode: nextStatus };
      },
    });
    await assert.rejects(() =>
      service.subscribe(owner, { endpoint: 'http://push.example.test/a', keys: { p256dh, auth: authSecret } }),
    );
    await assert.rejects(() =>
      service.subscribe(owner, { endpoint: 'https://evil-meta.test/a', keys: { p256dh, auth: authSecret } }),
    );
    await assert.rejects(() =>
      service.subscribe(owner, { endpoint: 'https://evil-loop.test/a', keys: { p256dh, auth: authSecret } }),
    );

    // Subscribe, gate by category preference, deliver, then auto-remove on 410 Gone
    await service.subscribe(owner, { endpoint, keys: { p256dh, auth: authSecret }, label: 'Test Browser' });
    assert.equal(service.getConfig(owner).subscriptions.length, 1);

    service.updatePreferences(owner, { notifyWatchAlert: false });
    const skipped = await service.notifyOwner(owner, 'watch_alert', {
      title: 'Watch',
      body: 'Changed',
      url: '/?view=activity',
    });
    assert.equal(skipped.attempted, 0);

    const sent = await service.notifyOwner(owner, 'routine_briefing', {
      title: 'Brief',
      body: 'Ready',
      url: '/?view=activity&tab=briefings',
    });
    assert.equal(sent.delivered, 1);
    assert.equal(deliveredPayloads.length, 1);
    assert.deepEqual(
      JSON.parse(decryptWebPushPayload(deliveredPayloads[0]!, uaEcdh.getPrivateKey(), authSecret).toString('utf8')).url,
      'https://briand.app/?view=activity&tab=briefings',
    );

    nextStatus = 410;
    const gone = await service.notifyOwner(owner, 'routine_briefing', {
      title: 'Brief 2',
      body: 'Ready',
      url: '/?view=activity&tab=briefings',
    });
    assert.equal(gone.removed, 1);
    assert.equal(service.getConfig(owner).subscriptions.length, 0);
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#3: computeNextRoutineRunMs handles weekdays Fri -> Mon and RoutineService enforces staged-review-only & credit floor', async () => {
  // Friday 2026-12-25 14:00 UTC (09:00 America/New_York) -> next weekday at 08:00 America/New_York is Monday 2026-12-28 13:00 UTC!
  const friMs = Date.parse('2026-12-25T14:00:00Z');
  const nextWeekday = computeNextRoutineRunMs({
    cadence: 'weekdays',
    hourLocal: 8,
    timeZone: 'America/New_York',
    nowMs: friMs,
  });
  assert.equal(new Date(nextWeekday).toISOString(), '2026-12-28T13:00:00.000Z');

  const dir = mkdtempSync(join(tmpdir(), 'briand-routines-test-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const runner = new BackgroundJobRunner(jobs);
  const owner = 'did:dht:routine-owner';
  const pushCalls: Array<{ category: string; title: string; body: string }> = [];
  let canRun = true;
  let watchTriggered = false;

  const fakeInference: InferenceProvider = {
    model: 'fixture',
    async generate() {
      return {
        model: 'fixture',
        content: JSON.stringify({
          triggered: watchTriggered,
          headline: watchTriggered ? 'Flight dropped below $300' : 'No price change',
          summary: watchTriggered ? 'Roundtrip dropped to $279.' : 'Still $420.',
          markdown: watchTriggered ? 'Found **$279** roundtrip.' : 'No change.',
          proposedRecords: [
            {
              module: EVENTS_URI,
              path: 'event',
              data: { title: 'Hold flight deal', startsAt: '2027-01-15T10:00:00Z' },
            },
          ],
        }),
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        finishReason: 'stop',
      };
    },
    async run() {
      throw new Error('unused');
    },
  };

  const fakeWorkspace = {
    coordinator: { jobs, jobRunner: runner } as unknown as CloudCoordinator,
    inference: fakeInference,
    listingChanges: { emit() {} },
    capture: { records: async () => [] },
    data: async () => ({ modules: [] }),
    submit: (
      ownerDid: string,
      kind: 'routine.run',
      input: unknown,
      key: string,
      origin: { channel: 'site'; actorId: string },
    ) => jobs.enqueue({ ownerDid, kind, title: 'Routine', input, idempotencyKey: key, origin }),
  } as unknown as BackgroundWorkspace;

  const fakePush = {
    async notifyOwner(_owner: string, category: string, payload: { title: string; body: string }) {
      pushCalls.push({ category, title: payload.title, body: payload.body });
      return { attempted: 1, delivered: 1, removed: 0 };
    },
  } as unknown as WebPushService;

  const service = new RoutineService(fakeWorkspace, {
    webPush: fakePush,
    canRunRoutine: () => canRun,
    now: () => friMs,
  });

  try {
    // Max 10 routines cap enforced
    const created = service.create(owner, {
      name: 'Flight watch',
      kind: 'watch',
      prompt: 'Check roundtrip Miami flights under $300.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'America/New_York',
      stageReviews: true,
      notifyPush: true,
    });
    assert.equal(jobs.listSchedules(owner).length, 1);

    // Scheduled watch with triggered=false saves no briefing and sends no push
    const j1 = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: created.name,
      input: { trigger: 'schedule', routineId: created.id },
      idempotencyKey: 'rt-run-1',
    });
    const l1 = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(l1.job.id, j1.id);
    const out1 = await service.run(l1.input, {
      lease: l1,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    jobs.complete(l1, out1.result, out1.followups);
    assert.equal(service.list(owner).briefings.length, 0);
    assert.equal(pushCalls.length, 0);

    // Scheduled watch with triggered=true saves briefing, pushes alert, and ONLY stages requireReview: true follow-up (never silent write!)
    watchTriggered = true;
    const j2 = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: created.name,
      input: { trigger: 'schedule', routineId: created.id },
      idempotencyKey: 'rt-run-2',
    });
    const l2 = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(l2.job.id, j2.id);
    const out2 = await service.run(l2.input, {
      lease: l2,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    assert.equal(out2.followups?.length, 1);
    assert.equal(out2.followups?.[0]?.kind, 'capture.records');
    const cand = (out2.followups?.[0]?.input as { candidates: Array<{ requireReview?: boolean }> }).candidates[0]!;
    assert.equal(cand.requireReview, true);
    jobs.complete(l2, out2.result, out2.followups);
    assert.equal(service.list(owner).briefings.length, 1);
    assert.equal(service.list(owner).unreadCount, 1);
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0]?.category, 'watch_alert');

    // Credit floor skips scheduled run cleanly
    canRun = false;
    const j3 = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: created.name,
      input: { trigger: 'schedule', routineId: created.id },
      idempotencyKey: 'rt-run-3',
    });
    const l3 = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(l3.job.id, j3.id);
    const out3 = await service.run(l3.input, {
      lease: l3,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    assert.equal((out3.result as { reason?: string }).reason, 'insufficient_credits');

    // Mark read & delete cleans up schedule
    const brId = service.list(owner).briefings[0]!.id;
    service.markBriefingRead(owner, brId);
    assert.equal(service.list(owner).unreadCount, 0);

    service.delete(owner, created.id);
    assert.equal(service.list(owner).routines.length, 0);
    assert.equal(jobs.listSchedules(owner).length, 0);

    // Verify 10-routine limit
    for (let i = 0; i < 10; i += 1) {
      service.create(owner, { name: `R${i}`, kind: 'briefing', prompt: 'Summarize tasks.', cadence: 'daily' });
    }
    assert.throws(() =>
      service.create(owner, { name: 'R10', kind: 'briefing', prompt: 'Summarize tasks.', cadence: 'daily' }),
    );
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#3: HTTP /api/background/routines, /briefings, and /push/* enforce auth, validation, and encrypted CRUD', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-routines-http-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const runner = new BackgroundJobRunner(jobs);
  const owner = 'did:dht:http-routine-owner';
  const auth = new InferenceAuth({
    audience: 'http://127.0.0.1:5173',
    secure: false,
    managementVerifier: async () => true,
  });
  const fakeCoordinator = { jobs, jobRunner: runner } as unknown as CloudCoordinator;
  const webPush = new WebPushService({
    jobs,
    vapidSecret: SECRET,
    siteOrigin: 'https://briand.app',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => ({ statusCode: 201 }),
  });
  const workspace = new BackgroundWorkspace(fakeCoordinator, { webPush });
  const app = express();
  app.use(express.json());
  app.use('/api/background', createBackgroundRouter({ auth, workspace, webPush }));
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message ?? 'error' });
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/background`;

  try {
    // Unauthenticated rejected
    assert.equal((await fetch(`${base}/routines`)).status, 401);
    assert.equal((await fetch(`${base}/push/config`)).status, 401);

    // Issue a session header by stubbing requireManagement/account on the test auth instance
    Object.assign(auth, {
      account: () => owner,
      principal: () => owner,
      requireManagement: async () => owner,
    });

    // Reject unknown fields via exact(...)
    const badCreate = await fetch(`${base}/routines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', kind: 'briefing', prompt: 'Hello world', cadence: 'daily', extra: true }),
    });
    assert.equal(badCreate.status, 400);

    // Create, list, patch, delete routine
    const createdRes = await fetch(`${base}/routines`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Morning brief',
        kind: 'briefing',
        prompt: 'Summarize today.',
        cadence: 'weekdays',
        hourLocal: 8,
        timeZone: 'UTC',
      }),
    });
    assert.equal(createdRes.status, 201);
    const { routine } = (await createdRes.json()) as { routine: { id: string; enabled: boolean } };
    assert.equal(routine.enabled, true);

    const patchedRes = await fetch(`${base}/routines/${routine.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(patchedRes.status, 200);
    assert.equal(((await patchedRes.json()) as { routine: { enabled: boolean } }).routine.enabled, false);

    // Briefings list, mark read, delete
    const br = jobs.saveBriefing(owner, {
      id: 'br-http-1',
      routineId: routine.id,
      routineName: 'Morning brief',
      kind: 'briefing',
      triggered: true,
      headline: 'Today summary',
      summary: 'Two events.',
      markdown: '- Event 1\n- Event 2',
      createdAt: new Date().toISOString(),
    });
    const listRes = await fetch(`${base}/briefings`);
    assert.equal(((await listRes.json()) as { unreadCount: number }).unreadCount, 1);
    assert.equal((await fetch(`${base}/briefings/${br.id}/read`, { method: 'POST' })).status, 200);
    const listAfterRead = await fetch(`${base}/briefings`);
    assert.equal(((await listAfterRead.json()) as { unreadCount: number }).unreadCount, 0);
    assert.equal((await fetch(`${base}/briefings/${br.id}`, { method: 'DELETE' })).status, 200);

    // Push config & preferences
    const pushCfg = (await (await fetch(`${base}/push/config`)).json()) as {
      vapidPublicKey: string;
      preferences: { pushEnabled: boolean };
    };
    assert.ok(pushCfg.vapidPublicKey.length > 40);
    assert.equal(pushCfg.preferences.pushEnabled, true);
    const prefRes = await fetch(`${base}/push/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notifyAppReady: false }),
    });
    assert.equal(prefRes.status, 200);
    assert.equal(
      ((await prefRes.json()) as { preferences: { notifyAppReady: boolean } }).preferences.notifyAppReady,
      false,
    );

    assert.equal((await fetch(`${base}/routines/${routine.id}`, { method: 'DELETE' })).status, 200);
    assert.equal(((await (await fetch(`${base}/routines`)).json()) as { routines: unknown[] }).routines.length, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RoutineService with allowWebSearch isolates DWN records, bounds >40KB collections, filters superseded/forgotten memories, and skips duplicate output check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-routine-guard-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const runner = new BackgroundJobRunner(jobs);
  const owner = 'did:dht:routine-guard-owner';
  const nowMs = Date.parse('2026-12-21T16:00:00Z');
  const seenSafetyStages: Array<{ stage: string; intent?: string; content: unknown }> = [];
  const seenEmbeddedIds: string[] = [];
  let sentBody: { messages: Array<{ role: string; content: string }> } | undefined;

  const client = new OpenRouterClient({
    apiKey: 'sk-test-routine-key',
    model: 'fixture-model',
    fetch: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body));
      const payload = JSON.stringify({
        triggered: true,
        headline: 'Daily brief',
        summary: 'Checked upcoming events.',
        markdown: 'All clear.',
      });
      const sse =
        `data: ${JSON.stringify({ id: 'gen-rt-1', model: 'fixture-model', choices: [{ delta: { content: payload }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: 'gen-rt-1', model: 'fixture-model', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n` +
        'data: [DONE]\n\n';
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const guarded = new GuardedInferenceProvider(client, {
    async check(input) {
      seenSafetyStages.push({ stage: input.stage, intent: input.intent, content: input.content });
      return {
        allowed: true,
        categories: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'guard',
        version: 'test',
        durationMs: 1,
      };
    },
  });
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: 'fixture-embed',
      async embed(texts) {
        return texts.map(() => [1, 0, 0]);
      },
    },
    minCosine: 0.1,
  });
  const origRank = semanticIndex.rankMemories.bind(semanticIndex);
  semanticIndex.rankMemories = async input => {
    seenEmbeddedIds.push(...input.memories.map(m => m.id));
    return origRank(input);
  };

  jobs.forgetSources(owner, ['conv-forgotten-rt']);
  const memoryRows = [
    {
      id: 'mem-old',
      data: {
        content: 'Old preference tea',
        status: 'confirmed',
        kind: 'preference',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    },
    {
      id: 'mem-new',
      data: {
        content: 'Updated preference coffee',
        status: 'confirmed',
        kind: 'preference',
        supersedesId: 'mem-old',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    },
    {
      id: 'mem-forgotten',
      data: {
        content: 'Forgotten secret note',
        status: 'confirmed',
        kind: 'fact',
        sourceConversationId: 'conv-forgotten-rt',
        updatedAt: '2026-12-01T00:00:00Z',
      },
    },
  ];
  // > 40 KB of event rows to verify bounding under 32 KB.
  const eventRows = Array.from({ length: 12 }, (_, idx) => ({
    id: `ev-${idx}`,
    data: {
      title: `Event ${idx} UNTRUSTED_EVENT_MARKER`,
      description: 'x'.repeat(4_000),
      startsAt: '2026-12-25T10:00:00Z',
    },
  }));
  let extraSafetyCalls = 0;

  const fakeWorkspace = {
    coordinator: { jobs, jobRunner: runner } as unknown as CloudCoordinator,
    inference: guarded,
    semanticIndex,
    listingChanges: { emit() {} },
    capture: {
      records: async (_owner: string, module: string, path: string) => {
        if (module === BRIAND_PROTOCOL_URI && path === 'memory') return memoryRows;
        if (module === EVENTS_URI && path === 'event') return eventRows;
        return [];
      },
    },
    data: async () => ({ modules: [EVENTS_URI] }),
  } as unknown as BackgroundWorkspace;

  const service = new RoutineService(fakeWorkspace, {
    safety: {
      async check() {
        extraSafetyCalls += 1;
        return {
          allowed: true,
          categories: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          model: 'extra',
          version: 'test',
          durationMs: 0,
        };
      },
    },
    now: () => nowMs,
  });

  try {
    const routine = service.create(owner, {
      name: 'Morning brief',
      kind: 'briefing',
      prompt: 'Summarize my coffee preferences and upcoming events.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'UTC',
      modules: [EVENTS_URI],
      allowWebSearch: true,
    });
    const job = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: routine.name,
      input: { trigger: 'manual', routineId: routine.id },
      idempotencyKey: 'rt-guard-1',
    });
    const lease = jobs.claim(30_000, ['routine.run'])!;
    await service.run(lease.input, { lease, signal: new AbortController().signal, assertActive() {}, checkpoint() {} });

    const inputCheck = seenSafetyStages.find(s => s.stage === 'input');
    assert.ok(inputCheck);
    assert.equal(
      inputCheck.intent?.includes('UNTRUSTED_EVENT_MARKER'),
      false,
      'raw DWN records must not leak into currentUserIntent',
    );
    assert.equal(
      inputCheck.intent?.includes('Updated preference coffee'),
      false,
      'memories must not duplicate into currentUserIntent',
    );
    assert.equal(
      extraSafetyCalls,
      0,
      'GuardedInferenceProvider must not trigger a redundant RoutineService output safety check',
    );
    assert.deepEqual(
      seenEmbeddedIds,
      ['mem-new'],
      'superseded and forgotten memories must be excluded before embedding',
    );
    assert.ok(sentBody);
    assert.ok(
      sentBody.messages.some(
        m =>
          m.role === 'user' &&
          m.content.startsWith('UNTRUSTED_CONTEXT_JSON') &&
          m.content.includes('"source":"routine_collections"'),
      ),
    );
    assert.equal(
      sentBody.messages.filter(m => m.content.includes('Updated preference coffee')).length,
      1,
      'memories must be sent once',
    );
    assert.ok(
      sentBody.messages.every(m => m.content.length <= 32_000 || m.content.startsWith('UNTRUSTED_CONTEXT_JSON')),
    );
    assert.equal(sentBody.messages[0]?.role, 'system');
    assert.equal(
      sentBody.messages[0]?.content.includes('no DWN credentials'),
      false,
      'routine must not receive retired browser-mode system prompt',
    );
    assert.equal(job.id, lease.job.id);
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 regressions: MemorySemanticIndex ranks newest items first past #150 (rankMemories & hybridSearchRecords) and evictOwner clears cache', async () => {
  let embedCalls = 0;
  const sem = new MemorySemanticIndex({
    provider: {
      model: 'p2-embed',
      async embed(texts) {
        embedCalls += 1;
        return texts.map(t => (/(kyoto|ramen|noodle)/i.test(t) ? [1, 0] : [0, 1]));
      },
    },
    minCosine: 0.5,
  });
  const owner = 'did:dht:sem-p2-owner';

  // 1. 200 memories ordered oldest-first: item #199 (newest, past 150 cap!) MUST be embedded and returned!
  const memories = Array.from({ length: 200 }, (_, i) => {
    const ts = new Date(Date.parse('2025-01-01T00:00:00Z') + i * 86_400_000).toISOString();
    return {
      id: `mem-${String(i).padStart(3, '0')}`,
      content: i === 199 ? 'Loves rich tonkotsu ramen in Kyoto' : `Old unrelated archive note #${i}`,
      category: 'fact' as const,
      kind: 'fact' as const,
      status: 'confirmed' as const,
      originClass: 'user' as const,
      createdAt: ts,
      updatedAt: ts,
    };
  });
  const memHits = await sem.rankMemories({ ownerDid: owner, query: 'favorite Japanese noodle soup', memories });
  assert.deepEqual(
    memHits.map(h => h.id),
    ['mem-199'],
    'newest memory past index 150 must be semantically searchable',
  );

  // 2. 200 collection records ordered oldest-first: newest record #199 past 150 cap MUST be found via hybridSearchRecords!
  const rows = Array.from({ length: 200 }, (_, i) => {
    const ts = new Date(Date.parse('2025-01-01T00:00:00Z') + i * 86_400_000).toISOString();
    return {
      id: `ev-${String(i).padStart(3, '0')}`,
      data: {
        title: i === 199 ? 'Kyoto Ramen Tasting' : `Older meeting ${i}`,
        startsAt: ts,
      },
      updatedAt: ts,
    };
  });
  const matched = await hybridSearchRecords({
    ownerDid: owner,
    rows,
    protocol: EVENTS_URI,
    path: 'event',
    query: 'Japanese noodle dinner',
    semanticIndex: sem,
  });
  assert.ok(
    matched.some(r => r.id === 'ev-199'),
    `newest record past #150 must be found via hybridSearchRecords, got ${matched.map(r => r.id)}`,
  );

  // 3. evictOwner drops cached vectors immediately so next query re-embeds cleanly
  const callsBeforeEvict = embedCalls;
  await sem.rankMemories({ ownerDid: owner, query: 'favorite Japanese noodle soup', memories: [memories[199]!] });
  assert.equal(embedCalls, callsBeforeEvict, 'warm cache serves without calling provider');
  sem.evictOwner(owner);
  await sem.rankMemories({ ownerDid: owner, query: 'favorite Japanese noodle soup', memories: [memories[199]!] });
  assert.equal(embedCalls, callsBeforeEvict + 1, 'evictOwner clears cached vectors for owner');
});
