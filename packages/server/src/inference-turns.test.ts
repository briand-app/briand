import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { InferenceTurns, TurnError } from './inference-turns.js';
import { InferenceToolError } from './inference.js';
import { BROWSER_TOOL_DEFINITIONS } from '@briand/shared/inference-tools';

type RequestEvent = { type: string; turnId: string; callId: string; name: string; arguments: Record<string, unknown> };
const status = (code: number) => (error: unknown) => error instanceof TurnError && error.status === code;
function start(turns: InferenceTurns, principal = 'browser-a') {
  const events: RequestEvent[] = [];
  const turn = turns.start(principal, value => events.push(value as RequestEvent));
  const execute = (args: Record<string, unknown> = {}, signal = turn.signal) =>
    turn.tools[0].execute(args, { signal, callId: 'provider-call-id' });
  return { turn, events, execute };
}

test('tool callbacks are bound to their authenticated browser, turn and pending call, with one accepted result', async () => {
  const turns = new InferenceTurns();
  const a = start(turns),
    b = start(turns, 'browser-b');
  try {
    const pending = a.execute();
    const request = a.events[0];
    assert.equal(request.type, 'tool_request');
    assert.equal(request.turnId, a.turn.id);
    assert.ok(BROWSER_TOOL_DEFINITIONS.some(tool => tool.function.name === request.name));
    assert.notEqual(request.callId, 'provider-call-id');
    const reply = { callId: request.callId, result: { records: ['Only browser A supplied this result.'] } };
    assert.throws(() => turns.submit('browser-b', a.turn.id, reply), status(404));
    assert.throws(() => turns.submit('browser-a', b.turn.id, reply), status(404));
    assert.throws(() => turns.submit('browser-a', 'nonexistent-turn', reply), status(404));
    assert.throws(() => turns.submit('browser-a', a.turn.id, { ...reply, callId: 'unknown-call' }), status(409));
    turns.submit('browser-a', a.turn.id, reply);
    assert.deepEqual(await pending, { result: reply.result });
    assert.throws(() => turns.submit('browser-a', a.turn.id, reply), status(409));
    a.turn.finish();
    assert.throws(() => turns.submit('browser-a', a.turn.id, reply), status(404));
  } finally {
    turns.closeAll();
  }
});

test('tool replies have a bounded payload and action contract; rejected payloads do not consume a valid pending call', async () => {
  const turns = new InferenceTurns();
  const a = start(turns);
  try {
    const pending = a.execute();
    const callId = a.events[0].callId;
    for (const input of [
      null,
      [],
      {},
      { callId },
      { callId, result: {}, ownerDid: 'untrusted-owner' },
      { callId, result: {}, actions: [{ id: 'x', protocolId: 'p', type: 'record_delete' }] },
      {
        callId,
        result: {},
        actions: Array.from({ length: 6 }, () => ({ id: 'x', protocolId: 'p', type: 'record_prepare' })),
      },
    ]) {
      assert.throws(() => turns.submit('browser-a', a.turn.id, input), status(400));
    }
    assert.throws(() => turns.submit('browser-a', a.turn.id, { callId, result: 'x'.repeat(64_000) }), status(413));
    const actions = [
      {
        id: 'review-only',
        protocolId: 'known-browser-protocol',
        type: 'record_prepare' as const,
        data: { title: 'User must review this.' },
      },
    ];
    turns.submit('browser-a', a.turn.id, { callId, result: null, actions });
    assert.deepEqual(await pending, { result: null, actions });
  } finally {
    a.turn.finish();
  }
});

test('the service caps simultaneous turns globally and permits only one per browser', () => {
  const turns = new InferenceTurns();
  const first = start(turns);
  try {
    assert.throws(() => start(turns), status(409));
    for (let i = 1; i < 24; i++) start(turns, 'browser-' + i);
    assert.equal(turns.size, 24);
    assert.throws(() => start(turns, 'browser-over-limit'), status(503));
    first.turn.finish();
    assert.equal(turns.size, 23);
    const replacement = start(turns);
    assert.equal(turns.size, 24);
    replacement.turn.finish();
  } finally {
    turns.closeAll();
  }
  assert.equal(turns.size, 0);
});

test('request abort, stream close and emit failures reject pending data without allowing late submission', async () => {
  const turns = new InferenceTurns();
  const a = start(turns);
  const abort = new AbortController();
  try {
    const pending = a.execute({}, abort.signal);
    const request = a.events[0];
    const rejected = assert.rejects(pending, InferenceToolError);
    abort.abort();
    await rejected;
    assert.throws(() => turns.submit('browser-a', a.turn.id, { callId: request.callId, result: {} }), status(409));
    const waiting = a.execute();
    const closed = assert.rejects(waiting, InferenceToolError);
    turns.close(a.turn.id);
    await closed;
    assert.equal(a.turn.signal.aborted, true);
    assert.equal(turns.size, 0);
    await assert.rejects(a.execute(), error => error instanceof Error && error.name === 'AbortError');
    const failedStream = turns.start('browser-a', () => {
      throw Error('Stream disconnected');
    });
    await assert.rejects(
      failedStream.tools[0].execute({}, { signal: failedStream.signal, callId: 'unused' }),
      InferenceToolError,
    );
    failedStream.finish();
  } finally {
    turns.closeAll();
  }
});

test('tool and whole-turn deadlines reject outstanding continuations and release service capacity', async () => {
  const turns = new InferenceTurns(500, 10);
  const a = start(turns);
  try {
    const timedOut = assert.rejects(a.execute(), /did not return/);
    await sleep(20);
    await timedOut;
    assert.throws(() => turns.submit('browser-a', a.turn.id, { callId: a.events[0].callId, result: {} }), status(409));
  } finally {
    a.turn.finish();
  }
  const short = new InferenceTurns(10, 100);
  const b = start(short);
  const ended = assert.rejects(b.execute(), InferenceToolError);
  await sleep(20);
  await ended;
  assert.equal(b.turn.signal.aborted, true);
  assert.equal(short.size, 0);
  assert.throws(() => short.submit('browser-a', b.turn.id, { callId: b.events[0].callId, result: {} }), status(404));
  b.turn.finish();
});

test('a finished continuation retains no result archive and a new turn cannot retrieve its old result', async () => {
  const turns = new InferenceTurns();
  const first = start(turns);
  const pending = first.turn.tools
    .find(tool => tool.definition.function.name === 'memory_search')!
    .execute({ query: 'private-context-sentinel' }, { signal: first.turn.signal, callId: 'provider-call' });
  const callId = first.events[0].callId;
  const reply = { callId, result: { data: 'private-result-sentinel' } };
  turns.submit('browser-a', first.turn.id, reply);
  await pending;
  // Only the active continuation metadata may remain; submitted source data
  // must not become an in-memory history/index on the gateway.
  const entries = [...(turns as unknown as { turns: Map<string, unknown> }).turns.values()];
  assert.equal(
    JSON.stringify(entries, (key, value) => (key === 'timer' ? undefined : value)).includes('private-context-sentinel'),
    false,
  );
  assert.equal(
    JSON.stringify(entries, (key, value) => (key === 'timer' ? undefined : value)).includes('private-result-sentinel'),
    false,
  );
  first.turn.finish();
  assert.equal(turns.size, 0);
  const next = start(turns);
  try {
    assert.throws(() => turns.submit('browser-a', next.turn.id, reply), status(409));
  } finally {
    next.turn.finish();
  }
});
