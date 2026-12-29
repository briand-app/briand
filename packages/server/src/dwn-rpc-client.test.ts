import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { parseHttpDwnRpcRequestBody } from '@enbox/dwn-clients';
import { MAX_REPLAYABLE_UPLOAD_BYTES, PublicDwnRpcClient } from './dwn-rpc-client.js';
import { DwnEndpointError, normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from './dwn-endpoints.js';
import { findModule } from '@briand/shared/module-directory';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

const GOALS_BUNDLE = findModule('goals')!.bundle;
const GOALS_PROTOCOL_URI = GOALS_BUNDLE.definition.module;

const publicAddress = { address: '93.184.216.34', family: 4 as const };
const readRequest = {
  dwnUrl: 'https://personal-storage.example:8443/api/dwn',
  targetDid: 'did:example:owner',
  message: { descriptor: { interface: 'Records', method: 'Read', messageTimestamp: '2026-01-01T00:00:00.000000Z' } },
};
async function envelope(init: RequestInit) {
  return parseHttpDwnRpcRequestBody(new Response(init.body).body!);
}

test('DWN discovery accepts arbitrary wallet providers, custom ports and paths without a host registry', async () => {
  const endpoints = ['https://person.example:8443/storage/', 'https://another-provider.example/dwn'];
  const discovered = await resolveOwnerDwnEndpoints('did:example:owner', {
    resolve: async () => ({
      didDocument: {
        id: 'did:example:owner',
        service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: endpoints }],
      },
    }),
  } as any);
  assert.deepEqual(
    discovered,
    endpoints.map(url => url.replace(/\/$/, '')),
  );
  assert.throws(() => normalizeDwnEndpoints(['https://user:password@person.example']), DwnEndpointError);
  assert.throws(() => normalizeDwnEndpoints(['https://person.example/?token=secret']), DwnEndpointError);
});

test('provider-neutral RPC preserves framed data and streamed reads and scopes bearer tokens to the exact endpoint', async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const rpc = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    transport: async (url, address, init) => {
      assert.deepEqual(address, publicAddress);
      assert.equal(init.redirect, 'error');
      calls.push({ url: url.href, auth: new Headers(init.headers).get('authorization') });
      if (!init.body) return Response.json({ server: 'owner-hosted-dwn', maxFileSize: 100000, webSocketSupport: true });
      const request = await envelope(init);
      if (request.dataStream) assert.equal(await new Response(request.dataStream).text(), 'encrypted upload bytes');
      return new Response('encrypted response bytes', {
        headers: {
          'dwn-response': JSON.stringify({
            id: request.jsonRpcRequest.id,
            result: { reply: { status: { code: 200 }, entry: { recordId: 'example-record' } } },
          }),
        },
      });
    },
  });
  try {
    rpc.setDwnEndpointBearerToken(readRequest.dwnUrl, 'synthetic-endpoint-token');
    assert.equal((await rpc.getServerInfo(readRequest.dwnUrl)).webSocketSupport, false);
    const reply = await rpc.sendDwnRequest({ ...readRequest, data: new Blob(['encrypted upload bytes']) });
    assert.equal(await new Response(reply.entry!.data as any).text(), 'encrypted response bytes');
    const other = await rpc.sendDwnRequest({ ...readRequest, dwnUrl: 'https://different-provider.example/dwn' });
    await other.entry!.data!.cancel();
    await assert.rejects(
      rpc.applyReplicatedMessage({ ...readRequest, message: readRequest.message as any }),
      /not supported/,
    );
    assert.equal(calls[0].url, readRequest.dwnUrl + '/info');
    assert.equal(calls[0].auth, 'Bearer synthetic-endpoint-token');
    assert.equal(calls[2].auth, null);
  } finally {
    await rpc.close();
  }
});

