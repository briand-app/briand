import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { AppArtifact } from '@briand/shared/app-artifacts';
import { canonicalJson } from '@briand/shared/record-schema';
import {
  APP_SLUG_ADJECTIVES,
  APP_SLUG_NOUNS,
  APP_SLUG_PATTERN,
  RESERVED_APP_SLUGS,
  RESERVED_SLUG_WORDS,
  appSlugCandidate,
  isValidAppSlug,
} from './app-slug.js';
import { R2AppPublisher } from './r2-app-publisher.js';

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

function makeArtifact(appId = 'app-test123456', versionNum = 1): AppArtifact {
  const indexHtml = Buffer.from(
    `<!doctype html><html><script src="./host.js" defer></script><body>v${versionNum}</body></html>`,
  );
  const hostJs = Buffer.from(`console.log("host v${versionNum}");`);
  const swJs = Buffer.from(`self.addEventListener('fetch', () => {});`);
  const manifestJson = Buffer.from(JSON.stringify({ runtimeVersion: 1, appId }));
  const headers = Buffer.from(
    "/*\n  Content-Security-Policy: default-src 'self'\n  Referrer-Policy: no-referrer\n\n/sw.js\n  Cache-Control: no-cache\n",
  );
  const rawFiles = [
    { path: 'index.html', buf: indexHtml },
    { path: 'host.js', buf: hostJs },
    { path: 'sw.js', buf: swJs },
    { path: 'manifest.json', buf: manifestJson },
    { path: '_headers', buf: headers },
  ];
  const files = rawFiles.map(({ path, buf }) => ({
    path,
    sha256: sha(buf),
    size: buf.length,
    data: buf.toString('base64'),
  }));
  const digest = sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
  return {
    appId,
    versionId: `v-${'a'.repeat(39)}${versionNum}`,
    digest,
    files,
    sourceArchive: Buffer.from('zip').toString('base64'),
  };
}

test('app slug wordlists contain 256 unique safe lowercase words and generate valid deterministic candidates', () => {
  assert.equal(APP_SLUG_ADJECTIVES.length, 256);
  assert.equal(APP_SLUG_NOUNS.length, 256);
  assert.equal(new Set(APP_SLUG_ADJECTIVES).size, 256, 'Adjectives must be unique');
  assert.equal(new Set(APP_SLUG_NOUNS).size, 256, 'Nouns must be unique');

  for (const word of [...APP_SLUG_ADJECTIVES, ...APP_SLUG_NOUNS]) {
    assert.match(word, /^[a-z]{3,12}$/);
    assert.equal(RESERVED_SLUG_WORDS.has(word), false, `Word ${word} cannot be reserved`);
  }

  const secret = '0123456789abcdef0123456789abcdef';
  const c0 = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 0);
  const c0Again = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 0);
  const c1 = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 1);
  const c35 = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 35);

  assert.equal(c0, c0Again);
  assert.notEqual(c0, c1);
  assert.match(c0, APP_SLUG_PATTERN);
  assert.match(c35, /^[a-z]+-[a-z]+-[a-f0-9]{4}$/);
  assert.equal(isValidAppSlug(c0), true);
  assert.equal(isValidAppSlug('api'), false);
  for (const reserved of RESERVED_APP_SLUGS) {
    assert.equal(isValidAppSlug(reserved), false);
  }
});

