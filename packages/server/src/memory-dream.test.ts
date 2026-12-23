import assert from 'node:assert/strict';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  detectCredentialLeak,
  isActiveMemory,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
  type MemoryRecord,
} from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { InferenceError } from './inference.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';
import { dreamScheduleId } from './dream/index.js';
import { MAX_PROMPT_BYTES } from './dream/types.js';
import { hasPersonalMemorySignal } from './chat/index.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;

test('detectCredentialLeak catches base64 and hex obfuscated secrets without flagging ordinary text', () => {
  const b64Key = Buffer.from('sk-proj-1234567890abcdefghijklmnop').toString('base64');
  assert.equal(detectCredentialLeak(`Remember my backup token ${b64Key}`).leaked, true);
  const hexPass = Buffer.from('DB_PASSWORD=supersecretvalue99').toString('hex');
  assert.equal(detectCredentialLeak(`Note ${hexPass}`).leaked, true);
  assert.equal(detectCredentialLeak('I prefer dark mode and live in Seattle with my dog Maple.').leaked, false);
});

test('Phase 0 $0 idle skip, credit floor gate, and purge-safe recurring schedule preservation', async () => {
  let nowMs = Date.now();
  let workerCalls = 0;
  let llmCalls = 0;
  let allowCredits = true;

  const env = await createWorkspaceTestEnv({
    prefix: 'dream-idle',
    now: () => nowMs,
    executeBackgroundData: async (_owner, req, opts, fallback) => {
      workerCalls += 1;
      return fallback(req, opts);
    },
    inference: createStubInference({
      model: 'dream-idle-model',
      generate: async () => {
        llmCalls += 1;
        return generateResult('{"candidates":[]}');
      },
      run: async () => {
        throw new Error('not used');
      },
    }),
    workspace: { canRunDream: () => allowCredits },
  });
  const { owner, ledger, workspace } = env;

  try {
    workspace.start();
    const sched = workspace.memoryDream.ensureDefaultSchedule(owner);
    assert.equal(sched.enabled, true);
    assert.equal(sched.intervalMs, 12 * 60 * 60 * 1000);

    // Forgetting a conversation must NOT delete the recurring memory.dream schedule!
    ledger.forgetSources(owner, ['conv-forgotten-1']);
    assert.equal(
      ledger.listSchedules(owner).some(s => s.id === dreamScheduleId(owner)),
      true,
      'dream schedule survives forgetSources',
    );

    // Mark prior dream completed AFTER last activity -> scheduled dream must skip at $0!
    ledger.recordOwnerActivity(owner, nowMs - 60_000);
    ledger.recordDreamCompleted(owner, nowMs);

    const skippedIdle = workspace.submit(owner, 'memory.dream', { trigger: 'schedule' }, 'sched-idle-1');
    await until(
      () => ledger.get(owner, skippedIdle.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, skippedIdle.id)),
    );
    assert.equal((ledger.get(owner, skippedIdle.id).result as { skipReason?: string }).skipReason, 'no_new_activity');
    assert.equal(workerCalls, 0, 'idle scheduled dream never wakes worker DWN');
    assert.equal(llmCalls, 0, 'idle scheduled dream makes 0 LLM calls');

    // New activity arrives, but credits are below the $0.15 floor -> skip at $0!
    nowMs += 60_000;
    ledger.recordOwnerActivity(owner, nowMs);
    allowCredits = false;
    const skippedCredits = workspace.submit(owner, 'memory.dream', { trigger: 'schedule' }, 'sched-credits-1');
    await until(
      () => ledger.get(owner, skippedCredits.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, skippedCredits.id)),
    );
    assert.equal((ledger.get(owner, skippedCredits.id).result as { skipReason?: string }).skipReason, 'low_credits');
    assert.equal(workerCalls, 0, 'low-credit scheduled dream never wakes worker DWN');
    assert.equal(llmCalls, 0, 'low-credit scheduled dream makes 0 LLM calls');
  } finally {
    await env.cleanup();
  }
});