/** A DWN that limits each account as @enbox/dwn-server does: a token bucket, refusing with 429 and the wait in whole seconds. */
function limitedDwn(perSecond: number, burst: number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const seen = { accepted: 0, refused: 0, bodies: [] as string[] };
  const transport = async (_url: URL, _address: unknown, init: RequestInit) => {
    const request = await envelope(init);
    const target = (request.jsonRpcRequest.params as { target: string }).target;
    const bucket = buckets.get(target) ?? { tokens: burst, at: Date.now() };
    buckets.set(target, bucket);
    const now = Date.now();
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1000) * perSecond);
    bucket.at = now;
    if (bucket.tokens < 1) {
      seen.refused++;
      const retryAfterSec = Math.ceil(Math.ceil(((1 - bucket.tokens) / perSecond) * 1000) / 1000);
      return Response.json(
        {
          id: request.jsonRpcRequest.id,
          error: {
            code: -50429,
            message: `tenant rate limit exceeded, retry after ${retryAfterSec}s`,
            data: { retryAfterSec },
          },
        },
        { status: 429, headers: { 'retry-after': String(retryAfterSec) } },
      );
    }
    bucket.tokens -= 1;
    seen.accepted++;
    if (request.dataStream) seen.bodies.push(await new Response(request.dataStream).text());
    await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 20));
    return Response.json({ id: request.jsonRpcRequest.id, result: { reply: { status: { code: 200 } } } });
  };
  return { seen, transport };
}

test('a save’s worth of requests is never refused by a DWN at its default limits', async () => {
  // Live, saving nine records sent about 220 requests as fast as they came, and the DWN refused them in bursts.
  const dwn = limitedDwn(20, 50);
  const rpc = new PublicDwnRpcClient({ dnsLookup: async () => [publicAddress], transport: dwn.transport });
  const target = { ...readRequest, dwnUrl: 'https://default-limits.example/dwn' };
  try {
    const replies = await Promise.all(Array.from({ length: 90 }, () => rpc.sendDwnRequest(target)));
    assert.ok(replies.every(reply => reply.status.code === 200));
    assert.equal(dwn.seen.refused, 0, 'the DWN had no reason to refuse anything');
    assert.equal(dwn.seen.accepted, 90);
    // Another account at the same DWN has its own allowance and is not held up behind this one.
    const started = performance.now();
    assert.equal((await rpc.sendDwnRequest({ ...target, targetDid: 'did:example:someone-else' })).status.code, 200);
    assert.ok(performance.now() - started < 1_000);
  } finally {
    await rpc.close();
  }
});

test('a DWN set stricter than expected is obeyed, and the caller only ever sees the answers', async () => {
  const dwn = limitedDwn(4, 4);
  const rpc = new PublicDwnRpcClient({ dnsLookup: async () => [publicAddress], transport: dwn.transport });
  const target = { ...readRequest, dwnUrl: 'https://strict-limits.example/dwn' };
  try {
    // Writes carry their record; one that is refused is sent again whole.
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_unused, index) =>
        rpc.sendDwnRequest({ ...target, data: new Blob([`encrypted record ${index}`]) }),
      ),
    );
    assert.ok(
      replies.every(reply => reply.status.code === 200),
      'every request is answered',
    );
    assert.ok(dwn.seen.refused > 0, 'this DWN did refuse some');
    assert.deepEqual(
      [...dwn.seen.bodies].sort(),
      Array.from({ length: 10 }, (_unused, index) => `encrypted record ${index}`).sort(),
      'each record arrived once, complete',
    );

    // A body that can be read only once is never sent twice: its refusal is reported as the DWN gave it.
    await Promise.all(Array.from({ length: 6 }, () => rpc.sendDwnRequest(target).catch(() => undefined)));
    let sent = 0;
    const once = new PublicDwnRpcClient({
      dnsLookup: async () => [publicAddress],
      transport: async (_url, _address, init) => {
        sent++;
        return Response.json(
          {
            id: (await envelope(init)).jsonRpcRequest.id,
            error: { code: -50429, message: 'tenant rate limit exceeded', data: { retryAfterSec: 1 } },
          },
          { status: 429, headers: { 'retry-after': '1' } },
        );
      },
    });
    await assert.rejects(
      once.sendDwnRequest({
        ...target,
        dwnUrl: 'https://single-read.example/dwn',
        data: new Blob([new Uint8Array(MAX_REPLAYABLE_UPLOAD_BYTES + 64)]).stream() as any,
      }),
      (error: Error) => error.name === 'RateLimitError',
    );
    assert.equal(sent, 1);
    await once.close();

    // An answer about the request itself (not allowed, malformed) is final: asking again cannot change it.
    sent = 0;
    const firm = new PublicDwnRpcClient({
      dnsLookup: async () => [publicAddress],
      transport: async (_url, _address, init) => {
        sent++;
        return Response.json({
          id: (await envelope(init)).jsonRpcRequest.id,
          error: { code: -50400, message: 'Bad request.' },
        });
      },
    });
    await assert.rejects(
      firm.sendDwnRequest({ ...target, dwnUrl: 'https://firm-storage.example/dwn' }),
      /could not complete the request/,
    );
    assert.equal(sent, 1);
    await firm.close();

    // A fault that passes (the DWN's gateway answering for it) is sent again; the caller sees the answer.
    sent = 0;
    const flaky = new PublicDwnRpcClient({
      dnsLookup: async () => [publicAddress],
      transport: async (_url, _address, init) => {
        if (++sent < 3) return new Response('bad gateway', { status: 502 });
        return Response.json({
          id: (await envelope(init)).jsonRpcRequest.id,
          result: { reply: { status: { code: 202 } } },
        });
      },
    });
    assert.equal(
      (await flaky.sendDwnRequest({ ...target, dwnUrl: 'https://flaky-gateway.example/dwn' })).status.code,
      202,
    );
    assert.equal(sent, 3);
    await flaky.close();
  } finally {
    await rpc.close();
  }
});

