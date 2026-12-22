import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox } from '@enbox/api';
import { DwnInterface, EnboxUserAgent } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { SessionDocument } from '@briand/shared/session-crdt';
import { SessionProtocol } from '@briand/shared/session-protocol';

test('real SDK encrypts immutable session anchors/deltas and merges concurrent anchors without crossing owner scope', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'enbox-session-protocol-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: directory,
  });
  const docs: SessionDocument[] = [];
  const facades: Enbox[] = [];
  try {
    await harness.createAgentDid({ publish: false });
    const alice = await harness.createIdentity({ name: 'Synthetic session owner', publish: false, testDwnUrls: [] });
    const bob = await harness.createIdentity({ name: 'Different synthetic owner', publish: false, testDwnUrls: [] });
    t.mock.method(globalThis, 'fetch', async () => {
      throw Error('This protocol test must not make network calls.');
    });
    const api = new Enbox({ agent: harness.agent, connectedDid: alice.did.uri });
    facades.push(api);
    const other = new Enbox({ agent: harness.agent, connectedDid: bob.did.uri });
    facades.push(other);
    for (const current of [api, other])
      assert.equal((await current.dwn.modules.configure({ definition: SessionProtocol.definition })).status.code, 202);
    const conversationId = 'synthetic-legacy-conversation';
    const conversationKey = createHash('sha256')
      .update(alice.did.uri + ':' + conversationId)
      .digest('hex');
    const data = { schemaVersion: 1 as const, conversationId, createdAt: '2026-11-05T10:00:00.000Z' };
    const anchors = await Promise.all(
      [0, 1].map(() => api.using(SessionProtocol).records.create('session', { data, tags: { conversationKey } })),
    );
    assert.notEqual(anchors[0].id, anchors[1].id, 'Concurrent bootstrap may produce multiple valid anchors.');
    assert.ok(anchors.every(anchor => !!anchor.encryption && !!anchor.contextId));
    const frames = [];
    for (let i = 0; i < anchors.length; i++) {
      const doc = new SessionDocument(conversationId);
      docs.push(doc);
      doc.seedLegacy({ id: conversationId, title: 'Synthetic conversation' }, [
        { id: 'shared-intro', role: 'assistant', createdAt: data.createdAt },
      ]);
      doc.upsertMessage({
        logicalId: 'device-' + i,
        recordId: 'native-message-' + i,
        role: 'user',
        createdAt: '2026-11-05T10:00:01.000Z',
        afterId: 'shared-intro',
      });
      const frame = doc.exportFrame();
      const saved = await api
        .using(SessionProtocol)
        .records.create('session/delta', { parentContextId: anchors[i].contextId!, data: frame });
      assert.ok(saved.encryption);
      assert.deepEqual(await saved.value(), frame);
      frames.push(saved);
    }
    // A new facade/cold document reads the encrypted log across EVERY matching
    // anchor. Selecting only the first anchor would lose one device's message.
    const reopened = new Enbox({ agent: harness.agent, connectedDid: alice.did.uri });
    facades.push(reopened);
    const hydrated = new SessionDocument(conversationId);
    docs.push(hydrated);
    let anchorCount = 0;
    let page = await reopened
      .using(SessionProtocol)
      .records.query('session', { filter: { tags: { conversationKey } }, pagination: { limit: 1 } });
    while (page) {
      for (const anchor of page.records) {
        assert.equal((await anchor.value()).conversationId, conversationId);
        anchorCount++;
        let deltas = await reopened
          .using(SessionProtocol)
          .records.query('session/delta', { within: anchor.contextId!, pagination: { limit: 1 } });
        while (deltas) {
          for (const record of deltas.records) {
            assert.equal(record.parentId, anchor.id);
            hydrated.applyDurable(await record.value(), { recordId: record.id, messageTimestamp: record.timestamp });
          }
          const next = await deltas.next();
          if (!next) break;
          deltas = next;
        }
      }
      const next = await page.next();
      if (!next) break;
      page = next;
    }
    assert.equal(anchorCount, 2);
    assert.deepEqual(
      new Set(hydrated.snapshot().messages.map(message => message.logicalId)),
      new Set(['shared-intro', 'device-0', 'device-1']),
    );
    assert.equal(hydrated.doc.hasUnflushedChanges(), false);
    await assert.rejects(anchors[0].update({ data: { ...data, conversationId: 'mutated-parent' } }));
    await assert.rejects(frames[0].update({ data: new Uint8Array([1, 2, 3]) }));
    assert.equal((await other.using(SessionProtocol).records.query('session')).records.length, 0);
    const denied = await harness.agent.processDwnRequest({
      author: bob.did.uri,
      target: alice.did.uri,
      messageType: DwnInterface.RecordsRead,
      messageParams: { filter: { recordId: frames[0].id } },
    });
    assert.ok([401, 403].includes(denied.reply.status.code), 'Another owner must not read the encrypted session log.');
  } finally {
    for (const doc of docs) doc.doc.destroy();
    for (const api of facades) api.close();
    await harness.closeStorage();
    await rm(directory, { recursive: true, force: true });
  }
});
