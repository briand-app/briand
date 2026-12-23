import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DwnInterface } from '@enbox/agent';
import { parseHttpDwnRpcRequestBody } from '@enbox/dwn-clients';
import { createApp } from './app.js';
import { BriandBlindTokenVerifier, type BlindIssuerJwk } from './blind-token-verifier.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import { InferenceAuth } from './inference-auth.js';
import { normalizeUseBwrapOption } from './worker-sandbox.js';
import {
  StateSyncScheduler,
  StateSyncSupersededError,
  backupEncryptedStateDir,
  restoreEncryptedStateDir,
} from './cf-state-sync.js';
import { WorkerMachineRuntime, ensureSealedMachinePublicKeys } from './worker-machine-runtime.js';
import { PublicDwnRpcClient } from './dwn-rpc-client.js';
import { BackgroundDwnError, BackgroundDwnStore } from './background-dwn-store.js';
import { CaptureService } from './capture/index.js';
import { CANONICAL_STOCKS_PROTOCOL_URI, createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';

const publicAddress = { address: '93.184.216.34', family: 4 as const };

test('normalizeUseBwrapOption allows unbwrapped app-builder in production while keeping gateway fail-closed', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevRole = process.env.ENBOX_RUNTIME_ROLE;
  try {
    process.env.NODE_ENV = 'production';
    process.env.ENBOX_RUNTIME_ROLE = 'app-builder';
    assert.equal(normalizeUseBwrapOption(false), false);
    assert.equal(normalizeUseBwrapOption('required'), 'required');

    process.env.ENBOX_RUNTIME_ROLE = 'gateway';
    assert.equal(normalizeUseBwrapOption(false), 'required');

    delete process.env.ENBOX_RUNTIME_ROLE;
    assert.equal(normalizeUseBwrapOption(false), 'required');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevRole === undefined) delete process.env.ENBOX_RUNTIME_ROLE;
    else process.env.ENBOX_RUNTIME_ROLE = prevRole;
  }
});