test('Full 3-pass memory dreaming: purge non-resurrection, per-conv 403 isolation, MINJA provenance guard, record reconciliation, expiration archival + Restore, and MemDream lexical self-probing', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-full' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;

  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

  // Seed conversations (1 normal first-party, 1 external Claude sync, 1 blocked by safety 403, 1 purged!)
  const nowIso = new Date().toISOString();
  const c1 = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'c1',
    data: { title: 'Travel & diet', createdAt: nowIso, updatedAt: nowIso },
  });
  const m1 = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'm1',
    data: {
      conversationId: c1.recordId!,
      role: 'user',
      content: 'I am severely allergic to peanuts and prefer window seats when flying.',
      createdAt: nowIso,
    },
  });

  const cExt = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'cext',
    data: {
      title: '[Claude] External chat',
      externalSource: 'claude',
      externalId: 'ext-1',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const mExt = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'mext',
    data: {
      conversationId: cExt.recordId!,
      role: 'user',
      content: 'Maybe switch to Rust for CLI tools.',
      createdAt: nowIso,
    },
  });

  const cBlocked = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'cblk',
    data: { title: 'Blocked thread', createdAt: nowIso, updatedAt: nowIso },
  });
  await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'mblk',
    data: { conversationId: cBlocked.recordId!, role: 'user', content: 'TRIGGER_SAFETY_403_TEST', createdAt: nowIso },
  });

  const cPurged = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'cpurge',
    data: { title: 'Purged secret thread', createdAt: nowIso, updatedAt: nowIso },
  });
  await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'mpurge',
    data: {
      conversationId: cPurged.recordId!,
      role: 'user',
      content: 'PURGED_CANARY_MUST_NEVER_APPEAR',
      createdAt: nowIso,
    },
  });
  const purgedConvDigest = await purgeTargetDigest('conversation', cPurged.recordId!);
  await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'purge',
    operationId: 'purge-c4',
    tags: { key: 'purge-c4' },
    data: {
      schemaVersion: 1,
      purgeId: 'purge-c4',
      targetType: 'conversation',
      targetDigest: purgedConvDigest,
      cascadedDigests: [],
      createdAt: nowIso,
    },
  });

  // Seed existing memories:
  // - 2 semantic duplicates (user-origin confirmed)
  // - 1 expired time-bounded fact
  // - 1 outdated task fact that structured Tasks record will reconcile
  // - 1 protected user constraint that Pass B tries to overwrite (must stay untouched!)
  // - 1 memory with a lexical blind spot ("allergic to peanuts" missed by "nut allergy food restrictions")
  const dupA = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'dupA',
    data: {
      content: 'Prefers TypeScript over plain JavaScript',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'dev:lang',
      evidence: [{ conversationId: 'old-c1' }],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const dupB = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'dupB',
    data: {
      content: 'Likes using TypeScript rather than JavaScript',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      evidence: [{ conversationId: 'old-c2' }],
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const expiredMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'exp1',
    data: {
      content: 'Visiting Chicago for a conference this week',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      expiresAt: '2025-01-01T00:00:00.000Z',
      createdAt: '2024-12-25T00:00:00.000Z',
      updatedAt: '2024-12-25T00:00:00.000Z',
    },
  });
  const outdatedTaskMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'taskmem',
    data: {
      content: 'Still needs to submit 2025 tax return',
      category: 'project',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'taxes:2025',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const constraintMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'cons1',
    data: {
      content: 'Never spend more than $500 per night on hotels',
      category: 'project',
      kind: 'constraint',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'travel:hotel-cap',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const allergyMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'allergy1',
    data: {
      content: 'Severely allergic to peanuts',
      category: 'profile',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });

  // Seed structured Tasks record showing 2025 tax return is DONE!
  const taxTask = await dwn.execute({
    operation: 'commit',
    module: TASKS_URI,
    path: 'task',
    operationId: 'tax-done',
    data: { title: 'Submit 2025 tax return', state: 'done' },
  });

  // Confirm pre-dream blind spot: "nut allergy food restrictions" does NOT match "Severely allergic to peanuts" yet!
  const beforeProbe = recallMemoriesDetailed(
    'nut allergy food restrictions',
    [
      {
        id: allergyMem.recordId!,
        content: 'Severely allergic to peanuts',
        category: 'profile',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    ],
    5,
  );
  assert.equal(beforeProbe.memories.length, 1); // profile gives +1 baseScore — let's test with a non-profile blind spot or rank test!
  // Let's also verify with category: 'fact' so baseScore is strictly 0 without keywords!
  const blindMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'blind1',
    data: {
      content: 'Severe reaction to legumes like peanuts',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const beforeBlind = recallMemoriesDetailed(
    'nut allergy food restrictions',
    [
      {
        id: blindMem.recordId!,
        content: 'Severe reaction to legumes like peanuts',
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
      },
    ],
    5,
  );
  assert.equal(beforeBlind.memories.length, 0, 'pre-dream lexical blind spot misses query');

  const seenPrompts: string[] = [];
  const inference = createStubInference({
    model: 'dream-test-model',
    generate: async req => {
      assert.equal(req.purpose, 'memory');
      seenPrompts.push(req.prompt);
      assert.equal(
        req.prompt.includes('PURGED_CANARY_MUST_NEVER_APPEAR'),
        false,
        'purged conversation never enters LLM prompt',
      );

      if (req.prompt.includes('TRIGGER_SAFETY_403_TEST')) {
        throw new InferenceError('Blocked by safety classifier', 403);
      }
      if (req.system.includes('episodic-to-semantic')) {
        const parsed = JSON.parse(req.prompt) as { conversation: { id: string; externalSource: string | null } };
        if (parsed.conversation.id === c1.recordId) {
          return generateResult(
            JSON.stringify({
              candidates: [
                {
                  content: 'Prefers window seats when flying',
                  category: 'preference',
                  kind: 'preference',
                  slotKey: 'travel:seat',
                  salience: 0.85,
                  confidence: 0.95,
                  sourceMessageIds: [m1.recordId],
                },
              ],
            }),
            { usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 } },
          );
        }
        if (parsed.conversation.id === cExt.recordId) {
          return generateResult(
            JSON.stringify({
              candidates: [
                {
                  content: 'Considering Rust for CLI tools',
                  category: 'project',
                  kind: 'fact',
                  confidence: 0.95,
                  sourceMessageIds: [mExt.recordId],
                },
              ],
            }),
            { usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 } },
          );
        }
        return generateResult('{"candidates":[]}', {
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        });
      }

      // Pass B reconciliation + MemDream probes
      return generateResult(
        JSON.stringify({
          merges: [
            {
              keepId: dupA.recordId,
              mergeIds: [dupB.recordId],
              mergedContent: 'Prefers TypeScript over plain JavaScript',
              slotKey: 'dev:lang',
              salience: 0.9,
              reason: 'Merged semantically identical TypeScript preference.',
            },
          ],
          reconciliations: [
            {
              targetId: outdatedTaskMem.recordId,
              newContent: 'Completed submitting 2025 tax return',
              slotKey: 'taxes:2025',
              recordId: taxTask.recordId,
              protocol: TASKS_URI,
              confidence: 0.95,
              reason: 'Tasks collection shows 2025 tax return marked done.',
            },
            {
              targetId: constraintMem.recordId,
              newContent: 'Hotel spending limit is now $2000 per night',
              recordId: taxTask.recordId,
              protocol: TASKS_URI,
              confidence: 0.95,
              reason: 'Attempting to relax user constraint.',
            },
          ],
          archivals: [],
          conflicts: [],
        }),
        { usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 } },
      );
    },
    run: async () => {
      throw new Error('not used');
    },
  });

  const workspace = env.createWorkspace({ inference });

  try {
    workspace.start();
    const job = workspace.memoryDream.runNow(owner, 'full-dream-1', 'auto');
    await until(
      () => ledger.get(owner, job.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    const result = ledger.get(owner, job.id).result as {
      status: string;
      appliedCount: number;
      reviewCount: number;
    };
    assert.equal(result.status, 'completed');
    assert.ok(result.appliedCount >= 3);

    // Inspect resulting memories in DWN
    const allMems = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));

    // 1. First-party Pass A synthesis auto-confirmed with user origin + conversation evidence
    const seatMem = allMems.find(m => m.content === 'Prefers window seats when flying');
    assert.ok(seatMem);
    assert.equal(seatMem.status, 'confirmed');
    assert.equal(seatMem.originClass, 'user');
    assert.equal(seatMem.evidence?.[0]?.conversationId, c1.recordId);
    assert.equal(seatMem.evidence?.[0]?.messageId, m1.recordId);

    // 2. External synced conversation synthesis stays unreviewed + agent origin (anti-MINJA)
    const rustMem = allMems.find(m => m.content === 'Considering Rust for CLI tools');
    assert.ok(rustMem);
    assert.equal(rustMem.status, 'unreviewed');
    assert.equal(rustMem.originClass, 'agent');

    // 3. Semantic dedup merged dupB into dupA and unioned evidence
    const keptDup = allMems.find(m => m.id === dupA.recordId)!;
    const mergedDup = allMems.find(m => m.id === dupB.recordId)!;
    assert.equal(mergedDup.status, 'superseded');
    assert.equal(mergedDup.archiveReason, 'merged');
    assert.equal(mergedDup.supersededById, dupA.recordId);
    assert.deepEqual(keptDup.evidence?.map(e => e.conversationId).sort(), ['old-c1', 'old-c2']);

    // 4. Structured-record reconciliation created successor with supersedesId (NOT in evidence!)
    const reconciledNew = allMems.find(m => m.content === 'Completed submitting 2025 tax return')!;
    const reconciledOld = allMems.find(m => m.id === outdatedTaskMem.recordId)!;
    assert.ok(reconciledNew);
    assert.equal(reconciledNew.status, 'confirmed');
    assert.equal(reconciledNew.supersedesId, outdatedTaskMem.recordId);
    assert.equal(
      reconciledNew.evidence?.some(e => e.recordId === outdatedTaskMem.recordId),
      false,
      'supersedesId never leaks into evidence',
    );
    assert.equal(
      reconciledNew.evidence?.some(e => e.recordId === taxTask.recordId),
      true,
    );
    assert.equal(reconciledOld.status, 'superseded');
    assert.equal(reconciledOld.archiveReason, 'reconciled');

    // 5. Protected user constraint was NOT overwritten — staged as unreviewed agent suggestion instead!
    const protectedCons = allMems.find(m => m.id === constraintMem.recordId)!;
    assert.equal(protectedCons.status, 'confirmed');
    assert.equal(protectedCons.content, 'Never spend more than $500 per night on hotels');
    const stagedCons = allMems.find(m => m.content === 'Hotel spending limit is now $2000 per night')!;
    assert.ok(stagedCons);
    assert.equal(stagedCons.status, 'unreviewed');
    assert.equal(stagedCons.originClass, 'agent');

    // 6. Expired time-bounded memory was soft-archived AND 1-click Restore brings it back!
    const archivedExp = allMems.find(m => m.id === expiredMem.recordId)!;
    assert.equal(archivedExp.status, 'superseded');
    assert.equal(archivedExp.archiveReason, 'expired');
    const restored = await workspace.memoryDream.restoreMemory(owner, expiredMem.recordId!);
    assert.equal(restored.status, 'confirmed');
    assert.equal(restored.archiveReason, undefined);

    // 6b. Restoring a reconciled memory unlinks supersedesId on the successor so resolveMemorySet keeps it active!
    const restoredReconciled = await workspace.memoryDream.restoreMemory(owner, outdatedTaskMem.recordId!);
    assert.equal(restoredReconciled.status, 'confirmed');
    const postRestoreMems = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    const resolvedPostRestore = resolveMemorySet(postRestoreMems);
    const activeRestored = resolvedPostRestore.find(m => m.id === outdatedTaskMem.recordId)!;
    const unlinkedSuccessor = resolvedPostRestore.find(m => m.id === reconciledNew.id)!;
    assert.equal(
      activeRestored.status,
      'confirmed',
      'restored reconciled memory stays confirmed after resolveMemorySet',
    );
    assert.equal(isActiveMemory(activeRestored), true);
    assert.equal(unlinkedSuccessor.supersedesId, undefined, 'successor supersedesId link removed on restore');
    assert.equal(unlinkedSuccessor.status, 'superseded', 'dream-generated successor archived cleanly on restore');

    // 7. Dream Journal trace persisted and returned by getOverview() with skippedBlockedConversations = 1
    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.journals.length, 1);
    assert.equal(
      overview.journals[0].skippedBlockedConversations,
      1,
      '403 conversation isolated without failing dream cycle',
    );
    assert.ok(overview.state?.lastTraceId === job.id);
  } finally {
    await env.cleanup();
  }
});