test('DWN requests block private addresses, redirects and DNS rebinding without imposing a provider allowlist', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
    let sent = false;
    const rpc = new PublicDwnRpcClient({
      dnsLookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      transport: async () => {
        sent = true;
        return Response.json({});
      },
    });
    await assert.rejects(rpc.sendDwnRequest(readRequest), /private, local or reserved/);
    assert.equal(sent, false);
    await rpc.close();
  }
  let queries = 0,
    connections = 0;
  const rebound = new PublicDwnRpcClient({
    dnsLookup: async () => (++queries === 1 ? [publicAddress] : [{ address: '10.0.0.1', family: 4 }]),
    transport: async (_url, address, init) => {
      connections++;
      assert.deepEqual(address, publicAddress);
      const { jsonRpcRequest } = await envelope(init);
      return Response.json({ id: jsonRpcRequest.id, result: { reply: { status: { code: 404 } } } });
    },
  });
  assert.equal((await rebound.sendDwnRequest(readRequest)).status.code, 404);
  await assert.rejects(rebound.sendDwnRequest(readRequest), /private, local or reserved/);
  assert.equal(connections, 1);
  await rebound.close();
  const redirect = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    transport: async () =>
      new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
  });
  await assert.rejects(redirect.sendDwnRequest(readRequest), /redirects are not followed/);
  await redirect.close();
});

test('the public transport round-trips real encrypted DWN records for an unregistered provider name', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  await f.approveModule(GOALS_BUNDLE);
  const original = f.rpc.sendDwnRequest.bind(f.rpc);
  let requests = 0;
  const rpc = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    transport: async (url, _address, init) => {
      requests++;
      const { jsonRpcRequest, dataStream } = await envelope(init);
      const params = jsonRpcRequest.params as any;
      const reply = await original({
        dwnUrl: url.href,
        targetDid: params.target,
        message: params.message,
        data: dataStream,
      });
      const entry = (reply as any).entry ?? (reply as any).record;
      if (entry?.data) {
        const { data, ...metadata } = entry;
        return new Response(data instanceof Readable ? (Readable.toWeb(data) as ReadableStream<Uint8Array>) : data, {
          headers: {
            'dwn-response': JSON.stringify({
              id: jsonRpcRequest.id,
              result: { reply: { ...reply, [(reply as any).entry ? 'entry' : 'record']: metadata } },
            }),
          },
        });
      }
      return Response.json({ id: jsonRpcRequest.id, result: { reply } });
    },
  });
  f.rpc.sendDwnRequest = request => rpc.sendDwnRequest(request);
  try {
    const { enbox } = await f.acquire();
    const created = await enbox.dwn.records.write({
      from: enbox.connectedDid,
      module: GOALS_PROTOCOL_URI,
      modulePath: 'goal',
      schema: GOALS_BUNDLE.definition.types.goal.schema,
      dataFormat: 'application/json',
      data: new Blob([JSON.stringify({ name: 'PROVIDER', state: 'active' })], { type: 'application/json' }),
    });
    assert.equal(created.status.code, 202);
    assert.ok(created.record?.encryption);
    const read = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId: created.record!.id, module: GOALS_PROTOCOL_URI },
    });
    assert.equal(read.status.code, 200);
    assert.deepEqual(await read.record!.data.json(), { name: 'PROVIDER', state: 'active' });
    assert.ok(requests > 3, 'Grant hydration, query and record data must use the new transport.');
  } finally {
    await rpc.close();
    await f.close();
  }
});

