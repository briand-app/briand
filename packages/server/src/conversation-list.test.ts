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

test('conversations reads directly from BriandProtocol and keeps canonical ordering', async () => {
  const client = new BrowserDataClient();
  client.localAccess = (async (expected?: string) => {
    assert.equal(expected, owner);
    return { connectedDid: owner };
  }) as any;
  client.list = (async (type: string, expected?: string) => {
    assert.equal(type, 'conversation');
    assert.equal(expected, owner);
    return [...rows];
  }) as any;
  const result = await client.conversations(owner);
  assert.equal(result.length, 19);
  assert.deepEqual(
    result.map(row => row.id),
    [...rows].reverse().map(row => row.id),
  );
});

test('an owner change mid-read rejects and never returns stale conversation data', async () => {
  const client = new BrowserDataClient();
  let current = owner;
  client.localAccess = (async (expected?: string) => {
    if (expected !== current) throw new Error('The connected wallet changed.');
    return { connectedDid: current };
  }) as any;
  client.list = (async () => {
    current = 'did:example:bob';
    return [...rows];
  }) as any;
  await assert.rejects(client.conversations(owner), /wallet changed/);
});