test('R2AppPublisher claims a stable <word-word>.on.briand.app URL, avoids collisions, enforces headers, and unpublishes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-'));
  const remoteReleases = new Map<string, any>();
  const firstCandidate = appSlugCandidate(
    'secret-key-at-least-32-bytes-long-ok',
    'did:dht:alice',
    'app-alpha123456',
    0,
  );
  // Pre-occupy the very first candidate remotely to verify collision skipping.
  remoteReleases.set(firstCandidate, { slug: firstCandidate });

  let dirtyCount = 0;
  let flushCount = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404 });
    const slug = decodeURIComponent(match[1]!);

    if (method === 'HEAD') {
      return new Response(null, { status: remoteReleases.has(slug) ? 200 : 404 });
    }
    if (method === 'PUT') {
      const payload = JSON.parse(String(init?.body ?? '{}'));
      remoteReleases.set(slug, payload);
      return Response.json({ ok: true, slug, deploymentId: `${slug}-dep1`, publishedAt: payload.publishedAt });
    }
    if (method === 'DELETE') {
      const existed = remoteReleases.delete(slug);
      return Response.json({ ok: true, slug, deleted: existed ? 1 : 0 }, { status: existed ? 200 : 404 });
    }
    return new Response('Method Not Allowed', { status: 405 });
  };

  const publisher = new R2AppPublisher({
    path: join(dir, 'pubs.sqlite'),
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
    fetch: mockFetch,
    onStateDirty: () => {
      dirtyCount++;
    },
    onStateFlush: async () => {
      flushCount++;
    },
  });

  try {
    assert.equal(publisher.configured, true);
    const v1 = makeArtifact('app-alpha123456', 1);
    const pub1 = await publisher.publish('did:dht:alice', v1, 'req-1');

    assert.match(pub1.url, /^https:\/\/[a-z]+-[a-z]+\.on\.briand\.app$/);
    const slug = new URL(pub1.url).hostname.replace(/\.on\.briand\.app$/, '');
    assert.notEqual(slug, firstCandidate, 'Collision in R2 is skipped');

    const uploaded = remoteReleases.get(slug);
    assert.ok(uploaded);
    assert.equal(
      uploaded.files.some((f: { path: string }) => f.path === '_headers'),
      false,
      '_headers is never exposed as a static asset',
    );
    assert.match(uploaded.headersText, /Referrer-Policy:\s*strict-origin/);
    assert.ok(dirtyCount >= 1);
    assert.equal(flushCount, 1);

    // Idempotent replay with same requestId returns exact receipt without extra upload.
    const replay = await publisher.publish('did:dht:alice', v1, 'req-1');
    assert.deepEqual(replay, pub1);
    assert.equal(flushCount, 1);

    // Different artifact with same requestId rejects with conflict.
    const v2 = makeArtifact('app-alpha123456', 2);
    await assert.rejects(
      publisher.publish('did:dht:alice', v2, 'req-1'),
      (err: unknown) => err instanceof Error && /different artifacts/i.test(err.message),
    );

    // Republishing v2 with a new requestId reuses the exact same two-word slug!
    const pub2 = await publisher.publish('did:dht:alice', v2, 'req-2');
    assert.equal(pub2.url, pub1.url);
    assert.equal(flushCount, 2);

    // Unpublish takes the release offline and deletes local slug assignment.
    // Flushes twice: once when persisting the durable deleted_generation fence before DELETE,
    // and once after deleting local publication/slug rows.
    await publisher.unpublish('did:dht:alice', 'app-alpha123456');
    assert.equal(remoteReleases.has(slug), false);
    assert.equal(flushCount, 4);

    // Unpublishing again is a clean no-op.
    await publisher.unpublish('did:dht:alice', 'app-alpha123456');
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2AppPublisher rejects tampered artifact digests and unconfigured publishers', async () => {
  const unconfigured = new R2AppPublisher({
    path: ':memory:',
    ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
  });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(unconfigured.publish('did:dht:alice', makeArtifact(), 'req-1'), /configure/i);
  unconfigured.close();

  const configured = new R2AppPublisher({
    path: ':memory:',
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
    fetch: async () => new Response(null, { status: 404 }),
  });
  const tampered = makeArtifact();
  tampered.files[0]!.size += 10;
  await assert.rejects(configured.publish('did:dht:alice', tampered, 'req-bad'), /integrity/i);
  configured.close();
});

