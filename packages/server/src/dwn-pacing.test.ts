import assert from 'node:assert/strict';
import test from 'node:test';
import { DwnPacer, DwnPacers } from '@briand/shared/dwn-pacing';

/** The DWN server's own limiter (packages/dwn-server/src/rate-limiter.ts): refuses when its bucket is empty. */
function serverBucket(perSecond: number, burst: number) {
  let tokens = burst,
    refilledAt = Date.now(),
    refused = 0,
    accepted = 0;
  return {
    get refused() {
      return refused;
    },
    get accepted() {
      return accepted;
    },
    consume(): { allowed: true } | { allowed: false; retryAfterMs: number } {
      const now = Date.now();
      tokens = Math.min(burst, tokens + ((now - refilledAt) / 1000) * perSecond);
      refilledAt = now;
      if (tokens >= 1) {
        tokens -= 1;
        accepted++;
        return { allowed: true };
      }
      refused++;
      return { allowed: false, retryAfterMs: Math.ceil(((1 - tokens) / perSecond) * 1000) };
    },
  };
}

test('requests sent through the pacer are never refused by a DWN at its default limits', async () => {
  // A save of several records: far more requests than the burst, asked for all at once.
  const server = serverBucket(20, 50);
  const pacer = new DwnPacer();
  let underWay = 0,
    most = 0;
  const started = Date.now();
  await Promise.all(
    Array.from({ length: 110 }, async () => {
      const release = await pacer.take();
      most = Math.max(most, ++underWay);
      try {
        assert.equal(server.consume().allowed, true, 'the DWN accepts every request');
        await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 25));
      } finally {
        underWay--;
        release();
      }
    }),
  );
  assert.equal(server.refused, 0);
  assert.equal(server.accepted, 110);
  assert.ok(most <= 8, `no more than eight under way at once (${most})`);
  // 40 at once, then 16 a second: about four and a half seconds. Faster would be refused; much slower is waste.
  const seconds = (Date.now() - started) / 1000;
  assert.ok(seconds > 3.5 && seconds < 7, `took ${seconds.toFixed(1)} s`);
  assert.equal(pacer.idle, true);
});

test('a DWN stricter than expected is obeyed: everything bound for the account waits as long as it said', async () => {
  // Configured well under the default; this side cannot know until it is refused.
  const server = serverBucket(6, 6);
  const pacer = new DwnPacer({ perSecond: 16, burst: 40, inFlight: 8 });
  const attempts: number[] = [];
  let sentWhilePaused = 0,
    pausedFrom = 0,
    pausedUntil = 0;
  await Promise.all(
    Array.from({ length: 18 }, async (_unused, index) => {
      for (let attempt = 1; ; attempt++) {
        const release = await pacer.take();
        // Requests already let through when a refusal arrives are on their way; none may be let through after it.
        if (Date.now() > pausedFrom + 25 && Date.now() < pausedUntil - 5) sentWhilePaused++;
        const answer = server.consume();
        release();
        if (answer.allowed) {
          attempts[index] = attempt;
          return;
        }
        // What the server sends: the wait, rounded up to whole seconds.
        const retryAfterMs = Math.ceil(answer.retryAfterMs / 1000) * 1000;
        if (Date.now() >= pausedUntil) pausedFrom = Date.now();
        pausedUntil = Math.max(pausedUntil, Date.now() + retryAfterMs);
        pacer.refused(retryAfterMs);
        assert.ok(attempt < 8, 'no request is sent more than eight times');
      }
    }),
  );
  assert.equal(attempts.filter(Boolean).length, 18, 'every request is accepted in the end');
  assert.equal(sentWhilePaused, 0, 'nothing is sent before the time the DWN gave has passed');
});

test('a request that is cancelled while waiting gives up its place, and accounts are paced separately', async () => {
  const pacer = new DwnPacer({ perSecond: 5, burst: 1, inFlight: 1 });
  const first = await pacer.take();
  const abort = new AbortController();
  const cancelled = pacer.take(abort.signal);
  const third = pacer.take();
  abort.abort(new Error('caller left'));
  await assert.rejects(cancelled, /caller left/);
  first();
  (await third)();
  assert.equal(pacer.idle, true);
  await assert.rejects(pacer.take(abort.signal), /caller left/);

  const pacers = new DwnPacers({ perSecond: 1, burst: 1, inFlight: 1 });
  assert.equal(
    pacers.for('https://storage.example/dwn', 'did:example:alice'),
    pacers.for('https://storage.example', 'did:example:alice'),
    'one account at one DWN shares a pacer',
  );
  assert.notEqual(
    pacers.for('https://storage.example', 'did:example:alice'),
    pacers.for('https://storage.example', 'did:example:bob'),
  );
  assert.notEqual(
    pacers.for('https://storage.example', 'did:example:alice'),
    pacers.for('https://other.example', 'did:example:alice'),
  );
  // Alice having used her burst (1s refill) does not hold Bob up.
  const alice = await pacers.for('https://storage.example', 'did:example:alice').take();
  const started = performance.now();
  (await pacers.for('https://storage.example', 'did:example:bob').take())();
  assert.ok(performance.now() - started < 500, 'Bob should not wait for Alice’s 1s refill');
  alice();
});

test('refused guards non-finite or non-positive retryAfterMs and does not refill burst tokens during rate-limit pause', async () => {
  // 1. Non-finite / non-positive retryAfterMs must fall back to a finite pause instead of spinning on NaN forever.
  let clock = 10_000;
  const pacerNan = new DwnPacer({ perSecond: 10, burst: 10, inFlight: 4 }, () => clock);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -500]) {
    pacerNan.refused(bad);
  }
  const internalNan = pacerNan as unknown as { pausedUntil: number; refilledAt: number; tokens: number };
  assert.equal(Number.isFinite(internalNan.pausedUntil), true, 'pausedUntil must remain finite');
  assert.equal(internalNan.pausedUntil, 11_000, 'fallback pause must be bounded (1000ms)');
  assert.equal(internalNan.refilledAt, 11_000, 'refilledAt must advance to pausedUntil');
  assert.equal(internalNan.tokens, 0);

  // 2. Bucket must resume from an empty bucket after pause instead of accumulating full burst tokens during the pause.
  let t = 50_000;
  const pacer = new DwnPacer({ perSecond: 10, burst: 20, inFlight: 8 }, () => t);
  pacer.refused(2_000); // pausedUntil = 52_000, refilledAt = 52_000, tokens = 0

  let granted = 0;
  const pending = Array.from({ length: 5 }, () =>
    pacer.take().then(release => {
      granted += 1;
      release();
    }),
  );

  // Jump right to pause end: bucket must still have 0 tokens (not 20 burst tokens!).
  t = 52_000;
  (pacer as unknown as { pump(): void }).pump();
  await Promise.resolve();
  assert.equal(granted, 0, 'No full burst tokens may refill during the pause');

  // After 100ms past pause end at 10/s -> exactly 1 token available, not a burst of 5.
  t = 52_100;
  (pacer as unknown as { pump(): void }).pump();
  await Promise.resolve();
  assert.equal(granted, 1, 'Exactly one token should accrue after 100ms at 10 req/s');

  // Advance enough time for remaining 4 tokens (400ms) and clean up timer.
  t = 52_500;
  (pacer as unknown as { pump(): void }).pump();
  await Promise.all(pending);
  assert.equal(granted, 5);
  assert.equal(pacer.idle, true);
});