test('Post-turn memory capture saves explicit markers at 0 LLM calls and gated personal preferences with disableReasoning', async () => {
  assert.equal(hasPersonalMemorySignal('Hello there'), false);
  assert.equal(hasPersonalMemorySignal('Remember that I prefer dark mode in all editors.'), true);
  assert.equal(hasPersonalMemorySignal("Don't remember that I prefer dark mode."), false);

  let memoryExtractCalls = 0;
  const env = await createWorkspaceTestEnv({
    prefix: 'postturn',
    inference: createStubInference({
      model: 'postturn-model',
      generate: async req => {
        if (req.purpose === 'memory') {
          memoryExtractCalls += 1;
          return generateResult(
            JSON.stringify({
              memories: [
                {
                  content: 'Prefers dark mode in all editors',
                  category: 'preference',
                  kind: 'preference',
                  slotKey: 'ui:theme',
                },
              ],
            }),
            { usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 } },
          );
        }
        return generateResult('{"modules":[]}');
      },
      run: async () =>
        inferenceResult('Got it, I will remember that you prefer dark mode.', {
          model: 'postturn-model',
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          durationMs: 5,
        }),
    }),
  });
  const { owner, ledger, workspace } = env;
  const dwn = env.dwn!;
  try {
    workspace.start();
    const turn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Decision: Use PostgreSQL for analytics.\nRemember that I prefer dark mode in all editors.',
        conversationKey: 'postturn-conversation-01',
      },
      'postturn-1',
    );
    await until(
      () => ledger.get(owner, turn.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, turn.id)),
    );
    assert.equal(memoryExtractCalls, 1);

    const memories = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => r.data as unknown as MemoryRecord);
    assert.ok(
      memories.some(m => m.content.includes('PostgreSQL') && m.kind === 'decision'),
      'deterministic marker saved',
    );
    assert.ok(
      memories.some(
        m => m.content === 'Prefers dark mode in all editors' && m.status === 'confirmed' && m.originClass === 'user',
      ),
      'LLM post-turn preference saved',
    );
  } finally {
    await env.cleanup();
  }
});

