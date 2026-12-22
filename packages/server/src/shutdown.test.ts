import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { shutdownServer } from './shutdown.js';

test('shutdown drains the active response before waiting for record writes and closing storage', async () => {
  const events: string[] = [];
  let finish!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => {
    started = resolve;
  });
  const server = createServer((_req, res) => {
    started();
    finish = () => {
      events.push('response');
      res.end('saved');
    };
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const request = fetch(`http://127.0.0.1:${port}`);
  await waiting;
  const stop = shutdownServer(
    server,
    async () => {
      events.push('record-writes');
      return true;
    },
    async () => {
      events.push('close-storage');
    },
    1000,
  );
  assert.deepEqual(events, []);
  finish();
  assert.equal(await (await request).text(), 'saved');
  await stop;
  assert.deepEqual(events, ['response', 'record-writes', 'close-storage']);
});

test('shutdown disconnects a stuck response at its deadline before giving writes a final grace', async () => {
  const events: string[] = [];
  let started!: () => void;
  const waiting = new Promise<void>(resolve => {
    started = resolve;
  });
  const server = createServer((_req, res) => {
    res.write('partial');
    started();
  });
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const request = fetch(`http://127.0.0.1:${port}`)
    .then(r => r.text())
    .catch(() => 'disconnected');
  await waiting;
  await shutdownServer(
    server,
    async timeout => {
      assert.equal(timeout, 10_000);
      events.push('record-writes');
      return true;
    },
    async () => {
      events.push('close-storage');
    },
    25,
  );
  assert.equal(await request, 'disconnected');
  assert.deepEqual(events, ['record-writes', 'close-storage']);
});
