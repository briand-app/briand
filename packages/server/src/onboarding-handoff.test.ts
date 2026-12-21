import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { OnboardingHandoffError, OnboardingStorageHandoffStore } from './onboarding-handoff.js';

const sampleTokens = [
  { kid: 'mint:2026-q4', msg: 'msg-1', sig: 'sig-1' },
  { kid: 'mint:2026-q4', msg: 'msg-2', sig: 'sig-2' },
];

async function withServer(
  options: Parameters<typeof createApp>[0],
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createApp(options);
  const server: Server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    app.locals.closeInference?.();
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }
}

test('OnboardingStorageHandoffStore supports peek, idempotent grace claim, expiry, and secret-checked reclaim', () => {
  let now = 1_000_000;
  const store = new OnboardingStorageHandoffStore({
    production: true,
    now: () => now,
    ttlMs: 120_000,
    claimedGraceMs: 10_000,
    maxEntries: 2,
  });

  const created = store.create({
    mintUrl: 'https://mint.enbox.id/',
    tokens: sampleTokens,
    blocksPerEndpoint: 1,
    storageMbPerNode: 512,
    credits: 2,
  });

  assert.equal(store.peek(created.handoffId)?.claimed, false);
  assert.equal(store.peek(created.handoffId)?.credits, 2);

  // Claiming twice inside the grace window succeeds idempotently (mobile page reload).
  const firstClaim = store.claim(created.handoffId);
  assert.equal(firstClaim?.mintUrl, 'https://mint.enbox.id');
  assert.equal(firstClaim?.tokens.length, 2);
  assert.equal(store.peek(created.handoffId)?.claimed, true);

  now += 5_000;
  const secondClaim = store.claim(created.handoffId);
  assert.equal(secondClaim?.tokens.length, 2);

  // After the claimed grace period elapses, the entry disappears.
  now += 6_000;
  assert.equal(store.peek(created.handoffId), undefined);
  assert.equal(store.claim(created.handoffId), undefined);

  // Unclaimed entry can only be reclaimed with its matching secret.
  const second = store.create({
    mintUrl: 'https://mint.enbox.id',
    tokens: sampleTokens,
    blocksPerEndpoint: 2,
    storageMbPerNode: 512,
  });
  assert.throws(
    () => store.reclaim(second.handoffId, 'wrong-secret'),
    (err: unknown) => err instanceof OnboardingHandoffError && err.status === 403,
  );
  assert.deepEqual(store.reclaim(second.handoffId, second.reclaimSecret), {
    found: true,
    reclaimed: true,
    claimed: false,
  });
  assert.equal(store.peek(second.handoffId), undefined);
  assert.equal(store.claim(second.handoffId), undefined, 'Reclaimed entry must never be claimable');

  // Retrying reclaim inside claimedGraceMs (e.g. lost reply / tab closed before localStorage write)
  // recovers the same confirmed reclaim outcome idempotently; once grace elapses, it expires cleanly.
  now += 5_000;
  assert.deepEqual(store.reclaim(second.handoffId, second.reclaimSecret), {
    found: true,
    reclaimed: true,
    claimed: false,
  });
  now += 6_000;
  assert.deepEqual(store.reclaim(second.handoffId, second.reclaimSecret), {
    found: false,
    reclaimed: false,
    claimed: false,
  });

  // Non-mint blind tokens are refused.
  assert.throws(
    () =>
      store.create({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'gateway:1', msg: 'm', sig: 's' }],
        blocksPerEndpoint: 1,
        storageMbPerNode: 512,
      }),
    (err: unknown) => err instanceof OnboardingHandoffError && err.status === 400,
  );
});

test('gateway onboarding handoff CORS allows wallet.enbox.id on GET/claim and blocks evil.example', async () => {
  await withServer(
    {
      auth: new InferenceAuth({ audience: 'https://app.briand.app', secure: true }),
      origin: 'https://app.briand.app',
      production: true,
      oauthMasterKey: 'test-production-oauth-master-key-32-bytes!',
      walletOrigins: ['https://wallet.enbox.id'],
    },
    async baseUrl => {
      // Briand origin can create the handoff.
      const createRes = await fetch(`${baseUrl}/api/onboarding/storage-handoff`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://app.briand.app',
        },
        body: JSON.stringify({
          mintUrl: 'https://mint.enbox.id',
          tokens: sampleTokens,
          blocksPerEndpoint: 1,
          storageMbPerNode: 512,
          credits: 2,
        }),
      });
      assert.equal(createRes.status, 201);
      assert.equal(createRes.headers.get('access-control-allow-origin'), 'https://app.briand.app');
      const created = (await createRes.json()) as { handoffId: string; reclaimSecret: string; expiresAt: string };
      assert.ok(created.handoffId);

      // Arbitrary origins cannot create or read/claim the handoff.
      const evilCreate = await fetch(`${baseUrl}/api/onboarding/storage-handoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({
          mintUrl: 'https://mint.enbox.id',
          tokens: sampleTokens,
          blocksPerEndpoint: 1,
          storageMbPerNode: 512,
        }),
      });
      assert.equal(evilCreate.status, 403);

      const evilPeek = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(evilPeek.status, 403);

      // Enbox Wallet gets CORS preflight + peek + claim access.
      const preflight = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}/claim`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://wallet.enbox.id',
          'Access-Control-Request-Method': 'POST',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://wallet.enbox.id');

      const peek = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}`, {
        headers: { Origin: 'https://wallet.enbox.id' },
      });
      assert.equal(peek.status, 200);
      assert.equal(peek.headers.get('access-control-allow-origin'), 'https://wallet.enbox.id');
      assert.deepEqual(await peek.json(), {
        available: true,
        claimed: false,
        credits: 2,
        blocksPerEndpoint: 1,
        storageMbPerNode: 512,
        expiresAt: created.expiresAt,
      });

      // Wallet origin cannot delete/reclaim the handoff, nor read mint tokens before claim.
      const walletDelete = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}`, {
        method: 'DELETE',
        headers: { Origin: 'https://wallet.enbox.id', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reclaimSecret: created.reclaimSecret }),
      });
      assert.equal(walletDelete.status, 403);

      const claim = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}/claim`, {
        method: 'POST',
        headers: { Origin: 'https://wallet.enbox.id', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(claim.status, 200);
      assert.equal(claim.headers.get('access-control-allow-origin'), 'https://wallet.enbox.id');
      const claimedBody = (await claim.json()) as { mintUrl: string; tokens: unknown[] };
      assert.equal(claimedBody.mintUrl, 'https://mint.enbox.id');
      assert.equal(claimedBody.tokens.length, 2);

      // Briand origin can reclaim only with the secret, and learns it was already claimed.
      const badReclaim = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}`, {
        method: 'DELETE',
        headers: { Origin: 'https://app.briand.app', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reclaimSecret: 'nope' }),
      });
      assert.equal(badReclaim.status, 403);

      const reclaim = await fetch(`${baseUrl}/api/onboarding/storage-handoff/${created.handoffId}`, {
        method: 'DELETE',
        headers: { Origin: 'https://app.briand.app', 'Content-Type': 'application/json' },
        body: JSON.stringify({ reclaimSecret: created.reclaimSecret }),
      });
      assert.equal(reclaim.status, 200);
      assert.deepEqual(await reclaim.json(), { found: true, reclaimed: false, claimed: true });
    },
  );
});