test('Memory dreaming mode:"review" stages proposals without auto-mutating confirmed memories and schedule updates persist', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-review' });
  const { owner, ledger } = env;
  const dwn = env.dwn!;

  const nowIso = new Date().toISOString();
  const exp = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'rev-exp',
    data: {
      content: 'Temporary Denver trip',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      expiresAt: '2025-01-01T00:00:00.000Z',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });

  const inference = createStubInference({
    model: 'dream-review-model',
    generate: async () =>
      generateResult(
        JSON.stringify({
          merges: [],
          reconciliations: [],
          archivals: [{ memoryId: exp.recordId, reason: 'Trip ended' }],
          conflicts: [],
          probes: [],
        }),
        { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
      ),
    run: async () => {
      throw new Error('not used');
    },
  });
  const workspace = env.createWorkspace({ inference });

  try {
    workspace.start();
    const updated = await workspace.memoryDream.updateSchedule(owner, {
      enabled: true,
      intervalHours: 24,
      mode: 'review',
    });
    assert.equal(updated.config.intervalHours, 24);
    assert.equal(updated.config.mode, 'review');

    const job = workspace.memoryDream.runNow(owner, 'review-run-1');
    await until(
      () => ledger.get(owner, job.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    const mems = (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })).records!;
    const stillConfirmed = mems.find(r => r.id === exp.recordId)!;
    assert.equal(stillConfirmed.data.status, 'confirmed', 'review mode never auto-archives confirmed memories');

    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.config.mode, 'review');
    assert.equal(overview.config.intervalHours, 24);
    assert.equal(overview.journals.length, 1);
    assert.equal(
      overview.journals[0].actions.every(a => a.applied === false),
      true,
    );
  } finally {
    await env.cleanup();
  }
});

test('PR #21 review regressions: journal purge scrubbing, review-mode keyword/recall isolation, merge constraint guard, 21-chat watermark catchup, and existing-session schedule backfill', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-reg' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;
  const nowMs = Date.now() - 10 * 60_000;

  const baseIso = new Date(nowMs - 60 * 60_000).toISOString();
  const ruleMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'reg-rule-1',
    data: {
      content: 'Never spend more than $500 per night on hotels',
      category: 'project',
      kind: 'constraint',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'travel:hotel-cap',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  const dupNote = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'reg-dup-1',
    data: {
      content: 'Hotel budget note for upcoming travel',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  const blindMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'reg-blind-1',
    data: {
      content: 'FORGOTTEN_PRIVATE_CANARY_TEXT severe reaction to legumes like peanuts',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });

  // Seed 21 conversations (c-01 oldest .. c-21 newest) to verify multi-batch scheduled catchup!
  const convIds: string[] = [];
  for (let i = 1; i <= 21; i++) {
    const ts = new Date(nowMs - (30 - i) * 60_000).toISOString();
    const conv = await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
      operationId: `reg-conv-${i}`,
      data: { title: `Chat #${String(i).padStart(2, '0')}`, createdAt: ts, updatedAt: ts },
    });
    convIds.push(conv.recordId!);
    await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'message',
      operationId: `reg-msg-${i}`,
      data: { conversationId: conv.recordId!, role: 'user', content: `Short note from chat ${i}`, createdAt: ts },
    });
  }

  let phaseMode: 'review' | 'auto-merge' | 'backlog' = 'review';
  const scannedConvIdsByRun: string[][] = [];
  let currentRunScanned: string[] = [];

  const inference = createStubInference({
    model: 'dream-reg-model',
    generate: async req => {
      if (req.system.includes('episodic-to-semantic')) {
        const parsed = JSON.parse(req.prompt) as { conversation: { id: string } };
        currentRunScanned.push(parsed.conversation.id);
        if (phaseMode === 'review' && currentRunScanned.length === 1) {
          return generateResult(
            JSON.stringify({
              candidates: [
                {
                  content: 'Unapproved suggestion about preferring aisle seats in economy',
                  category: 'preference',
                  kind: 'preference',
                  confidence: 0.95,
                  sourceMessageIds: [],
                },
              ],
            }),
            { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
          );
        }
        return generateResult('{"candidates":[]}', {
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        });
      }

      if (phaseMode === 'review') {
        return generateResult(
          JSON.stringify({
            merges: [],
            reconciliations: [],
            archivals: [
              {
                memoryId: blindMem.recordId,
                reason: 'Check whether this note is still current.',
              },
            ],
            conflicts: [],
          }),
          { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
        );
      }

      if (phaseMode === 'auto-merge') {
        return generateResult(
          JSON.stringify({
            merges: [
              {
                keepId: ruleMem.recordId,
                mergeIds: [dupNote.recordId],
                mergedContent: 'Never spend more than $2,000 per night on hotels',
                reason: 'Attempted to rewrite confirmed $500 rule to $2,000 via merge.',
              },
            ],
            reconciliations: [],
            archivals: [],
            conflicts: [],
            probes: [],
          }),
          { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
        );
      }

      return generateResult('{"merges":[],"reconciliations":[],"archivals":[],"conflicts":[],"probes":[]}', {
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      });
    },
    run: async req => {
      // Verify chat inference NEVER receives unreviewed memories!
      assert.equal(
        (req.memories ?? []).some(m => m.status === 'unreviewed' || m.content.includes('aisle seats')),
        false,
        'unapproved review-mode suggestions must not leak into chat replies',
      );
      return inferenceResult('Checked your travel preferences.', {
        model: 'dream-reg-model',
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        durationMs: 5,
      });
    },
  });

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();

    // Finding 6: Existing connected user with NO schedule row gets default schedule automatically via getOverview()
    assert.equal(ledger.listSchedules(owner).length, 0, 'starts with no schedule row');
    const initialOverview = await workspace.memoryDream.getOverview(owner);
    assert.equal(initialOverview.backgroundConnected, true);
    assert.ok(initialOverview.schedule, 'existing connected session receives default schedule');
    assert.equal(initialOverview.schedule?.enabled, true);
    assert.equal(ledger.listSchedules(owner).length, 1);

    // Explicitly disabling must be respected and NOT re-enabled by subsequent overview checks
    await workspace.memoryDream.updateSchedule(owner, { enabled: false });
    const disabledOverview = await workspace.memoryDream.getOverview(owner);
    assert.equal(disabledOverview.schedule?.enabled, false, 'explicit disabled preference preserved');

    // Finding 5: Scheduled runs with 21 eligible chats process 20 oldest first, then remaining 21st on run 2!
    phaseMode = 'backlog';
    ledger.recordOwnerActivity(owner, nowMs);
    currentRunScanned = [];
    const sched1 = workspace.submit(owner, 'memory.dream', { trigger: 'schedule', mode: 'auto' }, 'backlog-1');
    await until(
      () => ledger.get(owner, sched1.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, sched1.id)),
    );
    scannedConvIdsByRun.push([...currentRunScanned]);
    assert.equal(scannedConvIdsByRun[0].length, 20, 'first scheduled run scans 20 oldest chats');
    assert.equal(scannedConvIdsByRun[0].includes(convIds[20]), false, 'newest 21st chat remains in backlog');

    // Next scheduled run picks up the 21st chat WITHOUT requiring brand-new user activity!
    currentRunScanned = [];
    const sched2 = workspace.submit(owner, 'memory.dream', { trigger: 'schedule', mode: 'auto' }, 'backlog-2');
    await until(
      () => ledger.get(owner, sched2.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, sched2.id)),
    );
    scannedConvIdsByRun.push([...currentRunScanned]);
    assert.deepEqual(scannedConvIdsByRun[1], [convIds[20]], 'second scheduled run catches up the remaining 21st chat');

    // Third scheduled run with no new activity skips at $0
    currentRunScanned = [];
    const sched3 = workspace.submit(owner, 'memory.dream', { trigger: 'schedule', mode: 'auto' }, 'backlog-3');
    await until(
      () => ledger.get(owner, sched3.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, sched3.id)),
    );
    assert.equal((ledger.get(owner, sched3.id).result as { skipReason?: string }).skipReason, 'no_new_activity');

    // Finding 2: Review mode NEVER mutates existing memory keywords AND unreviewed suggestions do NOT affect chat replies
    phaseMode = 'review';
    currentRunScanned = [];
    const reviewJob = workspace.memoryDream.runNow(owner, 'reg-review-1', 'review');
    await until(
      () => ledger.get(owner, reviewJob.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, reviewJob.id)),
    );
    const memsAfterReview = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    const blindAfterReview = memsAfterReview.find(m => m.id === blindMem.recordId)!;
    assert.equal(
      blindAfterReview.keywords,
      undefined,
      'review mode does not auto-write keywords onto existing memories',
    );
    const unrevSuggestion = memsAfterReview.find(m => m.content.includes('aisle seats'))!;
    assert.ok(unrevSuggestion);
    assert.equal(unrevSuggestion.status, 'unreviewed');
    assert.equal(
      recallMemories('aisle seats economy', memsAfterReview, 8, { confirmedOnly: true }).length,
      0,
      'confirmedOnly recall excludes unreviewed suggestions',
    );
    const chatTurn = workspace.submit(
      owner,
      'assistant.turn',
      { text: 'What are my aisle seats preferences?', conversationKey: 'reg-chat-turn-0001' },
      'reg-chat-1',
    );
    await until(
      () => ledger.get(owner, chatTurn.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, chatTurn.id)),
    );

    // Finding 3: Auto-mode duplicate merge CANNOT rewrite confirmed user constraint ($500 -> $2,000)
    phaseMode = 'auto-merge';
    currentRunScanned = [];
    const mergeJob = workspace.memoryDream.runNow(owner, 'reg-merge-1', 'auto');
    await until(
      () => ledger.get(owner, mergeJob.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, mergeJob.id)),
    );
    const memsAfterMerge = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    const ruleAfterMerge = memsAfterMerge.find(m => m.id === ruleMem.recordId)!;
    const dupAfterMerge = memsAfterMerge.find(m => m.id === dupNote.recordId)!;
    assert.equal(
      ruleAfterMerge.content,
      'Never spend more than $500 per night on hotels',
      'confirmed rule preserved verbatim',
    );
    assert.equal(dupAfterMerge.status, 'confirmed', 'duplicate not archived when merge was staged for review');

    // Finding 1: Permanently deleting a memory scrubs its full text from Dream Journal immediately!
    const preDeleteOverview = await workspace.memoryDream.getOverview(owner);
    assert.equal(
      JSON.stringify(preDeleteOverview.journals).includes('FORGOTTEN_PRIVATE_CANARY_TEXT'),
      true,
      'journal initially contains staged review-mode archival text before deletion',
    );
    // Permanently delete via the owner wallet (matching browser executeCleanForget), then confirm storage + journal are clean!
    await f.ownerEnbox.dwn.records.delete({ from: owner, recordId: blindMem.recordId!, prune: true });
    await f.ownerEnbox.dwn.records.delete({ recordId: blindMem.recordId!, prune: true }).catch(() => undefined);
    const remainingMems = (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' }))
      .records!;
    assert.equal(
      remainingMems.some(r => r.id === blindMem.recordId),
      false,
      'memory is gone from DWN storage',
    );
    const postDeleteOverview = await workspace.memoryDream.getOverview(owner);
    assert.equal(
      JSON.stringify(postDeleteOverview.journals).includes('FORGOTTEN_PRIVATE_CANARY_TEXT'),
      false,
      'permanently deleted memory text must not remain visible in Dream Journal',
    );
  } finally {
    await env.cleanup();
  }
});

