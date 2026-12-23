import assert from 'node:assert/strict';
import test from 'node:test';
import {
  confirmMemoryStatus,
  computeMemoryRevisionFingerprint,
  detectCredentialLeak,
  detectSlotConflicts,
  fuseRecallRankings,
  hasSecretFieldKey,
  isSecretFieldKey,
  normalizeMemoryRecord,
  parseMemoryCandidates,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
  scrubSecretFields,
  type MemoryRecord,
} from '@briand/shared/memory';
import { createJsonlUserLineScanner } from '@briand/shared/memory-extraction-rules';
import {
  buildConnectorSpiffeId,
  buildCoordinatorSpiffeId,
  validateSpiffeActorProvenance,
} from '@briand/shared/capability-contract';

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

test('normalizeMemoryRecord and resolveMemorySet handle legacy records, offline supersession edges, and immutable originClass', () => {
  const legacy = normalizeMemoryRecord({ id: 'leg-1', content: 'Lives in Seattle.', category: 'profile' });
  assert.equal(legacy.status, 'confirmed');
  assert.equal(legacy.originClass, 'user');
  assert.equal(legacy.kind, 'fact');

  // Offline partial-sync: confirmed successor arrived with supersedesId before predecessor's status updated
  const resolved = resolveMemorySet<MemoryRecord>([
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

test('expired or credential-leaking conflicting siblings never leak into detectSlotConflicts, recallMemoriesDetailed, or fuseRecallRankings', () => {
  const nowIso = '2026-12-20T00:00:00.000Z';
  const records = [
    {
      id: 'city-active',
      content: 'Lives in Austin, Texas.',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'city-expired',
      content: 'Lives in Seattle, Washington.',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      effectiveUntil: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'city-secret',
      content: 'Lives in Boston and API_KEY=supersecretvalue123456',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
  ];

  // detectSlotConflicts filters expired (when nowIso given) and credential-leaking records.
  assert.deepEqual(detectSlotConflicts(records, 'profile:city', { nowIso }), []);

  const detailed = recallMemoriesDetailed('Where do I live? Austin Seattle Boston', records, 8, { nowIso });
  assert.equal(detailed.conflict, false);
  assert.deepEqual(detailed.conflicts, []);
  assert.deepEqual(
    detailed.memories.map(m => m.id),
    ['city-active'],
  );

  const fused = fuseRecallRankings(
    detailed.memories,
    [
      { id: 'city-active', score: 0.9 },
      { id: 'city-expired', score: 0.95 },
      { id: 'city-secret', score: 0.99 },
    ],
    records,
    8,
    { nowIso },
  );
  assert.equal(fused.conflict, false);
  assert.deepEqual(fused.conflicts, []);
  assert.deepEqual(
    fused.memories.map(m => m.id),
    ['city-active'],
  );
});

test('recallMemoriesDetailed with confirmedOnly resolves multi-hop superseded chains without resurrecting stale predecessors', () => {
  const chain = [
    {
      id: 'city-a',
      content: 'Lives in Cork.',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      id: 'city-b',
      content: 'Lives in Dublin.',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'superseded' as const,
      supersedesId: 'city-a',
      updatedAt: '2026-06-01T00:00:00Z',
    },
    {
      id: 'city-c',
      content: 'Lives in Galway.',
      category: 'profile',
      kind: 'fact' as const,
      slotKey: 'profile:city',
      status: 'confirmed' as const,
      supersedesId: 'city-b',
      updatedAt: '2026-11-01T00:00:00Z',
    },
  ];

  // Call without alreadyResolved so recallMemoriesDetailed runs resolveMemorySet itself.
  const detailed = recallMemoriesDetailed('Where do I live? Cork Dublin Galway', chain, 8, { confirmedOnly: true });
  assert.equal(detailed.conflict, false, 'Stale city-a must not resurrect and conflict with city-c');
  assert.deepEqual(detailed.conflicts, []);
  assert.deepEqual(
    detailed.memories.map(m => m.id),
    ['city-c'],
  );
});

test('credentials hardening detects reordered/RSA JWKs, base64url after benign paths, dotted secret keys, raw JWK objects, and prototype keys', () => {
  // Reordered JWK ("d" before "kty")
  const reversedJwk = JSON.stringify({
    crv: 'Ed25519',
    d: 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCD',
    kty: 'OKP',
    x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
  });
  assert.equal(detectCredentialLeak(`Key backup: ${reversedJwk}`).leaked, true);

  // 2048-bit RSA JWK where "n" is ~342+ chars between "kty" and "d"
  const rsaPrivateJwk = JSON.stringify({
    kty: 'RSA',
    n: 'A'.repeat(360),
    e: 'AQAB',
    d: 'B'.repeat(360),
  });
  assert.equal(detectCredentialLeak(`RSA key: ${rsaPrivateJwk}`).leaked, true);

  // Symmetric oct JWK with "k"
  const octJwk = JSON.stringify({ kty: 'oct', k: 'GawgguFyGrWKav7AX4VKUg' });
  assert.equal(detectCredentialLeak(`Symmetric key: ${octJwk}`).leaked, true);

  // Public JWK (no "d" / "k") must NOT be falsely flagged
  const publicJwk = JSON.stringify({
    kty: 'OKP',
    crv: 'Ed25519',
    x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo',
  });
  assert.equal(detectCredentialLeak(`Public verification key: ${publicJwk}`).leaked, false);

  // Base64url (- / _) encoded secret AFTER 10 benign file paths (old cap of 8 matches missed this!)
  const benignPaths = Array.from(
    { length: 10 },
    (_, i) => `/home/alice/projects/briand/packages/shared/src/module_dir_${i}/component`,
  ).join(' ');
  const b64UrlSecret = Buffer.from('API_KEY=super_secret_token_999999?>>').toString('base64url');
  assert.match(b64UrlSecret, /[-_]/, 'Ensure fixture exercises base64url alphabet');
  assert.equal(detectCredentialLeak(`${benignPaths} ${b64UrlSecret}`).leaked, true);

  // isSecretFieldKey checks ALL dotted segments
  assert.equal(isSecretFieldKey('privateKeyJwk.d'), true);
  assert.equal(isSecretFieldKey('auth.apiKey.id'), true);
  assert.equal(isSecretFieldKey('user.profile.displayName'), false);

  // scrubSecretFields redacts raw private JWK objects and ignores prototype pollution keys
  const rawPayload = JSON.parse(
    JSON.stringify({
      title: 'Safe note',
      jwkPrivate: { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def', d: 'secret-scalar-1234' },
      jwkOct: { kty: 'oct', k: 'symmetric-secret-1234' },
      jwkPublic: { kty: 'OKP', crv: 'Ed25519', x: 'public-only-value' },
      mixedList: [
        { kty: 'OKP', crv: 'Ed25519', x: 'pub', d: 'priv' },
        { kty: 'OKP', crv: 'Ed25519', x: 'pub-kept' },
      ],
    }),
  );
  Object.defineProperty(rawPayload, '__proto__', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  rawPayload.constructor = { evil: true };
  rawPayload.prototype = { evil: true };

  assert.equal(hasSecretFieldKey({ key: { kty: 'OKP', d: 'secret' } }), true);
  const scrubbed = scrubSecretFields(rawPayload);
  assert.deepEqual(scrubbed, {
    title: 'Safe note',
    jwkPublic: { kty: 'OKP', crv: 'Ed25519', x: 'public-only-value' },
    mixedList: [{ kty: 'OKP', crv: 'Ed25519', x: 'pub-kept' }],
  });
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(Object.hasOwn(scrubbed, '__proto__'), false);
  assert.equal(Object.hasOwn(scrubbed, 'constructor'), false);
  assert.equal(Object.hasOwn(scrubbed, 'prototype'), false);
  assert.deepEqual(scrubSecretFields({ kty: 'OKP', d: 'top-level-secret' }), {});
});

test('normalizeMemoryRecord strips invalid provenance and validateSpiffeActorProvenance strictly validates SPIFFE IDs', () => {
  const validOwnerHash = '0123456789abcdef0123456789abcdef';
  const validConn = {
    spiffeId: buildConnectorSpiffeId(validOwnerHash, 'claude-code'),
    workloadKind: 'connector' as const,
    originClass: 'agent' as const,
    recordedAt: '2026-12-20T00:00:00.000Z',
  };
  assert.equal(validateSpiffeActorProvenance(validConn).valid, true);

  const validCoord = {
    spiffeId: buildCoordinatorSpiffeId(validOwnerHash, 'browser-workspace'),
    workloadKind: 'coordinator' as const,
    originClass: 'user' as const,
    recordedAt: '2026-12-20T00:00:00.000Z',
  };
  assert.equal(validateSpiffeActorProvenance(validCoord).valid, true);

  const validWorker = {
    spiffeId: `spiffe://enbox.id/owner/${validOwnerHash}/worker/wkr-1`,
    workloadKind: 'worker' as const,
    originClass: 'agent' as const,
    recordedAt: '2026-12-20T00:00:00.000Z',
  };
  assert.equal(validateSpiffeActorProvenance(validWorker).valid, true);

  // Short hex test fixtures (6+ hex chars) remain valid while non-hex and <6 chars are rejected.
  assert.equal(
    validateSpiffeActorProvenance({
      spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      workloadKind: 'connector',
      originClass: 'agent',
      recordedAt: '2026-12-20T00:00:00.000Z',
    }).valid,
    true,
  );

  // Invalid SPIFFE IDs that a loose startsWith('spiffe://enbox.id/owner/') previously accepted
  const badSpiffeIds = [
    'spiffe://enbox.id/owner/',
    'spiffe://enbox.id/owner/abc12/connector/claude-code',
    'spiffe://enbox.id/owner/not-hex/connector/claude-code',
    `spiffe://enbox.id/owner/${validOwnerHash}/unknown/claude-code`,
    `spiffe://enbox.id/owner/${validOwnerHash}/connector/bad..client`,
    `spiffe://enbox.id/owner/${validOwnerHash}/connector/claude-code/extra`,
    `spiffe://enbox.id/owner/${validOwnerHash}/connector/claude-code?foo=bar`,
    `spiffe://enbox.id/owner/${validOwnerHash}/coordinator/browser-workspace`, // mismatched with workloadKind: 'connector'
  ];
  for (const spiffeId of badSpiffeIds) {
    assert.equal(
      validateSpiffeActorProvenance({
        spiffeId,
        workloadKind: 'connector',
        originClass: 'agent',
        recordedAt: '2026-12-20T00:00:00.000Z',
      }).valid,
      false,
      `Expected invalid SPIFFE provenance for ${spiffeId}`,
    );
  }

  // normalizeMemoryRecord MUST delete invalid provenance rather than preserving it via ...record spread.
  const normalizedBad = normalizeMemoryRecord({
    id: 'm-bad-prov',
    content: 'Lives in Portland.',
    category: 'profile',
    provenance: {
      spiffeId: 'spiffe://enbox.id/owner/../../spoofed',
      workloadKind: 'connector',
      originClass: 'agent',
      recordedAt: '2026-12-20T00:00:00.000Z',
    },
  });
  assert.equal(normalizedBad.provenance, undefined);
  assert.equal('provenance' in normalizedBad, false);

  const normalizedGood = normalizeMemoryRecord({
    id: 'm-good-prov',
    content: 'Lives in Portland.',
    category: 'profile',
    provenance: validConn,
  });
  assert.deepEqual(normalizedGood.provenance, validConn);
});

test('computeMemoryRevisionFingerprint indexes mergedFromIds and JSONL scanner preserves UTF-8 + allowlist', async () => {
  const mk = (id: string, content: string, mergedFromIds?: string[]): MemoryRecord => ({
    id,
    content,
    status: 'confirmed',
    slotKey: 'city',
    updatedAt: '2026-01-01T00:00:00Z',
    ...(mergedFromIds ? { mergedFromIds } : {}),
  });
  const base = [mk('a', 'Seattle'), mk('b', 'Seattle WA'), mk('m', 'Seattle, WA', ['a', 'b'])];
  const fp1 = await computeMemoryRevisionFingerprint('a', base);
  const fp2 = await computeMemoryRevisionFingerprint('a', [base[0], base[1], mk('m', 'Seattle, Wash', ['a', 'b'])]);
  assert.ok(fp1 && fp2 && fp1.fingerprint !== fp2.fingerprint);

  const scan = (entry: unknown, cap = 1024) => {
    const s = createJsonlUserLineScanner(cap);
    return (s.feed(JSON.stringify(entry)), s.finish());
  };
  const uMsg = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
  const blks = [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b😀東京z' },
  ];
  for (let cap = 1; cap <= 12; cap++) {
    for (const [entry, chkCap] of [
      [uMsg('ab😀東京z'), true],
      [uMsg(blks), false],
    ] as const) {
      const { complete, userText: t } = scan(entry, cap);
      assert.equal(complete, true);
      if (t !== undefined)
        assert.ok(!t.includes('\uFFFD') && Buffer.from(t).toString() === t && (!chkCap || Buffer.byteLength(t) <= cap));
    }
  }
  for (const type of 'progress file-history-snapshot queue-operation custom-event'.split(' '))
    assert.equal(
      scan({ type, role: 'user', message: { role: 'user', content: 'Decision: skip.' } }).userText,
      undefined,
    );
  assert.equal(scan({ type: 'human', content: 'Tea.' }).userText, 'Tea.');
  assert.equal(scan({ type: 'message', role: 'user', content: 'Dark.' }).userText, 'Dark.');
  assert.equal(scan({ type: 'message', content: 'Ambiguous.' }).userText, undefined);
});
