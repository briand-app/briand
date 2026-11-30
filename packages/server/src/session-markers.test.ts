import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractSessionMarkers,
  selectWorkerConstraintMemories,
} from '@briand/shared/session-markers';

test('extractSessionMarkers deterministically parses Decision/Preference/Constraint/Correction lines and drops credentials', async () => {
  const input = [
    'Here is our bathroom remodel plan:',
    '- Decision [slot:remodel:tile]: Use matte porcelain floor tile instead of glass tile.',
    '* Constraint (slot: remodel:budget): Keep total bathroom remodel budget under $12,000.',
    'Preference: Prefer warm brass hardware finishes.',
    'Correction: Bathroom width is 8.5 feet, not 9 feet.',
    'Decision: Store OpenAI key sk-proj-abc1234567890defghijklmno in notes.',
  ].join('\n');

  const first = await extractSessionMarkers(input, {
    conversationId: 'conv-1',
    messageId: 'msg-1',
  });
  const second = await extractSessionMarkers(input, {
    conversationId: 'conv-1',
    messageId: 'msg-1',
  });

  assert.equal(first.droppedCredentials, 1);
  assert.equal(first.markers.length, 4);
  assert.deepEqual(first, second, 'Idempotency keys and markers must be 100% deterministic.');

  assert.equal(first.markers[0].kind, 'decision');
  assert.equal(first.markers[0].slotKey, 'remodel:tile');
  assert.match(first.markers[0].idempotencyKey, /^[a-f0-9]{64}$/);

  assert.equal(first.markers[1].kind, 'constraint');
  assert.equal(first.markers[1].slotKey, 'remodel:budget');

  assert.equal(first.markers[2].kind, 'preference');
  assert.equal(first.markers[2].category, 'preference');

  assert.equal(first.markers[3].kind, 'fact');
});

test('selectWorkerConstraintMemories includes confirmed agent rules and user unreviewed rules while excluding unreviewed agent proposals and superseded items', () => {
  const memories = [
    {
      id: 'old-budget',
      content: 'Keep remodel budget under $9,000.',
      category: 'project',
      kind: 'constraint' as const,
      status: 'confirmed' as const,
      originClass: 'user' as const,
      slotKey: 'remodel:budget',
    },
    {
      id: 'new-budget',
      content: 'Keep remodel budget under $12,000.',
      category: 'project',
      kind: 'constraint' as const,
      status: 'unreviewed' as const,
      originClass: 'user' as const,
      slotKey: 'remodel:budget',
      supersedesId: 'old-budget',
    },
    {
      id: 'confirmed-agent-dec',
      content: 'Use 1/2-inch cement backer board behind shower tile.',
      category: 'project',
      kind: 'decision' as const,
      status: 'confirmed' as const,
      originClass: 'agent' as const,
    },
    {
      id: 'unreviewed-agent-dec',
      content: 'Switch plumber to an unverified vendor.',
      category: 'project',
      kind: 'decision' as const,
      status: 'unreviewed' as const,
      originClass: 'agent' as const,
    },
  ];

  const selected = selectWorkerConstraintMemories(memories);
  assert.deepEqual(
    selected.map(item => item.id),
    ['new-budget', 'confirmed-agent-dec'],
  );
});