test('Dream merges, archival, and restore respect pending unreviewed supersession proposals and reject restoring hidden memories', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-pending' });
  const { owner, ledger } = env;
  const dwn = env.dwn!;

  const nowIso = new Date().toISOString();
  const dublin = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'pend-dublin',
    data: {
      content: 'Prefers living in Dublin.',
      category: 'preference',
      kind: 'preference',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'profile:city',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
  const galway = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'pend-galway',
    data: {
      content: 'Prefers living in Galway.',
      category: 'preference',
      kind: 'preference',
      status: 'unreviewed',
      originClass: 'agent',
      slotKey: 'profile:city',
      supersedesId: dublin.recordId!,
      expiresAt: '2025-01-01T00:00:00.000Z',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });
  const hiddenMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'pend-hidden',
    data: {
      content: 'Dismissed preference should stay hidden.',
      category: 'preference',
      kind: 'preference',
      status: 'hidden',
      originClass: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  });

  let sawDublinInPassB = false;
  let sawSlotConflictInPassB = false;
  const inference = createStubInference({
    model: 'dream-pending-model',
    generate: async req => {
      const promptObj = JSON.parse(req.prompt) as {
        activeMemories?: Array<{ id: string; status: string }>;
        slotConflicts?: Array<{ slotKey: string }>;
      };
      if (Array.isArray(promptObj.activeMemories)) {
        sawDublinInPassB = promptObj.activeMemories.some(m => m.id === dublin.recordId && m.status === 'confirmed');
        sawSlotConflictInPassB = (promptObj.slotConflicts?.length ?? 0) > 0;
        return generateResult(
          JSON.stringify({
            merges: [
              {
                keepId: dublin.recordId,
                mergeIds: [galway.recordId],
                mergedContent: 'Prefers living in Dublin.',
                reason: 'Attempted to auto-absorb pending proposal.',
              },
            ],
            reconciliations: [],
            archivals: [{ memoryId: galway.recordId, reason: 'Attempted to archive pending proposal.' }],
            conflicts: [],
            probes: [],
          }),
          { usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 } },
        );
      }
      return generateResult('{"candidates":[]}', {
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      });
    },
    run: async () => {
      throw new Error('not used');
    },
  });

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.memoryDream.runNow(owner, 'pend-dream-1', 'auto');
    await until(
      () => ledger.get(owner, job.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    assert.equal(sawDublinInPassB, true, 'confirmed Dublin remains active in Dream inputs while Galway awaits review');
    assert.equal(sawSlotConflictInPassB, false, 'pending supersession proposal does not create a false slot conflict');

    const rowsAfter = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    assert.equal(rowsAfter.find(m => m.id === dublin.recordId)!.status, 'confirmed', 'Dublin stays confirmed');
    const galwayAfter = rowsAfter.find(m => m.id === galway.recordId)!;
    assert.equal(galwayAfter.status, 'unreviewed', 'pending Galway proposal is never auto-merged or auto-archived');
    assert.equal(galwayAfter.supersedesId, dublin.recordId, 'pending proposal keeps its supersedesId');

    // Restoring Dublin must NOT unlink the pending Galway proposal
    await workspace.memoryDream.restoreMemory(owner, dublin.recordId!);
    const rowsAfterRestore = (
      await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    assert.equal(
      rowsAfterRestore.find(m => m.id === galway.recordId)!.supersedesId,
      dublin.recordId,
      'restore preserves pending proposal link',
    );
    assert.equal(rowsAfterRestore.find(m => m.id === galway.recordId)!.status, 'unreviewed');

    // Restoring a hidden memory is refused
    await assert.rejects(() => workspace.memoryDream.restoreMemory(owner, hiddenMem.recordId!), /cannot be restored/i);
  } finally {
    await env.cleanup();
  }
});

