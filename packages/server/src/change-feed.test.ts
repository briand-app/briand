import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Response } from 'express';
import { ChangeFeed, OwnerChangeListeners } from './change-feed.js';

/** Just enough of an Express response to observe what the feed writes. */
function fakeResponse(options: { buffered?: number } = {}) {
  const emitter = new EventEmitter();
  const frames: string[] = [];
  const res = {
    writableEnded: false,
    writableLength: options.buffered ?? 0,
    status: 0,
    writeHead(status: number) {
      res.status = status;
      return res;
    },
    write(frame: string) {
      frames.push(frame);
      return true;
    },
    end() {
      if (!res.writableEnded) {
        res.writableEnded = true;
        emitter.emit('close');
      }
      return res;
    },
    on(event: string, listener: () => void) {
      emitter.on(event, listener);
      return res;
    },
  };
  return { res, frames, typed: res as unknown as Response };
}
const changes = (frames: string[]) =>
  frames.filter(frame => frame.startsWith('event: change')).map(frame => JSON.parse(frame.split('data: ')[1]).topic);
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a burst of writes reaches the owner as one change per topic, and no other owner hears it', async () => {
  const feed = new ChangeFeed();
  const alice = fakeResponse(),
    bob = fakeResponse();
  assert.equal(
    feed.open('did:alice', alice.typed, async () => true),
    true,
  );
  feed.open('did:bob', bob.typed, async () => true);
  assert.equal(alice.res.status, 200);
  assert.match(alice.frames[0], /^event: ready\n/);

  for (let i = 0; i < 5; i++) feed.notify('did:alice', 'jobs');
  feed.notify('did:alice', 'connectors');
  await tick();
  assert.deepEqual(changes(alice.frames), ['jobs', 'connectors']);
  assert.deepEqual(changes(bob.frames), []);
  feed.close();
});

test('each owner keeps a bounded number of streams, and a tab that stops reading is dropped', async () => {
  const feed = new ChangeFeed();
  const tabs = Array.from({ length: 9 }, () => fakeResponse());
  for (const tab of tabs) feed.open('did:alice', tab.typed, async () => true);
  assert.equal(tabs[0].res.writableEnded, true, 'the oldest tab makes room for the ninth');
  assert.ok(tabs.slice(1).every(tab => !tab.res.writableEnded));

  const stuck = fakeResponse({ buffered: 1024 * 1024 });
  const other = new ChangeFeed();
  other.open('did:carol', stuck.typed, async () => true);
  other.notify('did:carol', 'jobs');
  await tick();
  assert.equal(stuck.res.writableEnded, true);
  feed.close();
  other.close();
});

test('closing the feed ends every stream and refuses new ones, so shutdown can drain', () => {
  const feed = new ChangeFeed();
  const tab = fakeResponse();
  feed.open('did:alice', tab.typed, async () => true);
  feed.close();
  assert.equal(tab.res.writableEnded, true);
  assert.equal(
    feed.open('did:alice', fakeResponse().typed, async () => true),
    false,
  );
});

test('a stream ends once the session or wallet permission behind it is gone', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const feed = new ChangeFeed();
  const tab = fakeResponse();
  let authorized = true;
  feed.open('did:alice', tab.typed, async () => authorized);
  t.mock.timers.tick(25_000 * 12);
  await tick();
  assert.equal(tab.res.writableEnded, false);
  authorized = false;
  t.mock.timers.tick(25_000 * 12);
  await tick();
  assert.equal(tab.res.writableEnded, true);
  assert.ok(
    tab.frames.some(frame => frame === ': ping\n\n'),
    'heartbeats keep proxies from closing an idle stream',
  );
  feed.close();
});

test('owner change listeners can be removed', () => {
  const listeners = new OwnerChangeListeners();
  const heard: string[] = [];
  const stop = listeners.add(owner => heard.push(owner));
  listeners.emit('did:alice');
  stop();
  listeners.emit('did:bob');
  assert.deepEqual(heard, ['did:alice']);
});

test('a change carries the changed jobs and the waiting reviews, so tabs need not ask', async () => {
  const jobs: Record<string, { id: string; status: string }> = {
    a: { id: 'a', status: 'running' },
    b: { id: 'b', status: 'queued' },
  };
  let pending: unknown[] | undefined;
  const feed = new ChangeFeed({
    jobs: (_owner, ids) => (ids.length ? { jobs: ids.map(id => jobs[id]) } : undefined),
    reviews: () => (pending ? { reviews: pending } : undefined),
  });
  const tab = fakeResponse();
  feed.open('did:alice', tab.typed, async () => true);
  feed.notify('did:alice', 'jobs', 'a');
  feed.notify('did:alice', 'jobs', 'b');
  jobs.a.status = 'succeeded';
  feed.notify('did:alice', 'jobs', 'a');
  feed.notify('did:alice', 'reviews');
  await tick();
  const events = tab.frames
    .filter(frame => frame.startsWith('event: change'))
    .map(frame => JSON.parse(frame.split('data: ')[1]));
  assert.deepEqual(
    events,
    [
      {
        jobs: [
          { id: 'a', status: 'succeeded' },
          { id: 'b', status: 'queued' },
        ],
        topic: 'jobs',
      },
      { topic: 'reviews' },
    ],
    'one event per burst with the latest state, and a bare signal when the data is not in memory',
  );
  // Data too large for one event goes out as a signal; the tab reads the endpoint.
  pending = [{ text: 'x'.repeat(60_000) }];
  feed.notify('did:alice', 'reviews');
  await tick();
  assert.equal(tab.frames.at(-1), 'event: change\ndata: {"topic":"reviews"}\n\n');
  feed.close();
});
