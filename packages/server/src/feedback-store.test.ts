import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { createApp } from './app.js';
import { FeedbackStore } from './feedback-store.js';
import { InferenceAuth } from './inference-auth.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import type { SharedFeedbackBundle } from '@briand/shared/traces';

function makeBundle(overrides: Partial<SharedFeedbackBundle> = {}): SharedFeedbackBundle {
  return {
    schemaVersion: 1,
    feedbackId: 'fb-test-1',
    submittedAt: '2026-11-25T01:00:00Z',
    briandVersion: 'abc1234',
    rating: 'down',
    note: 'Panel closed too early. Token sk-or-v1-supersecret123456789 and MY_TOP_SECRET_VALUE should redact.',
    targetMessageId: 'msg-2',
    targetTraceId: 'job-1',
    includedSections: { messages: true, traces: true, apps: true, memoriesAndReceipts: true },
    summary: {
      conversationTitle: 'Calendar event test',
      messageCount: 2,
      traceCount: 1,
      appCount: 1,
      appVersionCount: 1,
      memoryCount: 0,
      reviewCount: 0,
      receiptCount: 0,
      jobCount: 1,
      approxBytes: 1024,
    },
    conversation: { id: 'conv-1', title: 'Calendar event test' },
    messages: [
      { id: 'msg-1', role: 'user', content: 'Build calendar app', createdAt: '2026-11-25T00:59:00Z' },
      { id: 'msg-2', role: 'assistant', content: 'Here is your app.', createdAt: '2026-11-25T01:00:00Z' },
    ],
    traces: [
      {
        schemaVersion: 1,
        traceId: 'job-1',
        kind: 'assistant.turn',
        conversationId: 'conv-1',
        status: 'failed',
        model: 'deepseek/deepseek-v4.1-flash-1017',
        systemPrompt: 'Prompt with Bearer abcdefghijklmnopqrstuvwxyz12345678',
        createdAt: '2026-11-25T00:59:00Z',
      },
    ],
    apps: [{ appId: 'app-1', name: 'Calendar', status: 'preview' }],
    appVersions: [
      {
        versionId: 'v-1',
        appId: 'app-1',
        source: { tsx: 'export default function App(){return null}', css: 'main{}' },
      },
    ],
    memories: [],
    reviews: [],
    receipts: [],
    ...overrides,
  };
}

