import assert from 'node:assert/strict';
import test from 'node:test';
import { DwnPacers } from '@briand/shared/dwn-pacing';
import { BROWSER_DWN_PACE, mapWithConcurrency, paceBrowserRpcClient } from '@briand/web/dwn-client-pacing';

test('mapWithConcurrency preserves output ordering and enforces concurrency limit', async () => {
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), []);

  const inputs = Array.from({ length: 20 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  const outputs = await mapWithConcurrency(inputs, 4, async value => {
    active++;
    peak = Math.max(peak, active);
    try {
      // Vary resolution delays so faster later items finish before earlier ones.
      await new Promise(resolve => setTimeout(resolve, ((20 - value) % 5) + 1));
      return value * 2;
    } finally {
      active--;
    }
  });

  assert.ok(peak <= 4 && peak >= 2, `expected bounded peak <= 4, got ${peak}`);
  assert.deepEqual(
    outputs,
    inputs.map(i => i * 2),
  );
});

test('paceBrowserRpcClient caps concurrent in-flight requests and avoids double-wrapping', async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const rpc = {
    async sendDwnRequest(req: { id: number; dwnUrl: string; targetDid: string }) {
      calls++;
      active++;
      peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        return { status: { code: 200 }, id: req.id };
      } finally {
        active--;
      }
    },
  };

  const pacers = new DwnPacers({ perSecond: 500, burst: 200, inFlight: BROWSER_DWN_PACE.inFlight });
  paceBrowserRpcClient(rpc, pacers);
  const firstWrapped = rpc.sendDwnRequest;
  paceBrowserRpcClient(rpc, pacers);
  assert.equal(rpc.sendDwnRequest, firstWrapped, 'idempotent WeakSet guard prevents double-wrapping');

  const replies = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      rpc.sendDwnRequest({ id: i, dwnUrl: 'https://cf-east.dwn.enbox.id', targetDid: 'did:dht:alice' }),
    ),
  );

  assert.equal(calls, 40);
  assert.ok(peak <= BROWSER_DWN_PACE.inFlight, `expected peak <= ${BROWSER_DWN_PACE.inFlight}, got ${peak}`);
  assert.equal(replies.length, 40);
});

test('paceBrowserRpcClient pauses all callers on RateLimitError / 429 and retries replayable requests', async () => {
  let refused = false;
  let attempt = 0;
  const timestamps: number[] = [];
  const pacers = new DwnPacers({ perSecond: 100, burst: 50, inFlight: 4 });

  const rpc = {
    async sendDwnRequest(req: { kind: string; dwnUrl: string; targetDid: string }) {
      timestamps.push(Date.now());
      attempt++;
      if (attempt === 1) {
        const err = new Error('Too Many Requests') as Error & { name: string; retryAfterSec: number };
        err.name = 'RateLimitError';
        err.retryAfterSec = 0; // floors to 500 ms inside extractRetryAfterMs
        refused = true;
        throw err;
      }
      if (attempt === 2 && req.kind === 'status429') {
        return { status: { code: 429, retryAfterMs: 500 } };
      }
      return { status: { code: 200 }, attempt };
    },
  };

  paceBrowserRpcClient(rpc, pacers);

  const startedAt = performance.now();
  const [first, second] = await Promise.all([
    rpc.sendDwnRequest({ kind: 'first', dwnUrl: 'https://cf-east.dwn.enbox.id', targetDid: 'did:dht:alice' }),
    rpc.sendDwnRequest({ kind: 'status429', dwnUrl: 'https://cf-east.dwn.enbox.id', targetDid: 'did:dht:alice' }),
  ]);

  assert.equal(refused, true);
  assert.equal(first.status.code, 200);
  assert.equal(second.status.code, 200);
  assert.ok(performance.now() - startedAt >= 420, 'wait window from 429 backoff is respected');
});

test('paceBrowserRpcClient never replays non-replayable ReadableStream or subscription requests on 429', async () => {
  let streamCalls = 0;
  let subCalls = 0;
  const rpc = {
    async sendDwnRequest(req: { dwnUrl: string; targetDid: string; data?: unknown; subscription?: unknown }) {
      if (req.subscription !== undefined) {
        subCalls++;
        const err = new Error('Too Many Requests') as Error & { name: string; retryAfterSec: number };
        err.name = 'RateLimitError';
        err.retryAfterSec = 0;
        throw err;
      }
      streamCalls++;
      return { status: { code: 429, retryAfterMs: 500 } };
    },
  };

  paceBrowserRpcClient(rpc, new DwnPacers({ perSecond: 100, burst: 20, inFlight: 4 }));

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  const streamReply = await rpc.sendDwnRequest({
    dwnUrl: 'https://cf-east.dwn.enbox.id',
    targetDid: 'did:dht:alice',
    data: stream,
  });
  assert.equal(streamReply.status.code, 429);
  assert.equal(streamCalls, 1);

  await assert.rejects(
    rpc.sendDwnRequest({
      dwnUrl: 'https://cf-east.dwn.enbox.id',
      targetDid: 'did:dht:alice',
      subscription: { onMessage: () => {} },
    }),
    (err: Error) => err.name === 'RateLimitError',
  );
  assert.equal(subCalls, 1);
});
