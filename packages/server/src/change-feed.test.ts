import assert from 'node:assert/strict';
import test from 'node:test';
import { OwnerChangeListeners } from './change-feed.js';

test('owner change listeners notify subscribers and can be removed', () => {
  const listeners = new OwnerChangeListeners();
  const heard: Array<[string, string | undefined]> = [];
  const stop = listeners.add((owner, key) => heard.push([owner, key]));
  listeners.emit('did:alice', 'job-1');
  stop();
  listeners.emit('did:bob', 'job-2');
  assert.deepEqual(heard, [['did:alice', 'job-1']]);
});