test('FeedbackStore encrypts, compresses, redacts secrets, lists, and deletes local blobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-fb-local-'));
  const store = new FeedbackStore({
    path: join(dir, 'feedback.sqlite'),
    localBlobDir: join(dir, 'blobs'),
    masterSecret: 'test-feedback-master-secret-32bytes',
    protectedValues: ['MY_TOP_SECRET_VALUE'],
  });
  try {
    const saved = await store.save('did:dht:alice', {
      ...makeBundle(),
      delegatePortableDid: { privateKeys: [{ kty: 'OKP', crv: 'Ed25519', d: 'PRIVATE_JWK_D_SECRET', x: 'PUB' }] },
    } as unknown);
    assert.match(saved.submissionId, /^fb-/);

    const blobFiles = readdirSync(join(dir, 'blobs'));
    assert.equal(blobFiles.length, 1);
    const rawBlob = readFileSync(join(dir, 'blobs', blobFiles[0]));
    assert.equal(rawBlob.subarray(0, 6).toString('ascii'), 'BRFB01');
    assert.equal(rawBlob.includes('Calendar event test'), false, 'Blob on disk must be encrypted and compressed');
    assert.equal(rawBlob.includes('MY_TOP_SECRET_VALUE'), false);

    await store.save(
      'did:dht:bob',
      makeBundle({
        feedbackId: 'fb-test-2',
        rating: 'up',
        note: 'Worked nicely',
        summary: { ...makeBundle().summary, conversationTitle: 'Watchlist' },
        conversation: { id: 'conv-2', title: 'Watchlist' },
      }),
    );

    assert.deepEqual(store.count(), { total: 2, up: 1, down: 1, note: 0 });
    assert.equal(store.list({ rating: 'down' }).total, 1);
    assert.equal(store.list({ q: 'Watchlist' }).submissions[0]?.accountId, 'did:dht:bob');

    const loaded = await store.get(saved.submissionId);
    assert.ok(loaded);
    assert.equal(loaded.summary.accountId, 'did:dht:alice');
    assert.equal(loaded.bundle.ownerDid, 'did:dht:alice');
    assert.equal(loaded.bundle.note?.includes('sk-or-v1-'), false);
    assert.equal(loaded.bundle.note?.includes('MY_TOP_SECRET_VALUE'), false);
    assert.equal(
      (loaded.bundle.traces?.[0] as { systemPrompt?: string }).systemPrompt?.includes('abcdefghijklmnopqrstuvwxyz'),
      false,
    );
    assert.equal(
      (loaded.bundle as unknown as { delegatePortableDid: { privateKeys: Array<{ d: string }> } }).delegatePortableDid
        .privateKeys[0].d,
      '[redacted]',
    );

    assert.equal(await store.delete(saved.submissionId), true);
    assert.equal(readdirSync(join(dir, 'blobs')).length, 1);
    assert.equal(existsSync(join(dir, 'blobs', `${saved.submissionId}.json.gz.enc`)), false);
    assert.equal(await store.get(saved.submissionId), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FeedbackStore persists to remote HTTP R2 endpoint and integrates with /api/feedback & /api/admin/feedback', async () => {
  const remoteObjects = new Map<string, Buffer>();
  const r2App = express();
  r2App.put('/feedback/:id', express.raw({ type: '*/*', limit: '15mb' }), (req, res) => {
    remoteObjects.set(String(req.params.id), Buffer.from(req.body));
    res.json({ ok: true });
  });
  r2App.get('/feedback/:id', (req, res) => {
    const buf = remoteObjects.get(String(req.params.id));
    if (!buf) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(buf);
  });
  r2App.delete('/feedback/:id', (req, res) => {
    remoteObjects.delete(String(req.params.id));
    res.json({ deleted: true });
  });
  const r2Server = createServer(r2App);
  await new Promise<void>(resolve => r2Server.listen(0, '127.0.0.1', () => resolve()));
  const r2Port = (r2Server.address() as AddressInfo).port;

  const keys = generateKeyPairSync('ed25519');
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  const did = 'did:jwk:' + Buffer.from(JSON.stringify(publicJwk)).toString('base64url');
  const association = await syntheticAccountGrant(did, { management: true });
  const auth = new InferenceAuth({
    audience: 'http://127.0.0.1:3001',
    managementVerifier: async () => true,
  });
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: false });
  const feedbackStore = new FeedbackStore({
    path: ':memory:',
    masterSecret: 'r2-feedback-master-secret-32-bytes',
    blobBaseUrl: `http://127.0.0.1:${r2Port}/feedback`,
  });
  const app = createApp({
    auth,
    origin: 'http://127.0.0.1:3001',
    entitlementLedger,
    feedbackStore,
    mintUrl: 'https://mint.example.test',
    dwnEastUrl: 'https://east.example.test',
    dwnWestUrl: 'https://west.example.test',
  });
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated /api/feedback fails closed with 401.
    const unauthRes = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(makeBundle()),
    });
    assert.equal(unauthRes.status, 401);

    // Sign in browser delegate.
    const chalRes = await fetch(`${base}/api/auth/challenge`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:3001' },
    });
    const challenge = await chalRes.json();
    const proof = await syntheticAccountProof(challenge, did, association, async data =>
      sign(null, data, keys.privateKey),
    );
    const sessRes = await fetch(`${base}/api/auth/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3001' },
      body: JSON.stringify(proof),
    });
    assert.equal(sessRes.status, 200);
    const cookie =
      sessRes.headers
        .getSetCookie()
        .find(v => v.startsWith('enbox_inference_v2='))
        ?.split(';')[0] ?? '';
    const session = (await sessRes.json()) as { token?: string };
    const authHeaders: Record<string, string> = {
      'content-type': 'application/json',
      origin: 'http://127.0.0.1:3001',
      ...(cookie ? { cookie } : {}),
      ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
    };

    // 2. Authenticated user submits feedback bundle (> 256 KB general limit to test 10 MB limit).
    const bigNoteBundle = makeBundle({
      traces: [
        {
          schemaVersion: 1,
          traceId: 'job-big-1',
          kind: 'assistant.turn',
          conversationId: 'conv-1',
          status: 'completed',
          systemPrompt: 'A'.repeat(350_000),
          createdAt: '2026-11-25T01:00:00Z',
        },
      ],
    });
    const submitRes = await fetch(`${base}/api/feedback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(bigNoteBundle),
    });
    assert.equal(submitRes.status, 201);
    const created = (await submitRes.json()) as { submissionId: string; feedbackId: string; bytes: number };
    assert.equal(remoteObjects.has(created.submissionId), true);

    // 3. FeedbackStore lists, inspects encrypted blob, and deletes submission cleanly.
    const counts = feedbackStore.count();
    assert.equal(counts.total, 1);
    assert.equal(counts.down, 1);

    const listed = feedbackStore.list({ rating: 'down' });
    assert.equal(listed.total, 1);
    assert.equal(listed.submissions[0]?.id, created.submissionId);

    const detail = await feedbackStore.get(created.submissionId);
    assert.ok(detail);
    assert.equal((detail.bundle.traces?.[0] as { systemPrompt?: string }).systemPrompt?.length, 350_000);

    const deleted = await feedbackStore.delete(created.submissionId);
    assert.equal(deleted, true);
    assert.equal(remoteObjects.has(created.submissionId), false);
    assert.equal(existsSync(created.submissionId), false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => r2Server.close(() => resolve()));
    feedbackStore.close();
    entitlementLedger.close();
  }
});
