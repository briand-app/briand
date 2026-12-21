import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserDataClient } from '@briand/web/enbox-client';
import type { Conversation } from '@briand/web/api';

const owner = 'did:example:alice';
const rows: Conversation[] = Array.from({ length: 19 }, (_, index) => ({
  id: 'conversation-' + index,
  title: 'Original ' + index,
  createdAt: '2026-11-05T10:00:00Z',
  updatedAt: `2026-11-05T10:00:${String(index).padStart(2, '0')}Z`,
}));

test('conversation metadata projection is bounded to four concurrent reads and keeps canonical ordering', async () => {
  const client = new BrowserDataClient();
  let active = 0,
    maximum = 0,
    calls = 0;
  client.localAccess = (async (expected?: string) => {
    assert.equal(expected, owner);
    return { connectedDid: owner };
  }) as any;
  client.list = (async () => rows) as any;
  client.registerConversationCrdt({
    async project(expected: string, row: Conversation) {
      assert.equal(expected, owner);
      calls++;
      active++;
      maximum = Math.max(maximum, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { conversation: { ...row, title: 'Projected ' + row.id }, deleted: row.id === 'conversation-7' };
    },
  } as any);
  const result = await client.conversations(owner);
  assert.equal(maximum, 4);
  assert.equal(calls, 19);
  assert.equal(result.length, 18);
  assert.deepEqual(
    result.map(row => row.id),
    [...rows]
      .reverse()
      .filter(row => row.id !== 'conversation-7')
      .map(row => row.id),
  );
  assert.ok(result.every(row => row.title === 'Projected ' + row.id));
});

test('an owner change stops subsequent projection batches and never returns stale conversation data', async () => {
  const client = new BrowserDataClient();
  let current = owner,
    calls = 0;
  client.localAccess = (async (expected?: string) => {
    if (expected !== current) throw new Error('The connected wallet changed.');
    return { connectedDid: current };
  }) as any;
  client.list = (async () => rows) as any;
  client.registerConversationCrdt({
    async project(expected: string, row: Conversation) {
      assert.equal(expected, owner);
      calls++;
      await Promise.resolve();
      current = 'did:example:bob';
      return { conversation: row, deleted: false };
    },
  } as any);
  await assert.rejects(client.conversations(owner), /wallet changed/);
  assert.equal(calls, 4);
});
