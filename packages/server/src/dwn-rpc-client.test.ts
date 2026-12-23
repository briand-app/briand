import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import { parseHttpDwnRpcRequestBody } from '@enbox/dwn-clients';
import { MAX_REPLAYABLE_UPLOAD_BYTES, PublicDwnRpcClient, dwnTransportCounts } from './dwn-rpc-client.js';
import { DwnSockets } from './dwn-socket.js';
import { DwnEndpointError, normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from './dwn-endpoints.js';
import { findModule } from '@briand/shared/module-directory';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

const GOALS_BUNDLE = findModule('goals')!.bundle;
const GOALS_PROTOCOL_URI = GOALS_BUNDLE.definition.module;

const publicAddress = { address: '93.184.216.34', family: 4 as const };
const readRequest = {
  dwnUrl: 'https://personal-storage.example:8443/api/dwn',
  targetDid: 'did:example:owner',
  message: { descriptor: { interface: 'Records', method: 'Read' } },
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
      if (request.jsonRpcRequest.method === 'dwn.applyReplicatedMessage')
        return Response.json({
          id: request.jsonRpcRequest.id,
          result: { result: { kind: 'Duplicate', materialized: true } },
        });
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
    const replicated = await rpc.applyReplicatedMessage({ ...readRequest, message: readRequest.message as any });
    assert.deepEqual(replicated, { kind: 'Duplicate', materialized: true });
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

test('requests without record data travel on the DWN’s socket, writes and reads over HTTP, and the records are the same', async () => {
  // A real DWN processes every message; only the way it arrives differs.
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  await f.approveModule(GOALS_BUNDLE);
  const dwn = f.rpc.sendDwnRequest.bind(f.rpc);
  const kind = (message: any) => `${message.descriptor.interface}${message.descriptor.method}`;
  const overSocket: string[] = [],
    overHttp: string[] = [];
  const socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => socketServer.once('listening', resolve));
  socketServer.on('connection', socket =>
    socket.on('message', async data => {
      const frame = JSON.parse(data.toString());
      overSocket.push(kind(frame.params.message));
      const reply = await dwn({ dwnUrl: f.endpoint, targetDid: frame.params.target, message: frame.params.message });
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { reply } }));
    }),
  );
  const local = `http://localhost:${(socketServer.address() as AddressInfo).port}/dwn`;
  const sockets = new DwnSockets();
  const rpc = new PublicDwnRpcClient({
    allowLoopback: true,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    sockets,
    transport: async (_url, _address, init) => {
      if (!init.body) return Response.json({ server: 'test-dwn', webSocketSupport: true });
      const { jsonRpcRequest, dataStream } = await envelope(init);
      const params = jsonRpcRequest.params as any;
      overHttp.push(kind(params.message));
      const reply = await dwn({
        dwnUrl: f.endpoint,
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
  f.rpc.sendDwnRequest = request => rpc.sendDwnRequest({ ...request, dwnUrl: local });
  const before = { ...dwnTransportCounts };
  try {
    const { enbox } = await f.acquire();
    const goal = { name: 'SOCK', state: 'active' };
    const created = await enbox.dwn.records.write({
      from: enbox.connectedDid,
      module: GOALS_PROTOCOL_URI,
      modulePath: 'goal',
      schema: GOALS_BUNDLE.definition.types.goal.schema,
      dataFormat: 'application/json',
      data: new Blob([JSON.stringify(goal)]),
    } as any);
    assert.equal(created.status.code, 202);
    overSocket.length = 0;
    overHttp.length = 0;

    // A query has no record data in either direction: it goes on the socket, and finds the record.
    const listed = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: { module: GOALS_PROTOCOL_URI, modulePath: 'goal' },
    } as any);
    assert.equal(listed.status.code, 200);
    assert.deepEqual(await Promise.all((listed.records ?? []).map(record => record.data.json())), [goal]);
    assert.ok(
      overSocket.includes('RecordsQuery'),
      `the query went on the socket: socket ${overSocket.join(',')} | http ${overHttp.join(',')}`,
    );
    assert.ok(!overHttp.includes('RecordsQuery'));

    // A read returns the record itself and a write carries it: both stay on HTTP.
    const read = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId: created.record!.id, module: GOALS_PROTOCOL_URI },
    } as any);
    assert.equal(read.status.code, 200);
    assert.deepEqual(await read.record!.data.json(), goal);
    const second = await enbox.dwn.records.write({
      from: enbox.connectedDid,
      module: GOALS_PROTOCOL_URI,
      modulePath: 'goal',
      schema: GOALS_BUNDLE.definition.types.goal.schema,
      dataFormat: 'application/json',
      data: new Blob([JSON.stringify({ name: 'HTTP', state: 'active' })]),
    } as any);
    assert.equal(second.status.code, 202);
    assert.ok(overHttp.includes('RecordsRead') && overHttp.includes('RecordsWrite'));
    assert.ok(
      !overSocket.includes('RecordsWrite') && !overSocket.includes('RecordsRead'),
      `no record data on the socket: ${overSocket.join(',')}`,
    );
    assert.ok(dwnTransportCounts.socket > before.socket && dwnTransportCounts.http > before.http);

    // The socket goes away. The next query is answered over HTTP, and says the same.
    for (const client of socketServer.clients) client.terminate();
    await new Promise<void>(resolve => socketServer.close(() => resolve()));
    overSocket.length = 0;
    overHttp.length = 0;
    const fallback = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: { module: GOALS_PROTOCOL_URI, modulePath: 'goal' },
    } as any);
    assert.equal(fallback.status.code, 200);
    assert.deepEqual(
      (await Promise.all((fallback.records ?? []).map(record => record.data.json())))
        .map(data => (data as { name: string }).name)
        .sort(),
      ['HTTP', 'SOCK'],
    );
    assert.ok(overHttp.includes('RecordsQuery') && !overSocket.length);
    assert.equal(sockets.size, 0);
  } finally {
    sockets.closeAll();
    await rpc.close();
    socketServer.close();
    await f.close();
  }
});

