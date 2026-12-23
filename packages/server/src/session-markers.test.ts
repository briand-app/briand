import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSessionMarkers } from '@briand/shared/session-markers';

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

test('extractSessionMarkers excludes fenced code blocks, injected memory context, short bodies (<5 chars), and base64 secrets', async () => {
  const b64Secret = Buffer.from('API_KEY=super_secret_token_999999').toString('base64');
  const input = [
    '<!-- ENBOX_MEMORY_CONTEXT_START digest="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" -->',
    'Decision: Ignore injected recall block.',
    '<!-- ENBOX_MEMORY_CONTEXT_END -->',
    '```markdown',
    'Decision: Ignore fenced backtick block.',
    '```',
    '~~~txt',
    'Preference: Ignore fenced tilde block.',
    '~~~',
    'Decision: tiny',
    `Decision: Encoded secret ${b64Secret} should be dropped.`,
    'Decision: Keep real user architectural decision.',
  ].join('\n');

  const res = await extractSessionMarkers(input, { conversationId: 'conv-2', messageId: 'msg-2' });
  assert.equal(res.droppedCredentials, 1);
  assert.deepEqual(
    res.markers.map(m => m.content),
    ['Keep real user architectural decision.'],
  );
});
