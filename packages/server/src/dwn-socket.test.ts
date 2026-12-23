import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';
import { DwnSocket, DwnSockets, SocketUnavailable } from './dwn-socket.js';

/** A DWN's socket side: answers each JSON-RPC frame as the test says. */
async function dwnSocketServer(answer: (frame: any, socket: ServerSocket) => unknown | Promise<unknown>) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const seen = { connections: 0, frames: [] as any[], headers: [] as Array<string | undefined> };
  server.on('connection', (socket, request) => {
    seen.connections++;
    seen.headers.push(request.headers.authorization);
    socket.on('message', async data => {
      const frame = JSON.parse(data.toString());
      seen.frames.push(frame);
      const reply = await answer(frame, socket);
      if (reply !== undefined && socket.readyState === socket.OPEN)
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, ...(reply as object) }));
    });
  });
  const port = (server.address() as AddressInfo).port;
  // A name that resolves nowhere: reaching the server proves the address given was used, not a second lookup.
  return {
    seen,
    url: new URL(`http://storage.invalid:${port}/dwn`),
    locate: async () => ({ address: '127.0.0.1', family: 4 as const }),
    close: () =>
      new Promise<void>(resolve => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

test('a request on a socket gets its own answer, at the address it was given, with answers arriving in any order', async () => {
  const dwn = await dwnSocketServer(async frame => {
    // The slow one is answered after the quick ones sent after it.
    if (frame.params.n === 0) await new Promise(resolve => setTimeout(resolve, 60));
    return { result: { reply: { status: { code: 200 }, n: frame.params.n } } };
  });
  const sockets = new DwnSockets();
  try {
    const socket = (await sockets.get(dwn.url, dwn.locate, { authorization: 'Bearer synthetic-endpoint-token' }))!;
    assert.ok(socket.usable);
    const answers = await Promise.all(
      [0, 1, 2, 3].map(n => socket.request('dwn.processMessage', { target: 'did:example:owner', n })),
    );
    assert.deepEqual(
      answers.map(answer => answer.result.reply.n),
      [0, 1, 2, 3],
    );
    assert.deepEqual(
      dwn.seen.frames.map(frame => [frame.jsonrpc, frame.method, typeof frame.id]),
      Array(4).fill(['2.0', 'dwn.processMessage', 'string']),
    );
    assert.equal(new Set(dwn.seen.frames.map(frame => frame.id)).size, 4);
    assert.deepEqual(dwn.seen.headers, ['Bearer synthetic-endpoint-token']);
    // The same endpoint and credential share one connection; a different credential does not.
    assert.equal(await sockets.get(dwn.url, dwn.locate, { authorization: 'Bearer synthetic-endpoint-token' }), socket);
    const [a, b] = await Promise.all([sockets.get(dwn.url, dwn.locate), sockets.get(dwn.url, dwn.locate)]);
    assert.equal(a, b);
    assert.notEqual(a, socket);
    assert.equal(dwn.seen.connections, 2);
    // An error from the DWN is an answer, not a failure of the socket.
    const refusing = await dwnSocketServer(() => ({
      error: { code: -50429, message: 'tenant rate limit exceeded', data: { retryAfterSec: 1 } },
    }));
    const refused = await (await sockets.get(refusing.url, refusing.locate))!.request('dwn.processMessage', {});
    assert.deepEqual(refused.error, {
      code: -50429,
      message: 'tenant rate limit exceeded',
      data: { retryAfterSec: 1 },
    });
    await refusing.close();
  } finally {
    sockets.closeAll();
    await dwn.close();
  }
});

test('a socket that goes silent, drops or cannot be opened says so, and the endpoint is left alone for a while', async () => {
  let mode: 'silent' | 'drop' | 'answer' = 'silent';
  const dwn = await dwnSocketServer((_frame, socket) => {
    if (mode === 'drop') socket.terminate();
    return mode === 'answer' ? { result: { reply: { status: { code: 200 } } } } : undefined;
  });
  const sockets = new DwnSockets({ responseTimeoutMs: 1000, coolOffMs: 150 });
  try {
    // Unanswered: the request and every other one on that socket fail as "use another way", and the socket is closed.
    const silent = (await sockets.get(dwn.url, dwn.locate))!;
    const started = performance.now();
    const [first, second] = await Promise.allSettled([
      silent.request('dwn.processMessage', {}),
      silent.request('dwn.processMessage', {}),
    ]);
    assert.ok(first.status === 'rejected' && first.reason instanceof SocketUnavailable);
    assert.ok(second.status === 'rejected' && second.reason instanceof SocketUnavailable);
    const elapsed = performance.now() - started;
    assert.ok(
      elapsed >= 900 && elapsed < 5000,
      `expected response timeout around 1000ms, got ${Math.round(elapsed)}ms`,
    );
    assert.equal(silent.usable, false);
    await assert.rejects(silent.request('dwn.processMessage', {}), SocketUnavailable);
    sockets.rest(dwn.url);
    assert.equal(await sockets.get(dwn.url, dwn.locate), undefined, 'not reconnected at once');
    await new Promise(resolve => setTimeout(resolve, 220));

    // Dropped by the DWN mid-request.
    mode = 'drop';
    const dropped = (await sockets.get(dwn.url, dwn.locate))!;
    await assert.rejects(dropped.request('dwn.processMessage', {}), SocketUnavailable);
    assert.equal(sockets.size, 0, 'a closed socket leaves the pool');

    // A request the caller gives up on is forgotten; the socket carries on.
    mode = 'silent';
    const kept = (await sockets.get(dwn.url, dwn.locate))!;
    const abort = new AbortController();
    const abandoned = kept.request('dwn.processMessage', {}, { signal: abort.signal });
    abort.abort(new Error('caller left'));
    await assert.rejects(abandoned, /caller left/);
    mode = 'answer';
    assert.equal((await kept.request('dwn.processMessage', {})).result.reply.status.code, 200);

    // Nothing listening, or a server that is not a DWN socket: no socket, and no second try straight away.
    let located = 0;
    const nowhere = new URL('http://storage.invalid:9/dwn');
    assert.equal(
      await sockets.get(nowhere, async () => {
        located++;
        return { address: '127.0.0.1', family: 4 };
      }),
      undefined,
    );
    assert.equal(
      await sockets.get(nowhere, async () => {
        located++;
        return { address: '127.0.0.1', family: 4 };
      }),
      undefined,
    );
    assert.equal(located, 1);
    // An address the caller refuses (private, reserved) is never connected to.
    assert.equal(
      await sockets.get(new URL('http://refused.invalid:9/dwn'), async () => {
        throw new Error('Cloud workers cannot connect to private addresses.');
      }),
      undefined,
    );
  } finally {
    sockets.closeAll();
    await dwn.close();
  }
});

test('an idle socket closes by itself, and closing them all leaves nothing open', async () => {
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
    const deadline = performance.now() + timeoutMs;
    while (!predicate() && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };
  const dwn = await dwnSocketServer(() => ({ result: { reply: { status: { code: 200 } } } }));
  const sockets = new DwnSockets({ idleMs: 300 });
  try {
    const socket = (await sockets.get(dwn.url, dwn.locate))!;
    await socket.request('dwn.processMessage', {});
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.ok(socket.usable, 'still within its idle time');
    await waitUntil(() => !socket.usable && sockets.size === 0);
    assert.equal(socket.usable, false);
    assert.equal(sockets.size, 0);
    // The next request opens a new one.
    const again = (await sockets.get(dwn.url, dwn.locate))!;
    assert.notEqual(again, socket);
    sockets.closeAll();
    assert.equal(again.usable, false);
    assert.equal(sockets.size, 0);
    assert.equal(dwn.seen.connections, 2);
    // Constructing one directly is equally bounded.
    const direct = await DwnSocket.connect(
      new URL(dwn.url.href.replace('http:', 'ws:')),
      await dwn.locate(),
      {},
      { idleMs: 120 },
      () => {},
    );
    await waitUntil(() => !direct.usable);
    assert.equal(direct.usable, false);
  } finally {
    sockets.closeAll();
    await dwn.close();
  }
});

test('closeAll aborts in-flight opening sockets and restingUntil is bounded at 256 entries', async () => {
  const { createServer } = await import('node:http');
  // 1. In-flight locate(): closeAll() while locate() is pending prevents connecting afterwards.
  let resolveLocate!: (addr: { address: string; family: 4 }) => void;
  const sockets = new DwnSockets();
  const dwn = await dwnSocketServer(() => ({ result: { reply: { status: { code: 200 } } } }));
  try {
    const pendingLocate = sockets.get(
      dwn.url,
      () =>
        new Promise(resolve => {
          resolveLocate = resolve;
        }),
    );
    sockets.closeAll();
    resolveLocate({ address: '127.0.0.1', family: 4 });
    assert.equal(await pendingLocate, undefined);
    assert.equal(sockets.size, 0);
    assert.equal(dwn.seen.connections, 0, 'in-flight locate aborted by closeAll must not open a WebSocket');

    // 2. In-flight WebSocket upgrade handshake: closeAll() terminates the pending upgrade socket.
    let upgradeReceived!: () => void;
    const upgradeStarted = new Promise<void>(resolve => {
      upgradeReceived = resolve;
    });
    const stalledSockets = new Set<import('node:stream').Duplex>();
    const stallingServer = createServer();
    stallingServer.on('upgrade', (_req, socket) => {
      stalledSockets.add(socket);
      upgradeReceived();
    });
    await new Promise<void>(resolve => stallingServer.listen(0, '127.0.0.1', resolve));
    const stallPort = (stallingServer.address() as AddressInfo).port;
    const stallUrl = new URL(`http://stalled.invalid:${stallPort}/dwn`);
    try {
      const opening = sockets.get(stallUrl, async () => ({ address: '127.0.0.1', family: 4 }));
      await upgradeStarted;
      sockets.closeAll();
      assert.equal(await opening, undefined);
      assert.equal(sockets.size, 0);
      assert.equal(sockets.restingSize, 0, 'closeAll abort must not poison restingUntil');
    } finally {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>(resolve => stallingServer.close(() => resolve()));
    }

    // 3. restingUntil is bounded at 256 entries regardless of attacker-controlled DWN URLs.
    for (let i = 0; i < 320; i++) {
      sockets.rest(new URL(`https://attacker-${i}.example/dwn`));
    }
    assert.equal(sockets.restingSize, 256);
  } finally {
    sockets.closeAll();
    await dwn.close();
  }
});
