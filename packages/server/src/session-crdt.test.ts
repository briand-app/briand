import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionDocument, projectSessionMessages, type SessionMessageRef } from '@briand/shared/session-crdt';

const conversation = {
  id: 'conversation-1',
  title: 'Legacy title',
  createdAt: '2026-11-05T10:00:00.000Z',
  updatedAt: '2026-11-05T10:00:00.000Z',
};
const legacy = [
  { id: 'legacy-intro', role: 'assistant' as const, createdAt: '2026-11-05T10:00:00.000Z' },
  { id: 'legacy-user', role: 'user' as const, createdAt: '2026-11-05T10:00:01.000Z' },
];
const message = (logicalId: string, afterId = 'legacy-user'): SessionMessageRef => ({
  logicalId,
  recordId: 'record-' + logicalId,
  role: 'user',
  createdAt: '2026-11-05T10:00:02.000Z',
  afterId,
});
const ids = (doc: SessionDocument) => doc.snapshot().messages.map(item => item.logicalId);
function durable(doc: SessionDocument, frame: Uint8Array, id = 'durable-1', time = '2026-11-05T10:01:00.000000Z') {
  doc.applyDurable(frame, { recordId: id, messageTimestamp: time });
}
function acknowledge(doc: SessionDocument, id: string) {
  const plan = doc.doc.planFlush();
  assert.notEqual(plan.kind, 'noop');
  if (plan.kind === 'noop') throw Error('Expected pending collaborative operations.');
  const frame = plan.delta.slice();
  const ack = doc.doc.commitFlush(plan, { recordId: id, messageTimestamp: '2026-11-05T10:01:00.000000Z' });
  assert.equal(ack.committed, true);
  return frame;
}
function close(...docs: SessionDocument[]) {
  for (const doc of docs) doc.doc.destroy();
}

test('two independent devices bootstrap the same legacy chat without duplicate intro and retain concurrent future messages', () => {
  const a = new SessionDocument(conversation.id),
    b = new SessionDocument(conversation.id);
  try {
    a.seedLegacy(conversation, legacy);
    b.seedLegacy(conversation, legacy);
    a.upsertMessage(message('device-a'));
    b.upsertMessage(message('device-b'));
    const aFrame = a.exportFrame(),
      bFrame = b.exportFrame();
    durable(a, bFrame, 'device-b-commit');
    durable(b, aFrame, 'device-a-commit');
    assert.deepEqual(a.snapshot(), b.snapshot());
    assert.deepEqual(new Set(ids(a)), new Set(['legacy-intro', 'legacy-user', 'device-a', 'device-b']));
    assert.equal(ids(a).filter(id => id === 'legacy-intro').length, 1);
    // Further edits must use independent actor clocks, not a shared seed actor.
    a.upsertMessage(message('later-a', 'device-a'));
    b.upsertMessage(message('later-b', 'device-b'));
    const laterA = a.exportFrame(),
      laterB = b.exportFrame();
    durable(a, laterB, 'later-b');
    durable(b, laterA, 'later-a');
    assert.deepEqual(a.snapshot(), b.snapshot());
    assert.equal(a.snapshot().messages.length, 6);
  } finally {
    close(a, b);
  }
});

test('out-of-order duplicate operations and cold replay converge without replaying logical messages', () => {
  const writer = new SessionDocument(conversation.id);
  const first = new SessionDocument(conversation.id),
    second = new SessionDocument(conversation.id);
  try {
    writer.seedLegacy(conversation, legacy);
    const seed = acknowledge(writer, 'seed');
    writer.upsertMessage(message('message-one'));
    const one = acknowledge(writer, 'one');
    writer.upsertMessage({ ...message('message-two', 'message-one'), role: 'assistant', replyTo: 'message-one' });
    const two = acknowledge(writer, 'two');
    for (const [frame, id] of [
      [two, 'two'],
      [one, 'one'],
      [seed, 'seed'],
      [two, 'two'],
      [seed, 'seed'],
    ] as const)
      durable(first, frame, id);
    for (const [frame, id] of [
      [seed, 'seed'],
      [one, 'one'],
      [two, 'two'],
      [one, 'one'],
    ] as const)
      durable(second, frame, id);
    assert.deepEqual(first.snapshot(), writer.snapshot());
    assert.deepEqual(second.snapshot(), writer.snapshot());
    assert.equal(first.doc.hasUnflushedChanges(), false);
    assert.equal(second.doc.hasUnflushedChanges(), false);
    const echoBefore = first.exportFrame();
    durable(first, two, 'two');
    assert.deepEqual(first.exportFrame(), echoBefore);
    assert.equal(first.doc.planFlush().kind, 'noop');
    writer.upsertMessage(message('message-one'));
    assert.equal(ids(writer).filter(id => id === 'message-one').length, 1);
  } finally {
    close(writer, first, second);
  }
});