test('R2AppPublisher migrates legacy PagesAppPublisher app_publications schema and preserves existing rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-migrate-'));
  try {
    for (const partiallyMigrated of [false, true]) {
      const dbPath = join(dir, partiallyMigrated ? 'partial-publications.sqlite' : 'direct-publications.sqlite');
      const secret = 'secret-key-at-least-32-bytes-long-ok';
      const legacyReceipt = JSON.stringify({
        url: 'https://app-legacy.briand-apps-test.pages.dev',
        deploymentId: 'dep-legacy-1',
        publishedAt: '2026-11-01T00:00:00.000Z',
      });
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.exec(`
          CREATE TABLE IF NOT EXISTS app_publications (
            request_id TEXT PRIMARY KEY,
            owner_did TEXT NOT NULL,
            app_id TEXT NOT NULL,
            version_id TEXT NOT NULL,
            artifact_digest TEXT NOT NULL,
            hosting_digest TEXT NOT NULL,
            branch TEXT NOT NULL,
            marker TEXT NOT NULL,
            state TEXT NOT NULL,
            receipt_json TEXT,
            created_at TEXT NOT NULL
          );
        `);
        rawDb
          .prepare(
            "INSERT INTO app_publications(request_id, owner_did, app_id, version_id, artifact_digest, hosting_digest, branch, marker, state, receipt_json, created_at) VALUES(?,?,?,?,?,?,?,?,'published',?,?)",
          )
          .run(
            'legacy-req-1',
            'did:dht:legacy-owner',
            'app-legacy12345',
            `v-${'b'.repeat(40)}`,
            'digest-legacy',
            'hosting-legacy',
            'app-branch-123',
            'briand-release-legacy',
            legacyReceipt,
            '2026-11-01T00:00:00.000Z',
          );
        if (partiallyMigrated) {
          rawDb.exec("ALTER TABLE app_publications ADD COLUMN slug TEXT NOT NULL DEFAULT ''");
        }
      } finally {
        rawDb.close();
      }

      const remoteReleases = new Map<string, any>();
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
        if (!match) return new Response('Not found', { status: 404 });
        const slug = decodeURIComponent(match[1]!);

        if (method === 'HEAD') {
          return new Response(null, { status: remoteReleases.has(slug) ? 200 : 404 });
        }
        if (method === 'PUT') {
          const payload = JSON.parse(String(init?.body ?? '{}'));
          remoteReleases.set(slug, payload);
          return Response.json({ ok: true, slug, deploymentId: `${slug}-dep1`, publishedAt: payload.publishedAt });
        }
        if (method === 'DELETE') {
          const existed = remoteReleases.delete(slug);
          return Response.json({ ok: true, slug, deleted: existed ? 1 : 0 }, { status: existed ? 200 : 404 });
        }
        return new Response('Method Not Allowed', { status: 405 });
      };

      let dirtyCount = 0;
      let flushCount = 0;
      const publisher = new R2AppPublisher({
        path: dbPath,
        hostApiUrl: 'http://apps-host.briand.internal',
        publicDomain: 'on.briand.app',
        ownershipSecret: secret,
        fetch: mockFetch,
        onStateDirty: () => {
          dirtyCount++;
        },
        onStateFlush: async () => {
          flushCount++;
        },
      });

      try {
        assert.equal(dirtyCount, 1);

        const artifact = makeArtifact('app-migrated12345', 1);
        const pub = await publisher.publish('did:dht:alice', artifact, 'req-r2-new');
        assert.match(pub.url, /^https:\/\/[a-z]+-[a-z]+\.on\.briand\.app$/);
        const slug = new URL(pub.url).hostname.replace(/\.on\.briand\.app$/, '');
        assert.equal(remoteReleases.has(slug), true);
        assert.equal(flushCount, 1);

        const replay = await publisher.publish('did:dht:alice', artifact, 'req-r2-new');
        assert.deepEqual(replay, pub);
        assert.equal(flushCount, 1);

        await publisher.unpublish('did:dht:alice', 'app-migrated12345');
        assert.equal(remoteReleases.has(slug), false);
        assert.equal(flushCount, 3);
      } finally {
        publisher.close();
      }

      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const legacyRow = verifyDb
          .prepare('SELECT request_id, hosting_digest, receipt_json FROM app_publications WHERE request_id=?')
          .get('legacy-req-1') as
          | { request_id: string; hosting_digest: string | null; receipt_json: string | null }
          | undefined;
        assert.ok(legacyRow);
        assert.equal(legacyRow.request_id, 'legacy-req-1');
        assert.equal(legacyRow.hosting_digest, 'hosting-legacy');
        assert.equal(legacyRow.receipt_json, legacyReceipt);
      } finally {
        verifyDb.close();
      }

      let reopenDirtyCount = 0;
      const reopened = new R2AppPublisher({
        path: dbPath,
        hostApiUrl: 'http://apps-host.briand.internal',
        publicDomain: 'on.briand.app',
        ownershipSecret: secret,
        fetch: mockFetch,
        onStateDirty: () => {
          reopenDirtyCount++;
        },
      });
      try {
        assert.equal(reopenDirtyCount, 0);
      } finally {
        reopened.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2AppPublisher uploads branded SVG and PNG app icons with exact MIME types', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-icons-'));
  let uploadedBody: any;
  const mockFetch: typeof fetch = async (input, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'HEAD') return new Response(null, { status: 404 });
    if (method === 'PUT') {
      uploadedBody = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({ ok: true, deploymentId: 'dep-icons-1', publishedAt: uploadedBody.publishedAt });
    }
    return new Response(null, { status: 404 });
  };
  const publisher = new R2AppPublisher({
    path: join(dir, 'pub.sqlite'),
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
    fetch: mockFetch,
  });
  try {
    const rawFiles = [
      {
        path: 'index.html',
        buf: Buffer.from('<!doctype html><html><link rel="icon" type="image/svg+xml" href="./icon.svg"></html>'),
      },
      { path: 'host.js', buf: Buffer.from('console.log("host");') },
      { path: 'sw.js', buf: Buffer.from('self.addEventListener("fetch", () => {});') },
      { path: 'manifest.json', buf: Buffer.from(JSON.stringify({ runtimeVersion: 1, appId: 'app-icons-mime1' })) },
      { path: 'icon.svg', buf: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
      { path: 'icon-192.png', buf: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { path: '_headers', buf: Buffer.from("/*\n  Content-Security-Policy: default-src 'self'\n") },
    ];
    const files = rawFiles.map(({ path, buf }) => ({
      path,
      sha256: sha(buf),
      size: buf.length,
      data: buf.toString('base64'),
    }));
    const artifact: AppArtifact = {
      appId: 'app-icons-mime1',
      versionId: `v-${'b'.repeat(40)}`,
      digest: sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size })))),
      files,
      sourceArchive: Buffer.from('zip').toString('base64'),
    };
    await publisher.publish('did:dht:alice', artifact, 'req-icons-mime');
    const contentTypes = new Map(uploadedBody.files.map((f: any) => [f.path, f.contentType]));
    assert.equal(contentTypes.get('icon.svg'), 'image/svg+xml');
    assert.equal(contentTypes.get('icon-192.png'), 'image/png');
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2AppPublisher preserves monotonic generations and last_slug across unpublish and restart so retries remain fenced and cleanups stay retryable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-gen-'));
  const dbPath = join(dir, 'pub-gen.sqlite');
  const hostState = new Map<
    string,
    { state: 'active' | 'deleted'; generation: number; deploymentId?: string; versionId?: string }
  >();
  const deleteUrls: string[] = [];

  let abortFirstPut = true;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const metaMatch = /^\/releases\/([^/]+)\/meta$/.exec(url.pathname);
    if (metaMatch && method === 'GET') {
      const slug = decodeURIComponent(metaMatch[1]!);
      const entry = hostState.get(slug);
      if (!entry) return new Response('Not found', { status: 404 });
      if (entry.state === 'deleted')
        return Response.json({ error: 'Deleted', state: 'deleted', generation: entry.generation }, { status: 404 });
      return Response.json(entry, { status: 200 });
    }
    const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404 });
    const slug = decodeURIComponent(match[1]!);

    if (method === 'HEAD') {
      return new Response(null, { status: hostState.has(slug) ? 200 : 404 });
    }
    if (method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        generation: number;
        versionId: string;
        publishedAt: string;
        hostingDigest: string;
      };
      if (abortFirstPut) {
        abortFirstPut = false;
        throw new Error('Caller aborted mid-upload');
      }
      const cur = hostState.get(slug);
      if (cur && (cur.generation > body.generation || (cur.state === 'deleted' && cur.generation >= body.generation))) {
        return Response.json(
          { ok: false, code: 'RELEASE_SUPERSEDED', currentGeneration: cur.generation, state: cur.state },
          { status: 409 },
        );
      }
      const deploymentId = `${slug}-g${body.generation}-${body.hostingDigest.slice(0, 8)}`;
      hostState.set(slug, { state: 'active', generation: body.generation, deploymentId, versionId: body.versionId });
      return Response.json({
        ok: true,
        slug,
        deploymentId,
        publishedAt: body.publishedAt,
        generation: body.generation,
      });
    }
    if (method === 'DELETE') {
      deleteUrls.push(url.pathname + url.search);
      const gen = Number(url.searchParams.get('generation') || '1');
      const cur = hostState.get(slug);
      hostState.set(slug, { state: 'deleted', generation: Math.max(gen, cur?.generation ?? 0) });
      return Response.json({ ok: true, slug, deleted: 1, generation: gen });
    }
    return new Response('Method Not Allowed', { status: 405 });
  };

  let publisher = new R2AppPublisher({
    path: dbPath,
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
    fetch: mockFetch,
  });

  try {
    const v1 = makeArtifact('app-genfence123', 1);
    // 1. Aborted PUT records generation=1 and last_slug before failing
    await assert.rejects(() => publisher.publish('did:dht:alice', v1, 'req-gen-1'), /Caller aborted/);

    // 2. Delete calls unpublish -> advances deleted_generation=2 and sends DELETE ?generation=2
    await publisher.unpublish('did:dht:alice', 'app-genfence123');
    assert.equal(deleteUrls.length, 1);
    assert.match(deleteUrls[0]!, /\?generation=2$/);
    assert.equal(publisher.isDeleted('did:dht:alice', 'app-genfence123', 1), true);

    // 3. Restart publisher from SQLite -> repeating unpublish STILL knows last_slug and sends DELETE ?generation=3!
    publisher.close();
    publisher = new R2AppPublisher({
      path: dbPath,
      hostApiUrl: 'http://apps-host.briand.internal',
      publicDomain: 'on.briand.app',
      ownershipSecret: 'secret-key-at-least-32-bytes-long-ok',
      fetch: mockFetch,
    });
    assert.equal(publisher.isDeleted('did:dht:alice', 'app-genfence123', 1), true);
    await publisher.unpublish('did:dht:alice', 'app-genfence123');
    assert.equal(deleteUrls.length, 2);
    assert.match(deleteUrls[1]!, /\?generation=3$/);
    const live = await publisher.currentDeployment('did:dht:alice', 'app-genfence123');
    assert.equal(live?.deleted, true);
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});
