import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const TEST_SECRET = 'secret-key-at-least-32-bytes-long-ok';
const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

function packArtifact(appId: string, versionId: string, rawFiles: Array<{ path: string; buf: Buffer }>): AppArtifact {
  const files = rawFiles.map(({ path, buf }) => ({
    path,
    sha256: sha(buf),
    size: buf.length,
    data: buf.toString('base64'),
  }));
  return {
    appId,
    versionId,
    digest: sha(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size })))),
    files,
  };
}

function makeArtifact(appId = 'app-test123456', versionNum = 1, extra: Array<{ path: string; buf: Buffer }> = []) {
  return packArtifact(appId, `v-${'a'.repeat(39)}${versionNum}`, [
    {
      path: 'index.html',
      buf: Buffer.from(
        `<!doctype html><html><script src="./host.js" defer></script><body>v${versionNum}</body></html>`,
      ),
    },
    { path: 'host.js', buf: Buffer.from(`console.log("host v${versionNum}");`) },
    { path: 'sw.js', buf: Buffer.from(`self.addEventListener('fetch', () => {});`) },
    { path: 'manifest.json', buf: Buffer.from(JSON.stringify({ runtimeVersion: 1, appId })) },
    {
      path: '_headers',
      buf: Buffer.from(
        "/*\n  Content-Security-Policy: default-src 'self'\n  Referrer-Policy: strict-origin\n\n/sw.js\n  Cache-Control: no-cache\n",
      ),
    },
    ...extra,
  ]);
}

function createFakeR2Host(
  options: { tombstoneOnDelete?: boolean; onBeforePut?: (slug: string, body: any) => void } = {},
) {
  const releases = new Map<string, any>();
  const deleteUrls: string[] = [];
  let putCalls = 0;

  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const metaMatch = /^\/releases\/([^/]+)\/meta$/.exec(url.pathname);
    if (metaMatch && method === 'GET') {
      const entry = releases.get(decodeURIComponent(metaMatch[1]!));
      if (!entry) return new Response('Not found', { status: 404 });
      if (entry.state === 'deleted')
        return Response.json({ error: 'Deleted', state: 'deleted', generation: entry.generation }, { status: 404 });
      return Response.json(entry, { status: 200 });
    }
    const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404 });
    const slug = decodeURIComponent(match[1]!);

    if (method === 'HEAD') return new Response(null, { status: releases.has(slug) ? 200 : 404 });
    if (method === 'DELETE') {
      deleteUrls.push(url.pathname + url.search);
      if (options.tombstoneOnDelete) {
        const gen = Number(url.searchParams.get('generation') || '1');
        const cur = releases.get(slug);
        releases.set(slug, { state: 'deleted', generation: Math.max(gen, cur?.generation ?? 0) });
        return Response.json({ ok: true, slug, deleted: 1, generation: gen });
      }
      const existed = releases.delete(slug);
      return Response.json({ ok: true, slug, deleted: existed ? 1 : 0 }, { status: existed ? 200 : 404 });
    }
    if (method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      options.onBeforePut?.(slug, body);
      putCalls += 1;
      const cur = releases.get(slug);
      if (
        cur?.generation !== undefined &&
        (cur.generation > body.generation || (cur.state === 'deleted' && cur.generation >= body.generation))
      ) {
        return Response.json(
          { ok: false, code: 'RELEASE_SUPERSEDED', currentGeneration: cur.generation, state: cur.state },
          { status: 409 },
        );
      }
      const deploymentId = body.artifactDigest
        ? `${slug}-g${body.generation}-${String(body.artifactDigest).slice(0, 8)}`
        : `${slug}-dep1`;
      releases.set(slug, {
        ...body,
        state: 'active',
        generation: body.generation,
        deploymentId,
      });
      return Response.json({
        ok: true,
        slug,
        deploymentId,
        publishedAt: body.publishedAt,
        generation: body.generation,
      });
    }
    return new Response('Method Not Allowed', { status: 405 });
  };

  return {
    releases,
    deleteUrls,
    fetchMock,
    get putCalls() {
      return putCalls;
    },
  };
}

