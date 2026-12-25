import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  backupEncryptedStateDir,
  restoreEncryptedStateDir,
  StateSyncScheduler,
  StateSyncSupersededError,
} from './cf-state-sync.js';

describe('cf-state-sync encrypted R2 snapshots', () => {
  it('handles 404 cold boots cleanly and restores consistent live-WAL SQLite + secret files', async () => {
    const srcDir = await mkdtemp(join(tmpdir(), 'briand-sync-src-'));
    const dstDir = await mkdtemp(join(tmpdir(), 'briand-sync-dst-'));
    let snapshot: Uint8Array | undefined;
    let putCount = 0;
    const url = 'http://state.briand.internal/snapshot';
    const secretKey = 'test-master-secret-at-least-32-bytes-long!';
    const context = 'briand-test-state-v1';

    const mockFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        if (!snapshot) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(snapshot), { status: 200, headers: { ETag: `"v${putCount}"` } });
      }
      if (method === 'PUT') {
        const ifMatch = new Headers(init?.headers).get('if-match');
        if (snapshot && ifMatch && ifMatch !== `"v${putCount}"`) {
          return new Response('Precondition Failed', { status: 412 });
        }
        putCount += 1;
        snapshot = new Uint8Array(init?.body as Uint8Array);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ETag: `"v${putCount}"` } });
      }
      return new Response(null, { status: 405 });
    };

    try {
      // Cold boot -> 404 -> no error
      const cold = await restoreEncryptedStateDir({ dir: dstDir, url, secretKey, context, fetchImpl: mockFetch });
      assert.deepEqual(cold, { restored: false, bytes: 0 });

      // Live WAL SQLite DB + uncheckpointed writes + non-SQLite key file
      const dbPath = join(srcDir, 'usage.sqlite');
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT);');
      db.prepare('INSERT INTO items(id, val) VALUES (?, ?)').run(1, 'hello-wal');

      mkdirSync(join(srcDir, 'lots'), { recursive: true });
      writeFileSync(join(srcDir, 'lots', 'scratch.txt'), 'ephemeral');
      writeFileSync(join(srcDir, 'enclave-keys.sealed.json'), JSON.stringify({ v: 1, key: 'sealed' }));

      const up = await backupEncryptedStateDir({ dir: srcDir, url, secretKey, context, fetchImpl: mockFetch });
      assert.equal(up.backedUp, true);
      assert.ok(up.bytes > 0);
      assert.ok(snapshot);
      // Plaintext markers must never appear in encrypted snapshot
      assert.equal(Buffer.from(snapshot).includes('hello-wal'), false);
      assert.equal(Buffer.from(snapshot).includes('SQLite format'), false);

      db.close();

      // Wrong secret fails closed
      await assert.rejects(
        restoreEncryptedStateDir({ dir: dstDir, url, secretKey: 'wrong-secret', context, fetchImpl: mockFetch }),
      );

      // Corrupt ciphertext fails closed
      const corrupted = new Uint8Array(snapshot);
      corrupted[corrupted.length - 1] ^= 0xff;
      await assert.rejects(
        restoreEncryptedStateDir({
          dir: dstDir,
          url,
          secretKey,
          context,
          fetchImpl: async () => new Response(corrupted, { status: 200 }),
        }),
      );

      // Seed conflicting stale WAL/SHM in dstDir; restore must purge them so clean snapshot data is read.
      const stale = new DatabaseSync(join(dstDir, 'usage.sqlite'));
      stale.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES(1,'stale');",
      );
      const [walPath, shmPath] = [join(dstDir, 'usage.sqlite-wal'), join(dstDir, 'usage.sqlite-shm')];
      const [wal, shm] = [walPath, shmPath].map(p => (existsSync(p) ? readFileSync(p) : Buffer.from('stale')));
      stale.close();
      writeFileSync(walPath, wal);
      writeFileSync(shmPath, shm);

      // Valid restore recovers exact SQLite WAL data + key file, purges stale WAL/SHM, skips ephemeral lots/
      const restored = await restoreEncryptedStateDir({ dir: dstDir, url, secretKey, context, fetchImpl: mockFetch });
      assert.ok(restored.restored && !existsSync(walPath) && !existsSync(shmPath));
      const restoredDb = new DatabaseSync(join(dstDir, 'usage.sqlite'));
      const row = restoredDb.prepare('SELECT val FROM items WHERE id = 1').get() as { val: string } | undefined;
      restoredDb.close();
      assert.equal(row?.val, 'hello-wal');
      assert.equal(JSON.parse(readFileSync(join(dstDir, 'enclave-keys.sealed.json'), 'utf8')).key, 'sealed');
      assert.equal(existsSync(join(dstDir, 'lots', 'scratch.txt')), false);

      // Direct backup with a stale expectedEtag rejects with StateSyncSupersededError (412)
      await assert.rejects(
        backupEncryptedStateDir({
          dir: srcDir,
          url,
          secretKey,
          context,
          expectedEtag: '"stale-etag"',
          fetchImpl: mockFetch,
        }),
        (err: unknown) =>
          err instanceof StateSyncSupersededError && err.status === 412 && err.code === 'STATE_SYNC_SUPERSEDED',
      );

      // feedback-blobs writes are ignored by dirFingerprint, and skipIfUnchanged skips redundant flushes.
      const sOpts = { dir: dstDir, url, secretKey, context, initialEtag: restored.etag, fetchImpl: mockFetch };
      const sched = new StateSyncScheduler(sOpts);
      try {
        mkdirSync(join(dstDir, 'feedback-blobs'), { recursive: true });
        writeFileSync(join(dstDir, 'feedback-blobs', 'shot.png'), 'ephemeral');
        await sched.flushNow({ skipIfUnchanged: true });
        assert.equal(putCount, 1);
        writeFileSync(join(dstDir, 'durable.json'), '{"changed":true}');
        await sched.flushNow({ skipIfUnchanged: true });
        await sched.flushNow({ skipIfUnchanged: true });
        assert.equal(putCount, 2);
      } finally {
        sched.stop();
      }
    } finally {
      await rm(srcDir, { recursive: true, force: true });
      await rm(dstDir, { recursive: true, force: true });
    }
  });

  it('coalesces debounced dirty triggers and flushes synchronously on flushNow', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-sync-sched-'));
    let puts = 0;
    const scheduler = new StateSyncScheduler({
      dir,
      url: 'http://state.briand.internal/snapshot',
      secretKey: 'scheduler-secret-key-32-bytes-minimum!!',
      context: 'sched-test',
      debounceMs: 60,
      pollIntervalMs: 5000,
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') puts += 1;
        return new Response('ok', { status: 200 });
      },
    });
    try {
      writeFileSync(join(dir, 'state.json'), '{"v":1}');
      scheduler.start();
      scheduler.markDirty();
      scheduler.markDirty();
      scheduler.markDirty();
      const deadline = performance.now() + 2_000;
      while (puts < 1 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      // Give one extra debounce window to ensure coalesced markDirty calls did not emit a second PUT.
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(puts, 1);

      writeFileSync(join(dir, 'state.json'), '{"v":2}');
      scheduler.markDirty();
      await scheduler.flushNow();
      assert.equal(puts, 2);
    } finally {
      scheduler.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still flushes final snapshot in flushNow after stop() is called during shutdown while halting background timers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-sync-shutdown-'));
    let puts = 0;
    let lastEtag: string | undefined;
    const scheduler = new StateSyncScheduler({
      dir,
      url: 'http://state.briand.internal/snapshot',
      secretKey: 'shutdown-flush-secret-key-32-bytes-min!!',
      context: 'shutdown-test',
      debounceMs: 50,
      pollIntervalMs: 5000,
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          puts += 1;
          lastEtag = `"etag-${puts}"`;
          return new Response('ok', { status: 200, headers: { ETag: lastEtag } });
        }
        return new Response('ok', { status: 200 });
      },
    });
    try {
      const db = new DatabaseSync(join(dir, 'entitlements.sqlite'));
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT);');
      db.prepare('INSERT INTO items(id, val) VALUES (?, ?)').run(1, 'final-shutdown-state');
      db.close();
      scheduler.start();
      // Exact shutdown sequence in gateway-main.ts and worker-machine-main.ts: stop() timers before flushNow().
      scheduler.markDirty();
      scheduler.stop();
      await scheduler.flushNow();
      assert.equal(puts, 1);

      // Stopped scheduler must not enqueue new debounced writes after stop().
      scheduler.markDirty();
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(puts, 1);
    } finally {
      scheduler.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent flushNow calls without 412 self-fencing and re-enqueues mid-backup writes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-sync-concurrent-'));
    let currentEtag = '"etag-0"';
    let inFlightPuts = 0;
    let maxConcurrentPuts = 0;
    let putCount = 0;
    let midBackupMutated = false;
    const errors: unknown[] = [];

    const scheduler = new StateSyncScheduler({
      dir,
      url: 'http://state.briand.internal/snapshot',
      secretKey: 'concurrent-flush-secret-key-32-bytes-min!',
      context: 'concurrent-test',
      initialEtag: currentEtag,
      debounceMs: 50,
      pollIntervalMs: 5000,
      onError: err => errors.push(err),
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          inFlightPuts += 1;
          maxConcurrentPuts = Math.max(maxConcurrentPuts, inFlightPuts);
          const ifMatch = new Headers(init?.headers).get('if-match');
          await new Promise(resolve => setTimeout(resolve, 40));
          // Simulate a concurrent write on disk during the first PUT so mid-backup mutation is detected.
          if (!midBackupMutated && putCount === 0) {
            midBackupMutated = true;
            writeFileSync(join(dir, 'mid-backup.json'), '{"written":"during-put-1"}');
          }
          inFlightPuts -= 1;
          if (ifMatch !== currentEtag) {
            return new Response('Precondition Failed', { status: 412 });
          }
          putCount += 1;
          currentEtag = `"etag-${putCount}"`;
          return new Response('ok', { status: 200, headers: { ETag: currentEtag } });
        }
        return new Response('ok', { status: 200 });
      },
    });
    try {
      writeFileSync(join(dir, 'state.json'), '{"v":1}');
      // Fire 3 concurrent flushNow() calls at the same instant; none may overlap or hit 412.
      await Promise.all([scheduler.flushNow(), scheduler.flushNow(), scheduler.flushNow()]);
      assert.equal(maxConcurrentPuts, 1, 'R2 PUTs must never overlap');
      assert.equal(putCount, 3);
      assert.equal(errors.length, 0);

      // Now verify a single flushNow() that suffers a mid-backup mutation automatically re-enqueues a follow-up backup.
      midBackupMutated = false;
      const beforeSingle = putCount;
      let mutatedOnSingle = false;
      const origWrite = () => {
        if (!mutatedOnSingle) {
          mutatedOnSingle = true;
          writeFileSync(join(dir, 'late-write.json'), '{"v":999,"extra":"longer-content"}');
        }
      };
      // Trigger mutation right after starting a single flushNow().
      const p = scheduler.flushNow();
      setTimeout(origWrite, 15);
      await p;
      const deadline = performance.now() + 2_000;
      while (putCount < beforeSingle + 2 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.equal(maxConcurrentPuts, 1, 'follow-up backup must remain serialized');
      assert.ok(putCount >= beforeSingle + 2, 'mid-backup write must trigger a follow-up backup');
      assert.equal(errors.length, 0);
    } finally {
      scheduler.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects first, concurrent queued, and subsequent flushNow() calls with StateSyncSupersededError after HTTP 412 with only one upload attempt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-sync-superseded-'));
    let putCount = 0;
    let releasePut!: () => void;
    let markPutStarted!: () => void;
    const firstPutInFlight = new Promise<void>(resolve => {
      markPutStarted = resolve;
    });
    const allowPutToFinish = new Promise<void>(resolve => {
      releasePut = resolve;
    });
    const backgroundErrors: unknown[] = [];

    const scheduler = new StateSyncScheduler({
      dir,
      url: 'http://state.briand.internal/snapshot',
      secretKey: 'superseded-flush-secret-key-32-bytes-min!',
      context: 'superseded-test',
      initialEtag: '"stale-etag"',
      debounceMs: 50,
      pollIntervalMs: 200,
      onError: err => backgroundErrors.push(err),
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          putCount += 1;
          markPutStarted();
          await allowPutToFinish;
          return new Response('Precondition Failed', { status: 412 });
        }
        return new Response('ok', { status: 200 });
      },
    });
    try {
      writeFileSync(join(dir, 'state.json'), '{"v":1}');
      scheduler.start();

      // Start first flushNow() and queue a second concurrent flushNow() while the first PUT is in flight.
      const firstFlush = scheduler.flushNow();
      await firstPutInFlight;
      const queuedFlush = scheduler.flushNow();
      releasePut();

      const isSuperseded = (err: unknown) =>
        err instanceof StateSyncSupersededError && err.status === 412 && err.code === 'STATE_SYNC_SUPERSEDED';

      await assert.rejects(firstFlush, isSuperseded, 'first flushNow() must reject on HTTP 412');
      await assert.rejects(queuedFlush, isSuperseded, 'concurrent queued flushNow() must also reject after HTTP 412');

      // A subsequent retry flushNow() must also reject immediately without issuing another upload.
      await assert.rejects(
        scheduler.flushNow(),
        isSuperseded,
        'subsequent retry flushNow() must reject with StateSyncSupersededError',
      );
      assert.equal(putCount, 1, 'must perform only one upload attempt across all three flushNow() calls');

      // Background timers/debounced triggers must remain stopped and produce no extra PUTs or errors.
      writeFileSync(join(dir, 'state.json'), '{"v":2}');
      scheduler.markDirty();
      await new Promise(resolve => setTimeout(resolve, 260));
      assert.equal(putCount, 1, 'background polling and markDirty must remain stopped after 412');
      assert.equal(backgroundErrors.length, 0);
    } finally {
      scheduler.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects subsequent flushNow() after a background debounced backup encounters HTTP 412 without unhandled rejections', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'briand-sync-bg-412-'));
    let putCount = 0;
    const backgroundErrors: unknown[] = [];

    const scheduler = new StateSyncScheduler({
      dir,
      url: 'http://state.briand.internal/snapshot',
      secretKey: 'bg-412-flush-secret-key-32-bytes-minimum!',
      context: 'bg-412-test',
      initialEtag: '"stale-bg-etag"',
      debounceMs: 50,
      pollIntervalMs: 5000,
      onError: err => backgroundErrors.push(err),
      fetchImpl: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          putCount += 1;
          return new Response('Precondition Failed', { status: 412 });
        }
        return new Response('ok', { status: 200 });
      },
    });
    try {
      writeFileSync(join(dir, 'state.json'), '{"v":1}');
      scheduler.start();
      scheduler.markDirty();

      const deadline = performance.now() + 2_000;
      while (backgroundErrors.length === 0 && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      assert.equal(backgroundErrors.length, 1);
      assert.ok(backgroundErrors[0] instanceof StateSyncSupersededError);
      assert.equal(putCount, 1);

      await assert.rejects(
        scheduler.flushNow(),
        (err: unknown) =>
          err instanceof StateSyncSupersededError && err.status === 412 && err.code === 'STATE_SYNC_SUPERSEDED',
      );
      assert.equal(putCount, 1);
    } finally {
      scheduler.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('performs a single R2 flush during worker-machine shutdown', async () => {
    const { createServer } = await import('node:http');
    const { generateEd25519KeyPair } = await import('@briand/shared/capability-contract');
    const { startWorkerMachineFromEnv } = await import('./worker-machine-main.js');
    const dataDir = await mkdtemp(join(tmpdir(), 'briand-wkr-flush-'));
    let snapshot: Buffer | undefined;
    let putCount = 0;
    const srv = createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(snapshot ? 200 : 404, snapshot ? { ETag: `"w-${putCount}"` } : undefined).end(snapshot);
      } else if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req
          .on('data', c => chunks.push(c as Buffer))
          .on('end', () => {
            snapshot = Buffer.concat(chunks);
            res.writeHead(200, { ETag: `"w-${++putCount}"` }).end('ok');
          });
      } else res.writeHead(405).end();
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
    try {
      const port = (srv.address() as { port: number }).port;
      const gwJwk = JSON.stringify((await generateEd25519KeyPair()).publicKeyJwk);
      const worker = await startWorkerMachineFromEnv({
        ENBOX_OWNER_DID: 'did:dht:sf',
        ENBOX_MACHINE_ID: 'cf-wkr-sf',
        ENBOX_WORKER_DATA_DIR: dataDir,
        ENBOX_WORKER_HOST: '127.0.0.1',
        ENBOX_WORKER_PORT: '0',
        ENBOX_GATEWAY_PUBLIC_KEY_JWK: gwJwk,
        BRIAND_STATE_URL: `http://127.0.0.1:${port}/snapshot`,
        ENBOX_MACHINE_VOLUME_SECRET: 'worker-single-flush-secret-key-32-bytes!',
      });
      assert.equal(putCount, 0);
      worker.stopStateSync();
      await worker.server.close();
      await worker.flushState();
      assert.equal(putCount, 1);
    } finally {
      await Promise.all([new Promise<void>(r => srv.close(() => r())), rm(dataDir, { recursive: true, force: true })]);
    }
  });
});