test('HTTP JSON-RPC TooManyRequests honors retryAfterSec and unconsumed bodies clean up', async () => {
  const ok = (id: unknown) => Response.json({ id, result: { reply: { status: { code: 200 } } } });
  let rateCalls = 0;
  let cancelled = 0;
  const rpc = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    transport: async (url, _a, init) => {
      const { id } = (await envelope(init)).jsonRpcRequest;
      if (String(url).includes('rl.') && ++rateCalls === 1)
        return Response.json({ id, error: { code: -50429, data: { retryAfterSec: 2 } } });
      if (String(url).includes('bad.')) {
        const headers = { 'dwn-response': JSON.stringify({ id, result: { reply: { status: { code: 200 } } } }) };
        return new Response(new ReadableStream({ cancel: () => void cancelled++ }), { headers });
      }
      return ok(id);
    },
  });
  try {
    const t0 = performance.now();
    const r = await rpc.sendDwnRequest({ ...readRequest, dwnUrl: 'https://rl.example/dwn' });
    assert.ok(r.status.code === 200 && rateCalls === 2 && performance.now() - t0 >= 1850);
    await assert.rejects(
      rpc.sendDwnRequest({ ...readRequest, dwnUrl: 'https://bad.example/dwn' }),
      /invalid record stream/,
    );
    assert.deepEqual([cancelled, (rpc as any).controllers.size], [1, 0]);
  } finally {
    await rpc.close();
  }
});

test('PublicDwnRpcClient buffers replayable ReadableStream payloads <= 4 MiB across 429/503 retries and fails fast on 507', async () => {
  let attempts = 0;
  const rpc = new PublicDwnRpcClient({
    allowLoopback: true,
    dnsLookup: async () => [publicAddress],
    transport: async (_url, _address, init) => {
      attempts++;
      const parsed = await envelope(init);
      const bodyText = parsed.dataStream ? await new Response(parsed.dataStream).text() : '';
      assert.equal(bodyText, 'stream-chunk-one-stream-chunk-two');
      if (attempts === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      if (attempts === 2) return new Response('unavailable', { status: 503 });
      return Response.json({
        id: parsed.jsonRpcRequest.id,
        result: { reply: { status: { code: 202, detail: 'Accepted' } } },
      });
    },
  });

  let storageFullAttempts = 0;
  const fullRpc = new PublicDwnRpcClient({
    allowLoopback: true,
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
      message: {
        descriptor: { interface: 'Records', method: 'Write', messageTimestamp: '2026-01-01T00:00:00.000000Z' },
      },
      data: stream,
    });
    assert.equal(attempts, 3);
    assert.equal(reply.status.code, 202);

    await assert.rejects(
      fullRpc.sendDwnRequest({
        dwnUrl: 'https://dwn-full.example/dwn',
        targetDid: 'did:example:owner',
        message: {
          descriptor: { interface: 'Records', method: 'Write', messageTimestamp: '2026-01-01T00:00:00.000000Z' },
        },
      }),
      (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 507,
    );
    assert.equal(storageFullAttempts, 1);
  } finally {
    await rpc.close();
    await fullRpc.close();
  }
});