test('a socket obeys the DWN’s limits like HTTP does, and is never opened to an address HTTP would refuse', async () => {
  let refuse = 2;
  const frames: any[] = [];
  const socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => socketServer.once('listening', resolve));
  socketServer.on('connection', socket =>
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          ...(refuse-- > 0
            ? {
                error: {
                  code: -50429,
                  message: 'tenant rate limit exceeded, retry after 1s',
                  data: { retryAfterSec: 1 },
                },
              }
            : { result: { reply: { status: { code: 200 }, entries: [] } } }),
        }),
      );
    }),
  );
  const local = `http://localhost:${(socketServer.address() as AddressInfo).port}/dwn`;
  const query = {
    dwnUrl: local,
    targetDid: 'did:example:owner',
    message: { descriptor: { interface: 'Records', method: 'Query', filter: {} } },
  } as any;
  const sockets = new DwnSockets();
  let http = 0;
  const rpc = new PublicDwnRpcClient({
    allowLoopback: true,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    sockets,
    transport: async (_url, _address, init) => {
      if (!init.body) return Response.json({ webSocketSupport: true });
      http++;
      return Response.json({
        id: (await envelope(init)).jsonRpcRequest.id,
        result: { reply: { status: { code: 200 } } },
      });
    },
  });
  try {
    // Refused for rate twice on the socket: it waits the time the DWN gave and asks again on the socket.
    const started = performance.now();
    assert.equal((await rpc.sendDwnRequest(query)).status.code, 200);
    assert.equal(frames.length, 3);
    assert.equal(http, 0, 'a refusal for rate is not dodged by switching to HTTP');
    assert.ok(performance.now() - started >= 1850, 'the DWN’s wait was observed in full, twice');
    // The frame is what @enbox/dwn-clients sends: a JSON-RPC request for dwn.processMessage with target and message.
    assert.deepEqual(Object.keys(frames[0]).sort(), ['id', 'jsonrpc', 'method', 'params']);
    assert.deepEqual(
      [frames[0].jsonrpc, frames[0].method, frames[0].params.target, frames[0].params.message.descriptor.method],
      ['2.0', 'dwn.processMessage', 'did:example:owner', 'Query'],
    );

    // A DWN that does not offer sockets is never sent one, and HTTP alone is used when sockets are turned off.
    const plain = new PublicDwnRpcClient({
      allowLoopback: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      sockets,
      transport: async (_url, _address, init) => {
        if (!init.body) return Response.json({ webSocketSupport: false });
        http++;
        return Response.json({
          id: (await envelope(init)).jsonRpcRequest.id,
          result: { reply: { status: { code: 200 } } },
        });
      },
    });
    frames.length = 0;
    http = 0;
    assert.equal(
      (await plain.sendDwnRequest({ ...query, dwnUrl: local.replace('/dwn', '/no-sockets') })).status.code,
      200,
    );
    const off = new PublicDwnRpcClient({
      allowLoopback: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      sockets: false,
      transport: async (_url, _address, init) => {
        http++;
        return Response.json({
          id: (await envelope(init)).jsonRpcRequest.id,
          result: { reply: { status: { code: 200 } } },
        });
      },
    });
    assert.equal((await off.sendDwnRequest(query)).status.code, 200);
    assert.deepEqual([frames.length, http], [0, 2]);
    await plain.close();
    await off.close();

    // A name that first resolves somewhere public and then somewhere private is refused, not connected to.
    let lookups = 0,
      reached = false;
    const guarded = new DwnSockets();
    const rebound = new PublicDwnRpcClient({
      dnsLookup: async () => (++lookups === 1 ? [publicAddress] : [{ address: '10.0.0.1', family: 4 }]),
      sockets: guarded,
      transport: async (_url, _address, init) => {
        if (!init.body) return Response.json({ webSocketSupport: true });
        reached = true;
        return Response.json({});
      },
    });
    await assert.rejects(
      rebound.sendDwnRequest({ ...query, dwnUrl: 'https://rebinding-storage.example/dwn' }),
      DwnEndpointError,
    );
    assert.equal(reached, false);
    assert.equal(guarded.size, 0);
    await rebound.close();
  } finally {
    sockets.closeAll();
    await rpc.close();
    await new Promise<void>(resolve => {
      for (const client of socketServer.clients) client.terminate();
      socketServer.close(() => resolve());
    });
  }
});