test('explicit rename survives a stale legacy bootstrap from another device', () => {
  const current = new SessionDocument(conversation.id),
    stale = new SessionDocument(conversation.id);
  try {
    current.seedLegacy(conversation, legacy);
    current.rename('A user-chosen title');
    stale.seedLegacy({ ...conversation, title: 'Older legacy title' }, legacy);
    const renamed = current.exportFrame(),
      lateSeed = stale.exportFrame();
    durable(current, lateSeed, 'late-seed');
    durable(stale, renamed, 'renamed');
    assert.equal(current.snapshot().title, 'A user-chosen title');
    assert.deepEqual(current.snapshot(), stale.snapshot());
    current.seedLegacy({ ...conversation, title: 'Yet another old title' }, legacy);
    assert.equal(current.snapshot().title, 'A user-chosen title');
  } finally {
    close(current, stale);
  }
});

test('message tombstones beat concurrent unseen bootstrap and edits instead of resurrecting deleted history', () => {
  const deleted = new SessionDocument(conversation.id),
    offline = new SessionDocument(conversation.id);
  try {
    deleted.seedLegacy(conversation, legacy);
    deleted.removeMessage('legacy-intro');
    offline.seedLegacy(conversation, legacy);
    offline.upsertMessage({
      logicalId: 'legacy-intro',
      recordId: 'stale-copy',
      role: 'assistant',
      createdAt: legacy[0].createdAt,
    });
    offline.upsertMessage(message('still-valid'));
    const tombstone = deleted.exportFrame(),
      stale = offline.exportFrame();
    durable(deleted, stale, 'stale');
    durable(offline, tombstone, 'delete');
    assert.deepEqual(deleted.snapshot(), offline.snapshot());
    assert.equal(ids(deleted).includes('legacy-intro'), false);
    assert.ok(deleted.snapshot().deletedMessageIds.includes('legacy-intro'));
    assert.ok(ids(deleted).includes('still-valid'));
    deleted.seedLegacy(conversation, legacy);
    assert.equal(ids(deleted).includes('legacy-intro'), false);
  } finally {
    close(deleted, offline);
  }
});

test('conversation deletion remains monotonic when an offline device later renames or bootstraps it', () => {
  const removed = new SessionDocument(conversation.id),
    offline = new SessionDocument(conversation.id);
  try {
    removed.seedLegacy(conversation, legacy);
    removed.removeConversation();
    offline.seedLegacy(conversation, legacy);
    offline.rename('Offline renamed title');
    offline.upsertMessage(message('offline-new'));
    const deletion = removed.exportFrame(),
      stale = offline.exportFrame();
    durable(removed, stale, 'late-edit');
    durable(offline, deletion, 'delete');
    assert.equal(removed.snapshot().deleted, true);
    assert.equal(offline.snapshot().deleted, true);
    assert.deepEqual(removed.snapshot(), offline.snapshot());
    removed.seedLegacy(conversation, legacy);
    assert.equal(removed.snapshot().deleted, true);
  } finally {
    close(removed, offline);
  }
});

test('causal predecessor ordering survives clock skew and a predecessor arriving after its child', () => {
  const doc = new SessionDocument(conversation.id);
  try {
    doc.seedLegacy(conversation, []);
    doc.upsertMessage({
      logicalId: 'child',
      recordId: 'child-record',
      role: 'assistant',
      createdAt: '2026-11-05T09:00:00.000Z',
      afterId: 'parent',
      replyTo: 'parent',
    });
    doc.upsertMessage({
      logicalId: 'parent',
      recordId: 'parent-record',
      role: 'user',
      createdAt: '2026-11-05T11:00:00.000Z',
    });
    assert.ok(ids(doc).indexOf('parent') < ids(doc).indexOf('child'));
  } finally {
    close(doc);
  }
});

