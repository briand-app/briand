import assert from 'node:assert/strict';
import test from 'node:test';
import {
  confirmMemoryStatus,
  detectCredentialLeak,
  detectSlotConflicts,
  extractMemories,
  MemoryExtractionError,
  normalizeMemoryRecord,
  parseMemoryCandidates,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
} from './memory.js';
import { OpenRouterClient } from './inference.js';

test('memory recall ranks relevant facts ahead of general preferences and excludes unrelated facts', () => {
  const memories = [
    { id: '1', content: 'The user prefers concise answers.', category: 'preference' },
    { id: '2', content: 'The user is building a garden shed.', category: 'project' },
    { id: '3', content: 'The user is planning a trip to Japan.', category: 'project' },
  ];
  assert.deepEqual(
    recallMemories('Help with my garden shed', memories).map(memory => memory.id),
    ['2', '1'],
  );
  assert.deepEqual(
    recallMemories('What do you remember about me?', memories).map(memory => memory.id),
    ['1', '2', '3'],
  );
  assert.deepEqual(recallMemories('garden', memories, 0), []);
});

test('extracted memories deduplicate, validate categories, reject credentials, and constrain corrections to existing IDs', () => {
  const result = parseMemoryCandidates(
    JSON.stringify({
      memories: [
        { content: 'Likes tea!', category: 'preference' },
        { content: 'Now prefers coffee.', category: 'preference', replacesId: 'tea' },
        { content: 'Now prefers espresso.', category: 'preference', replacesId: 'tea' },
        { content: 'Lives in London.', category: 'profile', replacesId: 'made-up' },
        { content: 'Lives in London!', category: 'profile' },
        { content: 'Has API_KEY=abcdef1234567890', category: 'fact' },
        { content: 'Miscellaneous thing.', category: 'invalid' },
      ],
    }),
    [{ id: 'tea', content: 'Likes tea.', category: 'preference' }],
  );
  assert.deepEqual(result, [
    { content: 'Now prefers coffee.', category: 'preference', replacesId: 'tea' },
    { content: 'Lives in London.', category: 'profile' },
  ]);
});

test('malformed model memory output fails instead of silently declaring memories saved', () => {
  assert.throws(() => parseMemoryCandidates('not json', []), /invalid JSON/);
  assert.throws(() => parseMemoryCandidates('{"memories": "yes"}', []), /invalid catalogue/);
  assert.deepEqual(parseMemoryCandidates('```json\n{"memories":[]}\n```', []), []);
});