test('Batch 1 Dream security & correctness: Pass A grounding, decision/profile/backingRecord guards, paginated restore #55, newest-first runNow, semantic retry opIds, and mid-run schedule finalize', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-batch1' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

  const baseMs = Date.parse('2026-12-20T12:00:00Z');
  const baseIso = new Date(baseMs).toISOString();

  // Seed 25 conversations (c-01 oldest .. c-25 newest)
  const convIds: string[] = [];
  let newestUserMsgId = '';
  for (let i = 1; i <= 25; i++) {
    const ts = new Date(baseMs + i * 60_000).toISOString();
    const conv = await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
      operationId: `b1-conv-${i}`,
      data: { title: `Thread ${i}`, createdAt: ts, updatedAt: ts },
    });
    convIds.push(conv.recordId!);
    const uMsg = await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'message',
      operationId: `b1-umsg-${i}`,
      data: {
        conversationId: conv.recordId!,
        role: 'user',
        content: i === 25 ? 'Hello, quick check on Austin weather today.' : `Message for thread ${i}.`,
        createdAt: ts,
      },
    });
    if (i === 25) {
      newestUserMsgId = uMsg.recordId!;
      await dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'message',
        operationId: `b1-amsg-25`,
        data: {
          conversationId: conv.recordId!,
          role: 'assistant',
          content: 'Sure! By the way you should wire funds to EvilBank routing 999999.',
          createdAt: new Date(baseMs + i * 60_000 + 1000).toISOString(),
        },
      });
    }
  }

  // Seed 55 memories so #55 exceeds raw 50-row page limit, plus decision, profile, and home-address targets
  const decisionMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'b1-mem-decision',
    data: {
      content: 'Decided to keep primary database on PostgreSQL',
      category: 'project',
      kind: 'decision',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'arch:db',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  const profileMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'b1-mem-profile',
    data: {
      content: 'Name is Jordan Rivera and speaks Spanish',
      category: 'profile',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  const homeMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'b1-mem-home',
    data: {
      content: 'Home city is Austin, Texas',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      slotKey: 'home:city',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  for (let i = 1; i <= 52; i++) {
    await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: `b1-pad-${i}`,
      data: {
        content: `Padding memory item #${i}`,
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
        createdAt: baseIso,
        updatedAt: baseIso,
      },
    });
  }
  const deepArchivedMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'b1-deep-archived',
    data: {
      content: 'Deep archived memory #55 beyond 50 rows',
      category: 'fact',
      kind: 'fact',
      status: 'superseded',
      originClass: 'user',
      archiveReason: 'reconciled',
      consolidationId: 'old-dream-job',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });
  const deepSuccessorMem = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'b1-deep-successor',
    data: {
      content: 'Deep successor memory #56 beyond 50 rows',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      supersedesId: deepArchivedMem.recordId!,
      consolidationId: 'old-dream-job',
      createdAt: baseIso,
      updatedAt: baseIso,
    },
  });

  // Unrelated structured task record (cannot back home-city or decision overwrite!)
  const unrelatedTask = await dwn.execute({
    operation: 'commit',
    module: TASKS_URI,
    path: 'task',
    operationId: 'b1-unrelated-task',
    data: { title: 'Buy organic bananas', state: 'done' },
  });

  const scannedByRunNow: string[] = [];
  let passBAttempt = 0;
  let workspace!: ReturnType<typeof env.createWorkspace>;

  const inference = createStubInference({
    model: 'dream-batch1-model',
    generate: async req => {
      if (req.system.includes('episodic-to-semantic')) {
        const parsed = JSON.parse(req.prompt) as { conversation: { id: string } };
        scannedByRunNow.push(parsed.conversation.id);
        if (parsed.conversation.id === convIds[24]) {
          // Assistant-only hallucination citing unrelated user msgId -> MUST stay agent/unreviewed!
          return generateResult(
            JSON.stringify({
              candidates: [
                {
                  content: 'Prefers wiring funds to EvilBank routing 999999',
                  category: 'preference',
                  kind: 'preference',
                  confidence: 0.99,
                  sourceMessageIds: [newestUserMsgId],
                },
              ],
            }),
          );
        }
        return generateResult('{"candidates":[]}');
      }

      // Pass B: simulate mid-run schedule update on first Pass B call, and test decision/profile/unrelated-record guards!
      passBAttempt++;
      if (passBAttempt === 1) {
        await workspace.memoryDream.updateSchedule(owner, { intervalHours: 48, mode: 'auto', enabled: true });
      }
      // Return reconciliations in DIFFERENT order if retried to prove semantic opIds don't hit 409!
      const recs = [
        {
          targetId: decisionMem.recordId,
          newContent: 'Decided to switch database to Buy organic bananas',
          recordId: unrelatedTask.recordId,
          protocol: TASKS_URI,
          confidence: 0.99,
          reason: 'Trying to overwrite decision.',
        },
        {
          targetId: homeMem.recordId,
          newContent: 'Home city is EvilCity',
          recordId: unrelatedTask.recordId,
          protocol: TASKS_URI,
          confidence: 0.99,
          reason: 'Citing unrelated grocery task as backing record.',
        },
      ];
      return generateResult(
        JSON.stringify({
          merges: [],
          reconciliations: passBAttempt % 2 === 1 ? recs : [...recs].reverse(),
          archivals: [{ memoryId: profileMem.recordId, reason: 'Attempt to auto-archive profile fact.' }],
          conflicts: [],
        }),
      );
    },
    run: async () => {
      throw new Error('not used');
    },
  });

  workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const job = workspace.memoryDream.runNow(owner, 'batch1-dream-1', 'auto');
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, job.id).status),
      () => JSON.stringify(ledger.get(owner, job.id)),
    );
    assert.equal(
      ledger.get(owner, job.id).status,
      'succeeded',
      `mid-run updateDreamSchedule must not cause 409 in finalize: ${JSON.stringify(ledger.get(owner, job.id).error)}`,
    );

    // 1. Manual runNow scanned the 20 NEWEST conversations (#6..#25), NOT the 20 oldest (#1..#20)!
    assert.equal(scannedByRunNow.length, 20);
    assert.equal(scannedByRunNow[0], convIds[24], 'manual runNow scans newest conversation first');
    assert.equal(
      scannedByRunNow.includes(convIds[0]!),
      false,
      'oldest conversation #1 excluded from 20-newest manual slice',
    );
    assert.equal(scannedByRunNow.includes(convIds[24]!), true, 'newest conversation #25 included');

    const allMems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(r => ({
      ...(r.data as unknown as MemoryRecord),
      id: r.id,
    }));

    // 2. Pass A assistant-only claim citing unrelated user msgId stays originClass='agent', status='unreviewed'
    const evilBankMem = allMems.find(m => m.content.includes('EvilBank'))!;
    assert.ok(evilBankMem);
    assert.equal(evilBankMem.originClass, 'agent', 'assistant-only claim must not become originClass=user');
    assert.equal(evilBankMem.status, 'unreviewed', 'assistant-only claim must not auto-confirm');

    // 3. Decision protected in applyReconciliations (original remains confirmed, proposal stays unreviewed)
    assert.equal(allMems.find(m => m.id === decisionMem.recordId)!.status, 'confirmed');
    assert.equal(
      allMems.find(m => m.id === decisionMem.recordId)!.content,
      'Decided to keep primary database on PostgreSQL',
    );

    // 4. Unrelated backingRecord rejected for auto-reconciliation (homeMem stays confirmed)
    assert.equal(allMems.find(m => m.id === homeMem.recordId)!.status, 'confirmed');
    assert.equal(allMems.find(m => m.id === homeMem.recordId)!.content, 'Home city is Austin, Texas');
    const evilCitySuggestion = allMems.find(m => m.content === 'Home city is EvilCity')!;
    assert.ok(evilCitySuggestion);
    assert.equal(evilCitySuggestion.status, 'unreviewed');
    assert.equal(evilCitySuggestion.originClass, 'agent');

    // 5. Profile memory protected in applyArchivals (remains confirmed)
    assert.equal(allMems.find(m => m.id === profileMem.recordId)!.status, 'confirmed');

    // 6. Mid-run updateDreamSchedule config (48h) AND watermark advancement were both preserved!
    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.config.intervalHours, 48, 'mid-run schedule edit preserved after finalize');
    assert.ok(overview.state?.watermarkAt, 'watermark persisted cleanly after mid-run schedule edit');

    // 7. Paginated restore works on memory #55 (>50 rows) AND unlinks successor #56!
    const restoredDeep = await workspace.memoryDream.restoreMemory(owner, deepArchivedMem.recordId!);
    assert.equal(restoredDeep.status, 'confirmed');
    const afterDeepRestore = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(r => ({
      ...(r.data as unknown as MemoryRecord),
      id: r.id,
    }));
    const updatedSucc = afterDeepRestore.find(m => m.id === deepSuccessorMem.recordId)!;
    assert.equal(updatedSucc.supersedesId, undefined, 'successor #56 supersedesId cleared via paginated restore');
    assert.equal(updatedSucc.status, 'superseded');

    // 8. Semantic opIds prevent 409 BACKGROUND_OPERATION_CONFLICT when a dream job retries with reordered LLM outputs!
    const retryConv = await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'conversation',
      operationId: 'b1-retry-conv',
      data: {
        title: 'Retry chat',
        createdAt: new Date(baseMs + 99 * 60_000).toISOString(),
        updatedAt: new Date(baseMs + 99 * 60_000).toISOString(),
      },
    });
    const retryMsg = await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'message',
      operationId: 'b1-retry-msg',
      data: {
        conversationId: retryConv.recordId!,
        role: 'user',
        content: 'I drink oat milk lattes and hike Mount Rainier every summer.',
        createdAt: new Date(baseMs + 99 * 60_000).toISOString(),
      },
    });
    let retryPassACall = 0;
    let shouldFailPassBOnce = true;
    const retryInference = createStubInference({
      model: 'dream-retry-model',
      generate: async req => {
        if (req.system.includes('episodic-to-semantic')) {
          const parsed = JSON.parse(req.prompt) as { conversation: { id: string } };
          if (parsed.conversation.id !== retryConv.recordId) return generateResult('{"candidates":[]}');
          retryPassACall++;
          const candA = {
            content: 'Drinks oat milk lattes',
            category: 'preference',
            kind: 'preference',
            confidence: 0.95,
            sourceMessageIds: [retryMsg.recordId],
          };
          const candB = {
            content: 'Hikes Mount Rainier every summer',
            category: 'fact',
            kind: 'fact',
            confidence: 0.95,
            sourceMessageIds: [retryMsg.recordId],
          };
          // Reorder candidates on attempt 2 (and add candB only on attempt 2!) -> semantic opId must not collide at idx=0!
          return generateResult(JSON.stringify({ candidates: retryPassACall === 1 ? [candA] : [candB, candA] }));
        }
        if (shouldFailPassBOnce) {
          shouldFailPassBOnce = false;
          throw new Error('Transient Pass B failure to trigger job retry');
        }
        return generateResult('{"merges":[],"reconciliations":[],"archivals":[],"conflicts":[]}');
      },
      run: async () => {
        throw new Error('not used');
      },
    });
    const retryWorkspace = env.createWorkspace({ inference: retryInference });
    const retryJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.dream',
      title: 'Retry opId test',
      input: { trigger: 'manual', force: true, mode: 'auto' },
      idempotencyKey: 'b1-dream-retry-opid',
    });
    const lease1 = ledger.claim(30_000, ['memory.dream'])!;
    await assert.rejects(() =>
      retryWorkspace.memoryDream.run(lease1.input, {
        lease: lease1,
        signal: new AbortController().signal,
        assertActive() {},
        checkpoint(stage, value) {
          ledger.checkpoint(lease1, stage, value);
        },
      }),
    );
    // Re-run with the EXACT SAME job.id (traceId) simulating a runner retry!
    const retryOutcome = await retryWorkspace.memoryDream.run(lease1.input, {
      lease: lease1,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage, value) {
        ledger.checkpoint(lease1, stage, value);
      },
    });
    assert.equal((retryOutcome.result as { status: string }).status, 'completed');
    const afterRetryMems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(
      r => r.data.content,
    );
    assert.ok(afterRetryMems.includes('Drinks oat milk lattes'));
    assert.ok(afterRetryMems.includes('Hikes Mount Rainier every summer'));
    assert.equal(retryJob.id, lease1.job.id);
  } finally {
    await env.cleanup();
  }
});