test('local display is not an acknowledgement, and an old successful write cannot clear newer edits', () => {
  const doc = new SessionDocument(conversation.id),
    recovered = new SessionDocument(conversation.id);
  try {
    doc.seedLegacy(conversation, legacy);
    assert.equal(doc.doc.hasUnflushedChanges(), true);
    const first = doc.doc.planFlush();
    assert.notEqual(first.kind, 'noop');
    // Simulate a rejected/uncertain write: the exact operations remain retryable.
    assert.equal(doc.doc.hasUnflushedChanges(), true);
    assert.deepEqual(doc.doc.planFlush(), first);
    doc.upsertMessage(message('newer-edit'));
    assert.ok(ids(doc).includes('newer-edit'));
    if (first.kind === 'noop') throw Error('Expected first seed write.');
    assert.equal(
      doc.doc.commitFlush(first, { recordId: 'old-ack', messageTimestamp: '2026-11-05T10:01:00.000000Z' }).committed,
      true,
    );
    assert.equal(doc.doc.hasUnflushedChanges(), true, 'The acknowledgement covers only the older plan.');
    const tail = acknowledge(doc, 'new-ack');
    assert.equal(doc.doc.hasUnflushedChanges(), false);
    durable(recovered, tail, 'new-ack');
    durable(recovered, first.delta, 'old-ack');
    assert.deepEqual(recovered.snapshot(), doc.snapshot());
    assert.equal(recovered.doc.hasUnflushedChanges(), false);
  } finally {
    close(doc, recovered);
  }
});

test('materialization cannot import another conversation or promote a CRDT role over the native message role', () => {
  const doc = new SessionDocument(conversation.id);
  const records = [
    {
      id: 'current-record',
      logicalId: 'current-logical',
      conversationId: conversation.id,
      role: 'user' as const,
      content: 'Current conversation text.',
      createdAt: legacy[0].createdAt,
    },
    {
      id: 'other-record',
      logicalId: 'other-logical',
      conversationId: 'another-conversation',
      role: 'user' as const,
      content: 'OTHER_PRIVATE_CONTENT',
      createdAt: legacy[0].createdAt,
    },
    {
      id: 'forged-role-record',
      logicalId: 'forged-role',
      conversationId: conversation.id,
      role: 'system',
      content: 'PRIVILEGED_ROLE_OVERRIDE',
      createdAt: legacy[0].createdAt,
    },
  ];
  try {
    doc.seedLegacy(conversation, []);
    doc.upsertMessage({
      logicalId: 'other-logical',
      recordId: 'other-record',
      role: 'assistant',
      createdAt: legacy[0].createdAt,
    });
    doc.upsertMessage({
      logicalId: 'current-logical',
      recordId: 'current-record',
      role: 'assistant',
      createdAt: legacy[0].createdAt,
    });
    doc.upsertMessage({
      logicalId: 'forged-role',
      recordId: 'forged-role-record',
      role: 'assistant',
      createdAt: legacy[0].createdAt,
    });
    const projected = projectSessionMessages(doc.snapshot(), records as any[]);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].id, 'current-record');
    assert.equal(projected[0].role, 'user');
    assert.equal(JSON.stringify(projected).includes('OTHER_PRIVATE_CONTENT'), false);
    assert.equal(JSON.stringify(projected).includes('PRIVILEGED_ROLE_OVERRIDE'), false);
  } finally {
    close(doc);
  }
});

test('materialization deduplicates stable logical identity, preserves repeated text, and cannot forge another identity', () => {
  const doc = new SessionDocument(conversation.id);
  const base = {
    conversationId: conversation.id,
    role: 'user' as const,
    content: 'The same intentional user text.',
    createdAt: legacy[0].createdAt,
  };
  const records = [
    { ...base, id: 'first-physical', logicalId: 'first-logical' },
    { ...base, id: 'first-retry', logicalId: 'first-logical' },
    { ...base, id: 'second-physical', logicalId: 'second-logical' },
  ];
  try {
    doc.seedLegacy(conversation, []);
    doc.upsertMessage({
      logicalId: 'first-logical',
      recordId: 'first-physical',
      role: 'user',
      createdAt: base.createdAt,
    });
    doc.upsertMessage({
      logicalId: 'forged-identity',
      recordId: 'second-physical',
      role: 'assistant',
      createdAt: base.createdAt,
    });
    const projected = projectSessionMessages(doc.snapshot(), records);
    assert.equal(projected.length, 2);
    assert.deepEqual(new Set(projected.map(record => record.logicalId)), new Set(['first-logical', 'second-logical']));
    assert.ok(projected.every(record => record.content === base.content && record.role === 'user'));
    assert.equal(
      projected.some(record => record.id === 'first-retry'),
      false,
    );
    doc.removeMessage('first-logical');
    assert.deepEqual(
      projectSessionMessages(doc.snapshot(), records).map(record => record.logicalId),
      ['second-logical'],
    );
    doc.removeConversation();
    assert.deepEqual(projectSessionMessages(doc.snapshot(), records), []);
  } finally {
    close(doc);
  }
});