test('memory extraction calls configured provider with bounded source data and retains usage and traces', async () => {
  let request: any;
  const client = new OpenRouterClient({
    apiKey: 'test',
    model: 'test',
    fetch: (async (_url, init) => {
      request = JSON.parse(String(init?.body));
      return new Response(
        'data: ' +
          JSON.stringify({
            id: 'gen-memory',
            choices: [
              {
                delta: {
                  content: '{"memories":[{"content":"The user prefers tea.","category":"preference"}]}',
                  reasoning_details: [{ index: 0, type: 'reasoning.text', text: 'Durable preference.' }],
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    }) as typeof fetch,
  });
  const result = await extractMemories(client, {
    userMessage: 'I prefer tea.',
    assistantMessage: 'I understand.',
    existing: [],
  });
  assert.equal(result.memories[0]?.content, 'The user prefers tea.');
  assert.equal(result.usage.totalTokens, 30);
  assert.equal(result.reasoningDetails.length, 1);
  assert.equal(result.generationId, 'gen-memory');
  assert.equal(request.tools, undefined);
  assert.deepEqual(request.response_format, { type: 'json_object' });
  assert.match(request.messages[0].content, /Do not duplicate structured collection items/);
  assert.equal(JSON.parse(request.messages[1].content).userMessage, 'I prefer tea.');
});

test('invalid extraction output still retains provider accounting', async () => {
  const client = new OpenRouterClient({
    apiKey: 'test',
    model: 'test',
    fetch: (async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            id: 'gen-invalid-memory',
            choices: [{ delta: { content: 'not JSON' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 },
          }) +
          '\n\ndata: [DONE]\n\n',
      )) as typeof fetch,
  });
  await assert.rejects(
    extractMemories(client, { userMessage: 'Tea please', assistantMessage: 'Okay', existing: [] }),
    (error: unknown) => {
      assert.ok(error instanceof MemoryExtractionError);
      assert.equal(error.telemetry.usage.totalTokens, 13);
      assert.equal(error.telemetry.generationId, 'gen-invalid-memory');
      return true;
    },
  );
});

test('normalizeMemoryRecord and resolveMemorySet handle legacy records, offline supersession edges, and immutable originClass', () => {
  const legacy = normalizeMemoryRecord({ id: 'leg-1', content: 'Lives in Seattle.', category: 'profile' });
  assert.equal(legacy.status, 'confirmed');
  assert.equal(legacy.originClass, 'user');
  assert.equal(legacy.kind, 'fact');

  // Offline partial-sync: confirmed successor arrived with supersedesId before predecessor's status updated
  const resolved = resolveMemorySet<import('./memory.js').MemoryRecord>([
    {
      id: 'seattle',
      content: 'Lives in Seattle.',
      category: 'profile',
      slotKey: 'profile:city',
      status: 'confirmed',
      updatedAt: '2026-01-10T00:00:00Z',
    },
    {
      id: 'austin',
      content: 'Lives in Austin.',
      category: 'profile',
      slotKey: 'profile:city',
      status: 'confirmed',
      supersedesId: 'seattle',
      validFrom: '2026-11-09T12:00:00Z',
      updatedAt: '2026-11-09T12:00:00Z',
    },
  ]);
  const seattle = resolved.find(item => item.id === 'seattle')!;
  const austin = resolved.find(item => item.id === 'austin')!;
  assert.equal(seattle.status, 'superseded');
  assert.equal(seattle.supersededById, 'austin');
  assert.equal(seattle.effectiveUntil, '2026-11-09T12:00:00Z');
  assert.equal(austin.status, 'confirmed');

  // No false slot conflict when one head supersedes the other
  assert.deepEqual(detectSlotConflicts(resolved, 'profile:city'), []);

  // Active recall excludes superseded Seattle, returns Austin, and switching back to Seattle is allowed
  assert.deepEqual(
    recallMemories('Where do I live? Austin or Seattle?', resolved).map(item => item.id),
    ['austin'],
  );
  const switchBack = parseMemoryCandidates(
    JSON.stringify({
      memories: [{ content: 'Lives in Seattle.', category: 'profile', replacesId: 'austin', slotKey: 'profile:city' }],
    }),
    resolved,
  );
  assert.equal(switchBack.length, 1);
  assert.equal(switchBack[0].replacesId, 'austin');

  // Confirming an agent-origin memory preserves originClass: 'agent'
  const agentProposal = normalizeMemoryRecord({
    id: 'mcp-prop-1',
    content: 'Project uses PostgreSQL 17.',
    category: 'project',
    kind: 'decision',
    status: 'unreviewed',
    originClass: 'agent',
  });
  const confirmed = confirmMemoryStatus(agentProposal, '2026-11-10T00:00:00Z');
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.originClass, 'agent');
});

test('detectSlotConflicts and recallMemoriesDetailed flag concurrent active single-slot heads without silently picking a winner (AE3)', () => {
  const concurrent = [
    {
      id: 'dec-a',
      content: 'Bathroom remodel tile choice is matte porcelain.',
      category: 'project',
      kind: 'decision' as const,
      status: 'confirmed' as const,
      slotKey: 'remodel:tile',
      updatedAt: '2026-11-09T10:00:00Z',
    },
    {
      id: 'dec-b',
      content: 'Bathroom remodel tile choice is honed slate.',
      category: 'project',
      kind: 'decision' as const,
      status: 'confirmed' as const,
      slotKey: 'remodel:tile',
      updatedAt: '2026-11-09T10:01:00Z',
    },
  ];
  const conflicts = detectSlotConflicts(concurrent);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].conflict, true);
  assert.equal(conflicts[0].slotKey, 'remodel:tile');
  assert.deepEqual(conflicts[0].candidates.map(item => item.id).sort(), ['dec-a', 'dec-b']);

  const detailed = recallMemoriesDetailed('What is our bathroom remodel tile choice?', concurrent);
  assert.equal(detailed.conflict, true);
  assert.equal(detailed.conflicts.length, 1);
  assert.deepEqual(detailed.memories.map(item => item.id).sort(), ['dec-a', 'dec-b']);
});

test('detectCredentialLeak blocks raw secrets and seed phrases while admitting personal/health/financial context (AE4)', () => {
  assert.equal(detectCredentialLeak('My OpenAI key is sk-proj-abc1234567890defghijklmno').leaked, true);
  assert.equal(detectCredentialLeak('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def').leaked, true);
  assert.equal(detectCredentialLeak('-----BEGIN OPENSSH PRIVATE KEY----- b3BlbnNzaC1rZXktdjE=').leaked, true);
  assert.equal(
    detectCredentialLeak(
      'Wallet recovery seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident',
    ).leaked,
    true,
  );
  assert.equal(detectCredentialLeak('Home Wi-Fi password is CorrectHorseBatteryStaple99!').leaked, true);

  // Legitimate personal, health, and financial budget context must NOT be blocked
  assert.equal(
    detectCredentialLeak('Training for a half marathon in April despite a mild left knee injury.').leaked,
    false,
  );
  assert.equal(detectCredentialLeak('Keep bathroom remodel budget under $12,000 and avoid glass tile.').leaked, false);

  const candidates = parseMemoryCandidates(
    JSON.stringify({
      memories: [
        { content: 'OpenAI API key is sk-proj-abc1234567890defghijklmno', category: 'fact' },
        { content: 'Training for a half marathon despite a knee injury.', category: 'profile' },
      ],
    }),
    [],
  );
  assert.deepEqual(
    candidates.map(item => item.content),
    ['Training for a half marathon despite a knee injury.'],
  );
});

test('recallMemories boosts confirmed and decision/constraint memories above unreviewed items', () => {
  const items = [
    {
      id: 'unrev',
      content: 'Trip lodging target is downtown hotel.',
      category: 'project',
      kind: 'fact' as const,
      status: 'unreviewed' as const,
      updatedAt: '2026-11-10T01:00:00Z',
    },
    {
      id: 'conf-constraint',
      content: 'Keep trip lodging under $200 per night.',
      category: 'project',
      kind: 'constraint' as const,
      status: 'confirmed' as const,
      updatedAt: '2026-11-09T01:00:00Z',
    },
  ];
  const ranked = recallMemories('trip lodging options', items);
  assert.deepEqual(
    ranked.map(item => item.id),
    ['conf-constraint', 'unrev'],
  );
});

test('unreviewed supersession proposal keeps confirmed memory active until confirmed or dismissed, and preserves multi-hop confirmed chains', () => {
  const dublin = {
    id: 'dublin',
    content: 'Prefers living in Dublin.',
    category: 'preference',
    kind: 'preference' as const,
    slotKey: 'profile:city',
    status: 'confirmed' as const,
    updatedAt: '2026-01-10T00:00:00Z',
  };
  const galwayPending = {
    id: 'galway',
    content: 'Prefers living in Galway.',
    category: 'preference',
    kind: 'preference' as const,
    slotKey: 'profile:city',
    status: 'unreviewed' as const,
    originClass: 'agent' as const,
    supersedesId: 'dublin',
    validFrom: '2026-11-10T00:00:00Z',
    updatedAt: '2026-11-10T00:00:00Z',
  };

  // While Galway awaits review: Dublin stays confirmed, Galway stays unreviewed, no false conflict
  const pendingResolved = resolveMemorySet([dublin, galwayPending]);
  assert.equal(pendingResolved.find(m => m.id === 'dublin')!.status, 'confirmed');
  assert.equal(pendingResolved.find(m => m.id === 'dublin')!.supersededById, undefined);
  assert.equal(pendingResolved.find(m => m.id === 'galway')!.status, 'unreviewed');
  assert.deepEqual(detectSlotConflicts(pendingResolved, 'profile:city', { alreadyResolved: true }), []);
  assert.deepEqual(
    recallMemories('Which city do I prefer? Dublin or Galway?', pendingResolved, 8, {
      alreadyResolved: true,
      confirmedOnly: true,
    }).map(m => m.id),
    ['dublin'],
  );

  // Confirming Galway switches current recall to Galway and supersedes Dublin even before Dublin's status updates
  const confirmedGalway = confirmMemoryStatus(galwayPending, '2026-11-11T00:00:00Z');
  const confirmedResolved = resolveMemorySet([dublin, confirmedGalway]);
  assert.equal(confirmedResolved.find(m => m.id === 'dublin')!.status, 'superseded');
  assert.equal(confirmedResolved.find(m => m.id === 'dublin')!.supersededById, 'galway');
  assert.deepEqual(
    recallMemories('Which city do I prefer? Dublin or Galway?', confirmedResolved, 8, {
      alreadyResolved: true,
      confirmedOnly: true,
    }).map(m => m.id),
    ['galway'],
  );

  // Dismissing (hiding) Galway keeps Dublin confirmed and hidden item never reappears
  const dismissedResolved = resolveMemorySet([dublin, { ...galwayPending, status: 'hidden' as const }]);
  assert.equal(dismissedResolved.find(m => m.id === 'dublin')!.status, 'confirmed');
  assert.equal(dismissedResolved.find(m => m.id === 'galway')!.status, 'hidden');

  // Partial-sync multi-hop confirmed chain: A(stale confirmed) <- B(superseded) <- C(confirmed)
  const chain = resolveMemorySet([
    {
      id: 'city-a',
      content: 'Lives in Cork.',
      category: 'profile',
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'city-b',
      content: 'Lives in Dublin.',
      category: 'profile',
      slotKey: 'profile:city',
      status: 'superseded' as const,
      supersedesId: 'city-a',
      updatedAt: '2026-06-01T00:00:00Z',
    },
    {
      id: 'city-c',
      content: 'Lives in Galway.',
      category: 'profile',
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      supersedesId: 'city-b',
      updatedAt: '2026-11-01T00:00:00Z',
    },
  ]);
  assert.equal(chain.find(m => m.id === 'city-a')!.status, 'superseded');
  assert.equal(chain.find(m => m.id === 'city-b')!.status, 'superseded');
  assert.equal(chain.find(m => m.id === 'city-c')!.status, 'confirmed');

  // Hidden predecessor stays hidden even when referenced by a confirmed successor's supersedesId
  const hiddenPred = resolveMemorySet([
    {
      id: 'hidden-a',
      content: 'Old hidden fact.',
      category: 'fact',
      status: 'hidden' as const,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'conf-b',
      content: 'New confirmed fact.',
      category: 'fact',
      status: 'confirmed' as const,
      supersedesId: 'hidden-a',
      updatedAt: '2026-02-01T00:00:00Z',
    },
  ]);
  assert.equal(hiddenPred.find(m => m.id === 'hidden-a')!.status, 'hidden');
});