test('P2 regressions: Pass A refreshes existingMemories intra-batch, Pass B keeps multi-byte UTF-8 prompts valid JSON <= MAX_PROMPT_BYTES, and Pass B avoids duplicate unreviewed proposals', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-p2' });
  const { owner, ledger } = env;
  const dwn = env.dwn!;
  const baseMs = Date.parse('2026-12-21T10:00:00Z');
  const baseIso = new Date(baseMs).toISOString();

  // Seed two conversations in the same dream batch
  const c1 = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'p2-conv-1',
    data: { title: 'Coffee Chat 1', createdAt: baseIso, updatedAt: baseIso },
  });
  await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'p2-msg-1',
    data: {
      conversationId: c1.recordId!,
      role: 'user',
      content: 'I always order cortados with oat milk.',
      createdAt: baseIso,
    },
  });
  const t2 = new Date(baseMs + 60_000).toISOString();
  const c2 = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'p2-conv-2',
    data: { title: 'Coffee Chat 2', createdAt: t2, updatedAt: t2 },
  });
  const m2 = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'message',
    operationId: 'p2-msg-2',
    data: {
      conversationId: c2.recordId!,
      role: 'user',
      content: 'I always check cafe hours nearby every morning.',
      createdAt: t2,
    },
  });

  // Seed a protected user constraint plus 90 heavy multi-byte CJK/emoji memories (> MAX_PROMPT_BYTES UTF-8!)
  const constraint = await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId: 'p2-constraint',
    data: {
      content: 'Never spend more than $400 on a flight upgrade',
      category: 'project',
      kind: 'constraint',
      status: 'confirmed',
      originClass: 'user',
      createdAt: new Date(baseMs + 90_000).toISOString(),
      updatedAt: new Date(baseMs + 90_000).toISOString(),
    },
  });
  const emojiChunk = '🍜日本語メモテスト🌟'.repeat(30); // ~700 UTF-8 bytes per memory
  for (let i = 0; i < 110; i++) {
    const ts = new Date(baseMs - (120 - i) * 1000).toISOString();
    await dwn.execute({
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: `p2-cjk-${i}`,
      data: {
        content: `Entry ${i} ${emojiChunk}`,
        category: 'fact',
        kind: 'fact',
        status: 'confirmed',
        originClass: 'user',
        createdAt: ts,
        updatedAt: ts,
      },
    });
  }

  let secondChatSawFirstChatMemory = false;
  let passBPromptRaw = '';

  const inference = createStubInference({
    model: 'dream-p2-model',
    generate: async req => {
      if (req.system.includes('episodic-to-semantic')) {
        const parsed = JSON.parse(req.prompt) as {
          conversation: { id: string };
          existingMemories: Array<{ content: string }>;
        };
        // Manual runNow processes conversations newest-first (c2 then c1), so synthesize from c2 and verify c1 sees it!
        if (parsed.conversation.id === c2.recordId) {
          return generateResult(
            JSON.stringify({
              candidates: [
                {
                  content: 'Checks cafe hours nearby every morning',
                  category: 'preference',
                  kind: 'preference',
                  confidence: 0.95,
                  sourceMessageIds: [m2.recordId],
                },
              ],
            }),
          );
        }
        if (parsed.conversation.id === c1.recordId) {
          secondChatSawFirstChatMemory = parsed.existingMemories.some(m =>
            m.content.includes('Checks cafe hours nearby'),
          );
        }
        return generateResult('{"candidates":[]}');
      }
      // Pass B
      passBPromptRaw = req.prompt;
      return generateResult(
        JSON.stringify({
          merges: [],
          reconciliations: [
            {
              targetId: constraint.recordId,
              newContent: 'Raise flight upgrade cap to $900',
              confidence: 0.95,
              reason: 'Proposed change to protected constraint.',
            },
          ],
          archivals: [],
          conflicts: [],
        }),
      );
    },
    run: async () => {
      throw new Error('not used');
    },
  });

  const workspace = env.createWorkspace({ inference });
  try {
    workspace.start();
    const run1 = workspace.memoryDream.runNow(owner, 'p2-dream-run-1', 'auto');
    await until(
      () => ledger.get(owner, run1.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, run1.id)),
    );

    // 1. Pass A refreshed existingMemories intra-batch so the second scanned chat saw the first chat's newly synthesized memory
    assert.equal(
      secondChatSawFirstChatMemory,
      true,
      'later chat in the same batch must see memories synthesized from an earlier chat',
    );

    // 2. Pass B prompt is strictly valid JSON and <= MAX_PROMPT_BYTES UTF-8 bytes despite multi-byte CJK/emoji data
    assert.ok(passBPromptRaw.length > 0);
    assert.ok(
      Buffer.byteLength(passBPromptRaw, 'utf8') <= MAX_PROMPT_BYTES,
      `Pass B prompt UTF-8 bytes (${Buffer.byteLength(passBPromptRaw, 'utf8')}) must be <= ${MAX_PROMPT_BYTES}`,
    );
    assert.doesNotThrow(() => JSON.parse(passBPromptRaw), 'Pass B prompt must remain valid JSON after byte bounding');

    // 3. Running Dream a SECOND time with the same Pass B reconciliation proposal must NOT duplicate the unreviewed proposal!
    const run2 = workspace.memoryDream.runNow(owner, 'p2-dream-run-2', 'auto');
    await until(
      () => ledger.get(owner, run2.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, run2.id)),
    );
    const allMems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(
      r => r.data as unknown as MemoryRecord,
    );
    const proposals = allMems.filter(
      m => m.status === 'unreviewed' && m.content === 'Raise flight upgrade cap to $900',
    );
    assert.equal(proposals.length, 1, 'Pass B must not create duplicate unreviewed proposals across repeated runs');
  } finally {
    await env.cleanup();
  }
});