function makePublisher(
  path: string,
  fetchMock: typeof fetch,
  extra: Partial<ConstructorParameters<typeof R2AppPublisher>[0]> = {},
) {
  return new R2AppPublisher({
    path,
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: TEST_SECRET,
    fetch: fetchMock,
    ...extra,
  });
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
  const c1 = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 1);
  const c35 = appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 35);

  assert.equal(c0, appSlugCandidate(secret, 'did:dht:alice', 'app-abc123456', 0));
  assert.notEqual(c0, c1);
  assert.match(c0, APP_SLUG_PATTERN);
  assert.match(c35, /^[a-z]+-[a-z]+-[a-f0-9]{4}$/);
  assert.equal(isValidAppSlug(c0), true);
  assert.equal(isValidAppSlug('api'), false);
  for (const reserved of RESERVED_APP_SLUGS) assert.equal(isValidAppSlug(reserved), false);
});

test('R2AppPublisher claims a stable <word-word>.on.briand.app URL, avoids collisions, enforces headers, uploads SVG MIME, and unpublishes cleanly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-'));
  const host = createFakeR2Host();
  const firstCandidate = appSlugCandidate(TEST_SECRET, 'did:dht:alice', 'app-alpha123456', 0);
  // Pre-occupy the very first candidate remotely to verify collision skipping.
  host.releases.set(firstCandidate, { slug: firstCandidate });

  let dirtyCount = 0;
  let flushCount = 0;
  const publisher = makePublisher(join(dir, 'pubs.sqlite'), host.fetchMock, {
    onStateDirty: () => {
      dirtyCount++;
    },
    onStateFlush: async () => {
      flushCount++;
    },
  });

  try {
    assert.equal(publisher.configured, true);
    const v1 = makeArtifact('app-alpha123456', 1, [
      { path: 'icon.svg', buf: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') },
    ]);
    const pub1 = await publisher.publish('did:dht:alice', v1, 'req-1');

    assert.match(pub1.url, /^https:\/\/[a-z]+-[a-z]+\.on\.briand\.app$/);
    const slug = new URL(pub1.url).hostname.replace(/\.on\.briand\.app$/, '');
    assert.notEqual(slug, firstCandidate, 'Collision in R2 is skipped');

    const uploaded = host.releases.get(slug);
    assert.ok(uploaded);
    assert.equal(uploaded.artifactDigest, v1.digest);
    assert.equal('hostingDigest' in uploaded, false);
    assert.equal(
      uploaded.files.some((f: { path: string }) => f.path === '_headers'),
      false,
      '_headers is never exposed as a static asset',
    );
    assert.equal(uploaded.files.find((f: { path: string }) => f.path === 'icon.svg')?.contentType, 'image/svg+xml');
    assert.match(uploaded.headersText, /Referrer-Policy:\s*strict-origin/);
    assert.ok(dirtyCount >= 1);
    assert.equal(flushCount, 2);

    // Idempotent replay returns exact receipt without extra upload; different artifact with same requestId rejects.
    assert.deepEqual(await publisher.publish('did:dht:alice', v1, 'req-1'), pub1);
    assert.equal(flushCount, 2);

    const v2 = makeArtifact('app-alpha123456', 2);
    await assert.rejects(
      publisher.publish('did:dht:alice', v2, 'req-1'),
      (err: unknown) => err instanceof Error && /different artifacts/i.test(err.message),
    );

    // Republishing v2 with a new requestId reuses the exact same two-word slug.
    const pub2 = await publisher.publish('did:dht:alice', v2, 'req-2');
    assert.equal(pub2.url, pub1.url);
    assert.equal(flushCount, 4);

    assert.equal(publisher.directory('did:dht:bob').length, 0);
    assert.equal(publisher.directory()[0].slug, slug);
    assert.equal(publisher.publicationHistory(slug).length, 2);
    assert.doesNotMatch(JSON.stringify(publisher.publicationHistory(slug)), /req-1|artifact_digest|receipt_json/);
    await assert.rejects(publisher.unpublish('did:dht:alice', 'app-alpha123456', undefined, 1), /Deployment changed/);
    assert.ok(host.releases.has(slug));
    // Unpublish persists deleted_generation fence before DELETE and deletes local slug assignment (2 flushes).
    await publisher.unpublish('did:dht:alice', 'app-alpha123456');
    assert.equal(host.releases.has(slug), false);
    assert.equal(flushCount, 6);

    // Unpublishing again is a clean no-op.
    await publisher.unpublish('did:dht:alice', 'app-alpha123456');
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('R2AppPublisher rejects unconfigured publishers, tampered digests, and releases over the 16 MiB ceiling', async () => {
  const unconfigured = new R2AppPublisher({ path: ':memory:', ownershipSecret: TEST_SECRET });
  assert.equal(unconfigured.configured, false);
  await assert.rejects(unconfigured.publish('did:dht:alice', makeArtifact(), 'req-1'), /configure/i);
  unconfigured.close();

  const host = createFakeR2Host();
  const publisher = makePublisher(':memory:', host.fetchMock);
  try {
    const tampered = makeArtifact();
    tampered.files[0]!.size += 10;
    await assert.rejects(publisher.publish('did:dht:alice', tampered, 'req-bad'), /integrity/i);

    // Generated _headers bytes count toward the 16 MiB MAX_RELEASE_BYTES limit (exact byte parity with apps-host).
    const maxRelease = 16 * 1024 * 1024;
    const generatedHeadersBytes = Buffer.byteLength('/*\n  Referrer-Policy: strict-origin\n', 'utf8');
    const buildNoHeaders = (appId: string, totalAssetBytes: number): AppArtifact => {
      const indexHtml = Buffer.from('<!doctype html><html></html>');
      return packArtifact(appId, `v-${'c'.repeat(40)}`, [
        { path: 'index.html', buf: indexHtml },
        { path: 'app.js', buf: Buffer.alloc(totalAssetBytes - indexHtml.length, 0x20) },
      ]);
    };

    await assert.rejects(
      publisher.publish(
        'did:dht:alice',
        buildNoHeaders('app-sizeover123', maxRelease - generatedHeadersBytes + 1),
        'req-over',
      ),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'APP_ARTIFACT_TOO_LARGE',
    );
    assert.equal(host.putCalls, 0);

    await publisher.publish(
      'did:dht:alice',
      buildNoHeaders('app-sizeexact12', maxRelease - generatedHeadersBytes),
      'req-exact',
    );
    assert.equal(host.putCalls, 1);
  } finally {
    publisher.close();
  }
});

test('R2AppPublisher preserves monotonic generations and slug across unpublish and restart so retries remain fenced and cleanups stay retryable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-pub-gen-'));
  const dbPath = join(dir, 'pub-gen.sqlite');
  let abortFirstPut = true;
  const host = createFakeR2Host({
    tombstoneOnDelete: true,
    onBeforePut: () => {
      if (abortFirstPut) {
        abortFirstPut = false;
        throw new Error('Caller aborted mid-upload');
      }
    },
  });

  let publisher = makePublisher(dbPath, host.fetchMock);
  try {
    // 1. Aborted PUT records generation=1 and slug before failing.
    await assert.rejects(
      () => publisher.publish('did:dht:alice', makeArtifact('app-genfence123', 1), 'req-gen-1'),
      /Caller aborted/,
    );

    // 2. Unpublish advances deleted_generation=2 and sends DELETE ?generation=2.
    await publisher.unpublish('did:dht:alice', 'app-genfence123');
    assert.equal(host.deleteUrls.length, 1);
    assert.match(host.deleteUrls[0]!, /\?generation=2$/);
    assert.equal(publisher.isDeleted('did:dht:alice', 'app-genfence123', 1), true);

    // 3. Restart from SQLite: repeating unpublish still knows slug and sends DELETE ?generation=3.
    publisher.close();
    publisher = makePublisher(dbPath, host.fetchMock);
    assert.equal(publisher.isDeleted('did:dht:alice', 'app-genfence123', 1), true);
    await publisher.unpublish('did:dht:alice', 'app-genfence123');
    assert.equal(host.deleteUrls.length, 2);
    assert.match(host.deleteUrls[1]!, /\?generation=3$/);
    assert.equal((await publisher.currentDeployment('did:dht:alice', 'app-genfence123'))?.deleted, true);
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed operator unpublish remains discoverable across restart and retries cannot delete a new release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'r2-removal-'));
  const path = join(dir, 'pub.sqlite');
  const host = createFakeR2Host({ tombstoneOnDelete: true });
  let fail = true;
  const fetchHost: typeof fetch = async (input, init) => {
    if (fail && init?.method === 'DELETE') return new Response(null, { status: 503 });
    return host.fetchMock(input, init);
  };
  let publisher = makePublisher(path, fetchHost);
  const owner = 'did:dht:alice';
  const id = 'app-alpha123456';
  try {
    await publisher.publish(owner, makeArtifact(id, 1), 'first');
    await assert.rejects(publisher.unpublish(owner, id, undefined, 1), /take down/);
    publisher.close();
    publisher = makePublisher(path, fetchHost);
    const pending = publisher.directory(owner)[0];
    assert.equal(pending.pendingRemoval, true);
    assert.equal(pending.generation, 2);
    assert.equal(host.releases.get(pending.slug)?.state, 'active');
    fail = false;
    await publisher.unpublish(owner, id, undefined, pending.generation);
    assert.equal(host.releases.get(pending.slug)?.state, 'deleted');
    assert.equal(publisher.directory().length, 0);
    await publisher.publish(owner, makeArtifact(id, 2), 'second');
    await assert.rejects(publisher.unpublish(owner, id, undefined, pending.generation), /Deployment changed/);
    assert.equal(host.releases.get(pending.slug)?.state, 'active');
  } finally {
    publisher.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unconfirmed releases survive restart and can be removed after a failed upgrade or lost PUT response', async () => {
  for (const lostReply of [false, true]) {
    const dir = await mkdtemp(join(tmpdir(), 'pub-uncertain-'));
    const path = join(dir, 'apps.sqlite');
    const host = createFakeR2Host();
    const owner = 'did:dht:alice';
    const id = 'app-alpha123456';
    let interrupt = false;
    const request: typeof fetch = async (url, init) => {
      if (interrupt && init?.method === 'PUT') {
        if (lostReply) await host.fetchMock(url, init);
        throw new Error('Interrupted');
      }
      return host.fetchMock(url, init);
    };
    let publisher = makePublisher(path, request);
    try {
      if (!lostReply) await publisher.publish(owner, makeArtifact(id, 1), 'initial');
      interrupt = true;
      await assert.rejects(publisher.publish(owner, makeArtifact(id, 2), 'lost'), /Interrupted/);
      publisher.close();
      publisher = makePublisher(path, request);
      const entry = publisher.directory(owner)[0];
      assert.equal(entry.pendingUpload, true);
      assert.equal(entry.pendingRemoval, false);
      assert.equal(entry.activeGeneration, lostReply ? 0 : 1);
      assert.equal(entry.generation, lostReply ? 1 : 2);
      assert.equal(host.releases.get(entry.slug).state, 'active');
      if (!lostReply) await assert.rejects(publisher.unpublish(owner, id, undefined, 1), /Deployment changed/);
      await publisher.unpublish(owner, id, undefined, entry.generation);
      assert.equal(host.releases.size, 0);
      assert.equal(publisher.directory().length, 0);
    } finally {
      publisher.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
test('a publication cannot reach the host before its reservation is durable', async () => {
  const host = createFakeR2Host();
  const publisher = makePublisher(':memory:', host.fetchMock, {
    onStateFlush: async () => {
      throw new Error('offline');
    },
  });
  try {
    await assert.rejects(publisher.publish('did:dht:alice', makeArtifact(), 'k'), /offline/);
    assert.equal(host.putCalls, 0);
  } finally {
    publisher.close();
  }
});