test('cf-state-sync snapshots live SQLite WAL writes off-thread and enforces ETag/If-Match fencing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'briand-wave2-sync-'));
  const srcDir = join(root, 'src');
  const dstDir = join(root, 'dst');
  const secretKey = randomBytes(32);
  const url = 'https://r2-sync.internal/snapshots/gateway';

  let remote: { body: Uint8Array; etag: string } | undefined;
  let version = 0;
  let putCalls = 0;

  const fetchImpl: typeof fetch = async (_input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET') {
      if (!remote) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(remote.body), {
        status: 200,
        headers: { ETag: remote.etag },
      });
    }
    if (method === 'PUT') {
      putCalls++;
      const headers = new Headers(init?.headers);
      const ifMatch = headers.get('if-match');
      if (remote && ifMatch && ifMatch !== remote.etag) {
        return new Response('Precondition Failed', { status: 412 });
      }
      const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
      version++;
      remote = { body: bytes, etag: `"v${version}"` };
      return new Response(null, { status: 200, headers: { ETag: remote.etag } });
    }
    return new Response(null, { status: 405 });
  };

  const { mkdir } = await import('node:fs/promises');
  await mkdir(srcDir, { recursive: true });
  const db = new DatabaseSync(join(srcDir, 'state.sqlite'));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);');
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('live-wal', 'persisted-across-vacuum');

  try {
    const firstBackup = await backupEncryptedStateDir({
      dir: srcDir,
      url,
      secretKey,
      context: 'gateway-wave2',
      fetchImpl,
    });
    assert.equal(firstBackup.backedUp, true);
    assert.equal(firstBackup.etag, '"v1"');

    db.close();

    const restored = await restoreEncryptedStateDir({
      dir: dstDir,
      url,
      secretKey,
      context: 'gateway-wave2',
      fetchImpl,
    });
    assert.equal(restored.restored, true);
    assert.equal(restored.etag, '"v1"');

    const restoredDb = new DatabaseSync(join(dstDir, 'state.sqlite'));
    try {
      const row = restoredDb.prepare('SELECT v FROM kv WHERE k = ?').get('live-wal') as { v: string } | undefined;
      assert.equal(row?.v, 'persisted-across-vacuum');
    } finally {
      restoredDb.close();
    }

    await assert.rejects(
      backupEncryptedStateDir({
        dir: srcDir,
        url,
        secretKey,
        context: 'gateway-wave2',
        expectedEtag: '"stale-etag"',
        fetchImpl,
      }),
      (err: unknown) =>
        err instanceof StateSyncSupersededError && err.status === 412 && err.code === 'STATE_SYNC_SUPERSEDED',
    );

    // Simulate another writer claiming the R2 lease while this scheduler holds "v1".
    remote = { ...remote!, etag: '"v2"' };
    const schedulerErrors: unknown[] = [];
    const scheduler = new StateSyncScheduler({
      dir: srcDir,
      url,
      secretKey,
      context: 'gateway-wave2',
      initialEtag: '"v1"',
      debounceMs: 15,
      fetchImpl,
      onError: error => schedulerErrors.push(error),
    });

    const putsBefore = putCalls;
    scheduler.markDirty();
    const deadline = Date.now() + 2000;
    while (schedulerErrors.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(schedulerErrors.length, 1);
    assert.ok(schedulerErrors[0] instanceof StateSyncSupersededError);
    assert.equal(putCalls, putsBefore + 1);

    // Once superseded, scheduler must stop itself and reject explicit flushes without overwriting newer state.
    await assert.rejects(scheduler.flushNow(), StateSyncSupersededError);
    assert.equal(putCalls, putsBefore + 1);
    scheduler.stop();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('WorkerMachineRuntime v2 sealed enclave keys survive machine replacement and bind to ownerDid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'briand-wave2-enclave-'));
  const dataDir = join(root, 'worker-volume');
  const prevSecret = process.env.ENBOX_MACHINE_VOLUME_SECRET;
  delete process.env.ENBOX_MACHINE_VOLUME_SECRET;

  const ownerDid = 'did:example:wave2-enclave-owner';
  let runtime2: WorkerMachineRuntime | undefined;
  let wrongOwner: WorkerMachineRuntime | undefined;

  try {
    const keys1 = await ensureSealedMachinePublicKeys(dataDir, ownerDid, 'mach-1');
    runtime2 = new WorkerMachineRuntime({
      ownerDid,
      machineId: 'mach-2',
      dataDir,
      useBwrap: false,
    });
    const keys2 = await runtime2.getPublicKeys();
    assert.deepEqual(keys2.enclavePublicKeyJwk, keys1.enclavePublicKeyJwk);
    assert.deepEqual(keys2.coordinatorPublicKeyJwk, keys1.coordinatorPublicKeyJwk);

    wrongOwner = new WorkerMachineRuntime({
      ownerDid: 'did:example:different-owner',
      machineId: 'mach-2',
      dataDir,
      useBwrap: false,
    });
    await assert.rejects(wrongOwner.getPublicKeys());
  } finally {
    await runtime2?.close();
    await wrongOwner?.close();
    if (prevSecret !== undefined) process.env.ENBOX_MACHINE_VOLUME_SECRET = prevSecret;
    await rm(root, { recursive: true, force: true });
  }
});

test('PublicDwnRpcClient buffers replayable ReadableStream payloads <= 4 MiB across 429/503 retries and fails fast on 507', async () => {
  let attempts = 0;
  const rpc = new PublicDwnRpcClient({
    allowLoopback: true,
    sockets: false,
    dnsLookup: async () => [publicAddress],
    transport: async (_url, _address, init) => {
      attempts++;
      const parsed = await parseHttpDwnRpcRequestBody(new Response(init.body).body!);
      const bodyText = parsed.dataStream ? await new Response(parsed.dataStream).text() : '';
      assert.equal(bodyText, 'stream-chunk-one-stream-chunk-two');
      if (attempts === 1) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      }
      if (attempts === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return Response.json({
        id: parsed.jsonRpcRequest.id,
        result: { reply: { status: { code: 202, detail: 'Accepted' } } },
      });
    },
  });

  let storageFullAttempts = 0;
  const fullRpc = new PublicDwnRpcClient({
    allowLoopback: true,
    sockets: false,
    dnsLookup: async () => [publicAddress],
    transport: async () => {
      storageFullAttempts++;
      return new Response('Insufficient Storage', { status: 507 });
    },
  });

  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('stream-chunk-one-'));
        controller.enqueue(new TextEncoder().encode('stream-chunk-two'));
        controller.close();
      },
    });
    const reply = await rpc.sendDwnRequest({
      dwnUrl: 'https://dwn-retry.example/dwn',
      targetDid: 'did:example:owner',
      message: { descriptor: { interface: 'Records', method: 'Write' } },
      data: stream,
    });
    assert.equal(attempts, 3);
    assert.equal(reply.status.code, 202);

    await assert.rejects(
      fullRpc.sendDwnRequest({
        dwnUrl: 'https://dwn-full.example/dwn',
        targetDid: 'did:example:owner',
        message: { descriptor: { interface: 'Records', method: 'Write' } },
      }),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 507,
    );
    assert.equal(storageFullAttempts, 1);
  } finally {
    await rpc.close();
    await fullRpc.close();
  }
});