test('HTTP JSON-RPC TooManyRequests honors retryAfterSec, closing one client does not poison shared socket support, and unconsumed bodies + controllers are cleaned up', async () => {
  // 1. HTTP 200 JSON-RPC TooManyRequests uses parsed.error.data.retryAfterSec (not hardcoded 1s).
  let rateCalls = 0;
  const rateRpc = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    sockets: false,
    transport: async (_url, _address, init) => {
      rateCalls++;
      const { jsonRpcRequest } = await envelope(init);
      if (rateCalls === 1) {
        return Response.json({
          id: jsonRpcRequest.id,
          error: { code: -50429, message: 'slow down', data: { retryAfterSec: 2 } },
        });
      }
      return Response.json({ id: jsonRpcRequest.id, result: { reply: { status: { code: 200 } } } });
    },
  });
  try {
    const started = performance.now();
    const reply = await rateRpc.sendDwnRequest({
      ...readRequest,
      dwnUrl: 'https://jsonrpc-ratelimit.example/dwn',
    });
    assert.equal(reply.status.code, 200);
    assert.equal(rateCalls, 2);
    assert.ok(
      performance.now() - started >= 1850,
      'must wait retryAfterSec=2s from parsed.error.data instead of hardcoded 1s',
    );
  } finally {
    await rateRpc.close();
  }

  // 2. Closing client A while shared /info probe is in flight must not abort the probe or poison sharedSocketSupport.
  let releaseInfo!: () => void;
  let infoStarted!: () => void;
  const infoInFlight = new Promise<void>(resolve => {
    infoStarted = resolve;
  });
  const infoGate = new Promise<void>(resolve => {
    releaseInfo = resolve;
  });
  const socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => socketServer.once('listening', resolve));
  let socketFrames = 0;
  socketServer.on('connection', socket => {
    socket.on('message', data => {
      socketFrames++;
      const frame = JSON.parse(data.toString());
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { reply: { status: { code: 200 } } } }));
    });
  });
  const sharedUrl = `http://localhost:${(socketServer.address() as AddressInfo).port}/shared-probe`;
  let infoCalls = 0;
  const transport = async (_url: URL, _address: unknown, init: RequestInit) => {
    if (!init.body) {
      infoCalls++;
      infoStarted();
      await infoGate;
      if (init.signal?.aborted) throw init.signal.reason ?? new Error('aborted');
      return Response.json({ webSocketSupport: true });
    }
    const { jsonRpcRequest } = await envelope(init);
    return Response.json({ id: jsonRpcRequest.id, result: { reply: { status: { code: 200 } } } });
  };
  const sharedSockets = new DwnSockets();
  // Explicitly pass sockets=undefined (uses sharedSockets & sharedSocketSupport) by temporarily not providing transport?
  // Wait: options.transport disables default sharedSockets unless sockets is passed. Passing the same shared client
  // with a fresh per-test sharedSockets tests per-client close cleanup; to test sharedSocketSupport directly we
  // inspect offersSockets via two clients sharing the same sockets/support map.
  const clientA = new PublicDwnRpcClient({
    allowLoopback: true,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    sockets: sharedSockets,
    transport,
  });
  const clientB = new PublicDwnRpcClient({
    allowLoopback: true,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    sockets: sharedSockets,
    transport,
  });
  // Point both at the module-level sharedSocketSupport (same as production default when transport is unset)
  const sharedMap = (
    new PublicDwnRpcClient({ allowLoopback: true }) as unknown as { socketSupport: Map<string, unknown> }
  ).socketSupport;
  (clientA as unknown as { socketSupport: Map<string, unknown> }).socketSupport = sharedMap;
  (clientB as unknown as { socketSupport: Map<string, unknown> }).socketSupport = sharedMap;
  try {
    const query = {
      dwnUrl: sharedUrl,
      targetDid: 'did:example:owner',
      message: { descriptor: { interface: 'Records', method: 'Query', filter: {} } },
    } as any;
    const reqA = clientA.sendDwnRequest(query).catch(() => undefined);
    await infoInFlight;
    // Close client A while /info probe is still pending.
    await clientA.close();
    releaseInfo();
    await reqA;

    const resB = await clientB.sendDwnRequest(query);
    assert.equal(resB.status.code, 200);
    assert.equal(infoCalls, 1, 'shared /info probe must finish once without being aborted by clientA.close()');
    assert.ok(socketFrames >= 1, 'client B must still use WebSocket because sharedSocketSupport was not poisoned');
  } finally {
    releaseInfo();
    sharedSockets.closeAll();
    await clientA.close();
    await clientB.close();
    await new Promise<void>(resolve => {
      for (const client of socketServer.clients) client.terminate();
      socketServer.close(() => resolve());
    });
  }

  // 3. socketSupport is bounded at 256 entries, and unconsumed response bodies + controllers are released cleanly.
  let cancelledCount = 0;
  const boundedRpc = new PublicDwnRpcClient({
    dnsLookup: async () => [publicAddress],
    sockets: new DwnSockets(),
    transport: async (_url, _address, init) => {
      if (!init.body) return Response.json({ webSocketSupport: false });
      const { jsonRpcRequest } = await envelope(init);
      if (String(_url).includes('bad-stream')) {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelledCount++;
          },
        });
        return new Response(body, {
          headers: {
            'dwn-response': JSON.stringify({
              id: jsonRpcRequest.id,
              result: { reply: { status: { code: 200 } } }, // missing entry -> invalid record stream
            }),
          },
        });
      }
      return Response.json({ id: jsonRpcRequest.id, result: { reply: { status: { code: 200 } } } });
    },
  });
  try {
    for (let i = 0; i < 270; i++) {
      await boundedRpc.sendDwnRequest({
        dwnUrl: `https://bounded-${i}.example/dwn`,
        targetDid: 'did:example:owner',
        message: { descriptor: { interface: 'Records', method: 'Query', filter: {} } },
      } as any);
    }
    const supportMap = (boundedRpc as unknown as { socketSupport: Map<string, unknown> }).socketSupport;
    assert.equal(supportMap.size, 256, 'socketSupport must be capped at 256 entries');

    await assert.rejects(
      boundedRpc.sendDwnRequest({ ...readRequest, dwnUrl: 'https://bad-stream.example/dwn' }),
      /invalid record stream/,
    );
    assert.equal(cancelledCount, 1, 'unconsumed response.body must be cancelled on invalid stream error');
    const controllers = (boundedRpc as unknown as { controllers: Set<AbortController> }).controllers;
    assert.equal(controllers.size, 0, 'controllers set must be empty after completed/failed requests');
  } finally {
    await boundedRpc.close();
  }
});
