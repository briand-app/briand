import assert from 'node:assert/strict';
import test from 'node:test';
import { errorOrigin, transportReasons } from './error-origin.js';

test('a failure is described by where it was thrown and what kind of answer the DWN gave, never by its text', () => {
  assert.match(errorOrigin(new Error('holds a person’s data'))!, /^error-origin\.test\.ts:\d+$/);
  assert.equal(errorOrigin('not an error'), undefined);
  const failed = (...messages: string[]) =>
    new Error(
      'Failed to send DWN RPC request: ' +
        JSON.stringify(messages.map(message => ({ url: 'https://storage.example', message }))),
    );
  assert.deepEqual(transportReasons(failed('Rate limit exceeded, retry after 1 seconds')), ['rate-limited']);
  assert.deepEqual(transportReasons(failed('The DWN could not complete the request.', 'socket hang up')), [
    'dwn-error',
    'connection',
  ]);
  assert.deepEqual(transportReasons(failed('The DWN is temporarily unavailable.')), ['unavailable']);
  assert.deepEqual(transportReasons(failed('The DWN returned an invalid response.')), ['invalid-response']);
  assert.deepEqual(transportReasons(failed('something with did:example:alice in it')), ['other']);
  assert.equal(transportReasons(new Error('An unrelated failure.')), undefined);
  assert.ok(!JSON.stringify(transportReasons(failed('secret text about did:example:alice'))).includes('alice'));
});