test('BackgroundDwnStore maps 413/507 to BackgroundDwnError and recovers stale prepared outbox rows across delegate rotation', async () => {
  const f = await createBackgroundDwnHarness();
  let forcedStatus: 413 | 507 | undefined;
  const wrapAcquire = async (_op?: unknown, verify = false) => {
    const session = await f.acquire();
    if (!forcedStatus || verify) return session;
    const enbox = new Proxy(session.enbox, {
      get(target, key) {
        if (key === 'agent') {
          const agent = Reflect.get(target, key) as typeof session.enbox.agent;
          return new Proxy(agent, {
            get(agentTarget, agentKey) {
              if (agentKey === 'sendDwnRequest') {
                return async (req: Parameters<typeof agent.sendDwnRequest>[0]) => {
                  const rawMessage =
                    'rawMessage' in req
                      ? (req.rawMessage as { descriptor?: { modulePath?: unknown } } | undefined)
                      : undefined;
                  const modulePath = String(rawMessage?.descriptor?.modulePath ?? '');
                  if (forcedStatus && req.messageType === DwnInterface.RecordsWrite && !modulePath.startsWith('$')) {
                    const statusToReturn = forcedStatus;
                    forcedStatus = undefined;
                    if (statusToReturn === 507) {
                      throw Object.assign(new Error('DWN storage quota exceeded.'), { status: 507 });
                    }
                    return { reply: { status: { code: statusToReturn, detail: `HTTP ${statusToReturn}` } } };
                  }
                  return agent.sendDwnRequest(req);
                };
              }
              const member = Reflect.get(agentTarget, agentKey);
              return typeof member === 'function' ? member.bind(agentTarget) : member;
            },
          });
        }
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { ...session, enbox };
  };

  const outboxPath = join(f.dir, 'wave2-outbox.sqlite');
  const store = new BackgroundDwnStore({
    ownerDid: f.owner.did.uri,
    path: outboxPath,
    acquire: wrapAcquire,
    resolveBundle: async () => f.stockBundle,
  });

  try {
    forcedStatus = 413;
    await assert.rejects(
      store.execute({
        operation: 'commit',
        module: CANONICAL_STOCKS_PROTOCOL_URI,
        path: 'watchlist',
        operationId: 'wave2:err:413',
        data: { name: 'BIG' },
      }),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_PAYLOAD_TOO_LARGE' && err.status === 413,
    );

    forcedStatus = 507;
    await assert.rejects(
      store.execute({
        operation: 'commit',
        module: CANONICAL_STOCKS_PROTOCOL_URI,
        path: 'watchlist',
        operationId: 'wave2:err:507',
        data: { name: 'FULL' },
      }),
      (err: unknown) => err instanceof BackgroundDwnError && err.code === 'DWN_STORAGE_FULL' && err.status === 507,
    );

    const oldDelegateDid = f.sessionPayload.delegatePortableDid.uri;
    const op = {
      operation: 'commit' as const,
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      operationId: 'wave2:stale-delegate:1',
      data: { name: 'RECOVERED' },
    };

    f.loseNextWriteBeforeAdmission();
    await assert.rejects(store.execute(op));

    const inspectDb = new DatabaseSync(outboxPath);
    try {
      const row = inspectDb
        .prepare('SELECT state, delegate_did FROM background_dwn_outbox WHERE operation_id = ?')
        .get(op.operationId) as { state: string; delegate_did: string | null } | undefined;
      assert.equal(row?.state, 'prepared');
      assert.equal(row?.delegate_did, oldDelegateDid);
    } finally {
      inspectDb.close();
    }

    await f.renew();
    assert.notEqual(f.sessionPayload.delegatePortableDid.uri, oldDelegateDid);

    const receipt = await store.execute(op);
    assert.equal(receipt.committed, true);
    const listed = await store.execute({
      operation: 'query',
      module: CANONICAL_STOCKS_PROTOCOL_URI,
      path: 'watchlist',
    });
    assert.equal(listed.records?.length, 1);
    assert.deepEqual(listed.records?.[0].data, op.data);
  } finally {
    store.close();
    await f.close();
  }
});

test('CaptureService.listed tolerates 2000-record truncation and invalidateListing evicts owner cache', async () => {
  let queryCalls = 0;
  const capture = new CaptureService({
    data: async (_owner, request) => {
      assert.equal(request.operation, 'query');
      queryCalls++;
      return {
        records: Array.from({ length: 2000 }, (_, i) => ({
          id: `rev-${i}`,
          recordId: `rev-${i}`,
          module: WORKSPACE_PROTOCOL_URI,
          path: 'review',
          dataCid: `cid-${i}`,
          data: { id: `rev-${i}`, status: 'pending' },
          createdAt: '2026-11-24T00:00:00.000Z',
          updatedAt: '2026-11-24T00:00:00.000Z',
        })),
        truncated: true,
      };
    },
  });

  const owner = 'did:example:capture-owner';
  const first = await capture.listed(owner, WORKSPACE_PROTOCOL_URI, 'review');
  assert.equal(first.length, 2000);
  assert.equal(queryCalls, 1);

  const second = await capture.listed(owner, WORKSPACE_PROTOCOL_URI, 'review');
  assert.equal(second.length, 2000);
  assert.equal(queryCalls, 1);

  capture.invalidateListing(owner);
  const third = await capture.listed(owner, WORKSPACE_PROTOCOL_URI, 'review');
  assert.equal(third.length, 2000);
  assert.equal(queryCalls, 2);
});

test('POST /api/entitlements/redeem awaits onStateFlush before responding', async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { n: string; e: string };
  const kid = 'briand:llm-usd1:2026-Q4';
  const redeemBefore = new Date(Date.now() + 86_400_000).toISOString();
  const jwk: BlindIssuerJwk = {
    kty: 'RSA',
    n: pubJwk.n,
    e: pubJwk.e,
    alg: 'PS384',
    use: 'sig',
    kid,
    aud: 'briand',
    unit: 'llm-usd1',
    epoch: '2026-Q4',
    notAfter: redeemBefore,
    redeemBefore,
    active: true,
  };
  const msgBytes = randomBytes(64);
  const sigBuf = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 48 },
    pair.privateKey,
    new Uint8Array(msgBytes).buffer,
  );
  const signedToken = {
    kid,
    msg: msgBytes.toString('base64url'),
    sig: Buffer.from(sigBuf).toString('base64url'),
  };

  let flushStarted = false;
  let flushCompleted = false;
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  const auth = new InferenceAuth({
    audience: 'https://briand.pages.dev',
    secure: false,
    managementVerifier: async () => true,
  });
  const app = createApp({
    auth,
    origin: 'https://briand.pages.dev',
    entitlementLedger,
    blindTokenVerifier: new BriandBlindTokenVerifier({ staticKeys: [jwk] }),
    onStateFlush: async () => {
      flushStarted = true;
      await new Promise(resolve => setTimeout(resolve, 35));
      flushCompleted = true;
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const keys = generateKeyPairSync('ed25519');
    const publicJwk = keys.publicKey.export({ format: 'jwk' });
    const did = 'did:jwk:' + Buffer.from(JSON.stringify(publicJwk)).toString('base64url');
    const challengeRes = await fetch(`${baseUrl}/api/auth/challenge`, {
      method: 'POST',
      headers: { origin: 'https://briand.pages.dev', 'content-type': 'application/json' },
      body: '{}',
    });
    const challenge = await challengeRes.json();
    const association = await syntheticAccountGrant(did, { management: true });
    const proof = await syntheticAccountProof(challenge, did, association, async data =>
      sign(null, data, keys.privateKey),
    );
    const sessRes = await fetch(`${baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { origin: 'https://briand.pages.dev', 'content-type': 'application/json' },
      body: JSON.stringify(proof),
    });
    const sessBody = (await sessRes.json()) as { token: string };

    const redeemRes = await fetch(`${baseUrl}/api/entitlements/redeem`, {
      method: 'POST',
      headers: {
        origin: 'https://briand.pages.dev',
        'content-type': 'application/json',
        authorization: `Bearer ${sessBody.token}`,
      },
      body: JSON.stringify({ blindTokens: [signedToken] }),
    });
    assert.equal(redeemRes.status, 200);
    assert.equal(flushStarted, true);
    assert.equal(flushCompleted, true, 'onStateFlush must finish before /api/entitlements/redeem responds');
    const redeemBody = (await redeemRes.json()) as { redeemed: { addedLlmMicros: number } };
    assert.equal(redeemBody.redeemed.addedLlmMicros, 1_000_000);
  } finally {
    app.locals.closeInference();
    entitlementLedger.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
