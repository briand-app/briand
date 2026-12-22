import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import {
  detectCredentialLeak,
  isActiveMemory,
  recallMemories,
  recallMemoriesDetailed,
  resolveMemorySet,
  type MemoryRecord,
} from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { InferenceError, type InferenceProvider } from './inference.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { dreamScheduleId } from './memory-dream-service.js';
import { hasPersonalMemorySignal } from './background-chat.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;

const until = async (check: () => boolean, explain: () => string, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting: ${explain()}`);
};

test('detectCredentialLeak catches base64 and hex obfuscated secrets without flagging ordinary text', () => {
  const b64Key = Buffer.from('sk-proj-1234567890abcdefghijklmnop').toString('base64');
  assert.equal(detectCredentialLeak(`Remember my backup token ${b64Key}`).leaked, true);
  const hexPass = Buffer.from('DB_PASSWORD=supersecretvalue99').toString('hex');
  assert.equal(detectCredentialLeak(`Note ${hexPass}`).leaked, true);
  assert.equal(detectCredentialLeak('I prefer dark mode and live in Seattle with my dog Maple.').leaked, false);
});

test('Phase 0 $0 idle skip, credit floor gate, and purge-safe recurring schedule preservation', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'dream-idle-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  let nowMs = Date.now();
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'dream-idle-jobs.sqlite'),
    secret: 'dream-idle-secret-key-at-least-32-bytes',
    now: () => nowMs,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  let workerCalls = 0;
  let llmCalls = 0;
  let allowCredits = true;

  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => {
      workerCalls += 1;
      return dwn.execute(req, opts?.assertActive);
    },
  } as unknown as CloudCoordinator;

  const inference: InferenceProvider = {
    model: 'dream-idle-model',
    generate: async () => {
      llmCalls += 1;
      return {
        content: '{"candidates":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
    run: async () => {
      throw new Error('not used');
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, {
    inference,
    canRunDream: () => allowCredits,
  });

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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Full 3-pass memory dreaming: purge non-resurrection, per-conv 403 isolation, MINJA provenance guard, record reconciliation, expiration archival + Restore, and MemDream lexical self-probing', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'dream-full-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'dream-full-jobs.sqlite'),
    secret: 'dream-full-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation, opts?: { assertActive?: () => void }) =>
      dwn.execute(req, opts?.assertActive),
  } as unknown as CloudCoordinator;

  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

  // Seed conversations (1 normal first-party, 1 external Claude sync, 1 blocked by safety 403, 1 purged!)
  const nowIso = new Date().toISOString();
  const c1 = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'c1',
    data: { title: 'Travel & diet', createdAt: nowIso, updatedAt: nowIso },
  });
  const m1 = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'cblk',
    data: { title: 'Blocked thread', createdAt: nowIso, updatedAt: nowIso },
  });
  await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
    path: 'message',
    operationId: 'mblk',
    data: { conversationId: cBlocked.recordId!, role: 'user', content: 'TRIGGER_SAFETY_403_TEST', createdAt: nowIso },
  });

  const cPurged = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
    path: 'conversation',
    operationId: 'cpurge',
    data: { title: 'Purged secret thread', createdAt: nowIso, updatedAt: nowIso },
  });
  await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
    module: DATA_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
  const inference: InferenceProvider = {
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
          return {
            content: JSON.stringify({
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
            reasoningDetails: [],
            usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 },
            finishReason: 'stop',
          };
        }
        if (parsed.conversation.id === cExt.recordId) {
          return {
            content: JSON.stringify({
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
            reasoningDetails: [],
            usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
            finishReason: 'stop',
          };
        }
        return {
          content: '{"candidates":[]}',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      }

      // Pass B reconciliation + MemDream probes
      return {
        content: JSON.stringify({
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
          probes: [
            {
              memoryId: blindMem.recordId,
              query: 'nut allergy food restrictions',
              keywords: ['nut allergy', 'food restrictions', 'dietary'],
            },
          ],
          entityLinks: [
            {
              memoryId: blindMem.recordId,
              entities: ['Person:Sarah', 'health:peanuts'],
            },
            {
              memoryId: constraintMem.recordId,
              entities: ['place:hotels'],
            },
          ],
        }),
        reasoningDetails: [],
        usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 },
        finishReason: 'stop',
      };
    },
    run: async () => {
      throw new Error('not used');
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference });

  try {
    workspace.start();
    const job = workspace.memoryDream.runNow(owner, 'full-dream-1', 'auto');
    await until(
      () => ledger.get(owner, job.id).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, job.id)),
    );

    const result = ledger.get(owner, job.id).result as {
      status: string;
      probesRun: number;
      probesMissed: number;
      appliedCount: number;
      reviewCount: number;
    };
    assert.equal(result.status, 'completed');
    assert.equal(result.probesRun, 1);
    assert.equal(result.probesMissed, 1);
    assert.ok(result.appliedCount >= 4);

    // Inspect resulting memories in DWN
    const allMems = (
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));

    // 1. First-party Pass A synthesis auto-confirmed with user origin + conversation evidence
    const seatMem = allMems.find(m => m.content === 'Prefers window seats when flying');
    assert.ok(seatMem);
    assert.equal(seatMem.status, 'confirmed');
    assert.equal(seatMem.originClass, 'user');
    assert.equal(seatMem.evidence?.[0]?.conversationId, c1.recordId);

    // Entity linking rides along in Pass B without altering memory text or protected rules
    const linkedBlind = allMems.find(m => m.id === blindMem.recordId);
    assert.ok(linkedBlind?.entities?.includes('person:sarah'));
    assert.ok(linkedBlind?.entities?.includes('health:peanuts'));
    assert.equal(linkedBlind?.content, 'Severe reaction to legumes like peanuts');
    const linkedConstraint = allMems.find(m => m.id === constraintMem.recordId);
    assert.ok(linkedConstraint?.entities?.includes('place:hotels'));
    assert.equal(linkedConstraint?.content, 'Never spend more than $500 per night on hotels');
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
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

    // 7. MemDream lexical self-probing enriched keywords and FIXED the lexical blind spot!
    const enrichedBlind = allMems.find(m => m.id === blindMem.recordId)!;
    assert.ok(enrichedBlind.keywords?.includes('nut allergy'));
    const afterBlind = recallMemoriesDetailed('nut allergy food restrictions', [enrichedBlind], 5);
    assert.equal(afterBlind.memories.length, 1, 'MemDream keywords fixed lexical blind spot');
    assert.equal(afterBlind.memories[0].id, blindMem.recordId);

    // 8. Dream Journal trace persisted and returned by getOverview() with skippedBlockedConversations = 1
    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.journals.length, 1);
    assert.equal(
      overview.journals[0].skippedBlockedConversations,
      1,
      '403 conversation isolated without failing dream cycle',
    );
    assert.ok(overview.journals[0].actions.some(a => a.type === 'enriched'));
    assert.ok(overview.state?.lastTraceId === job.id);
  } finally {
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Post-turn memory capture saves explicit markers at 0 LLM calls and gated personal preferences with disableReasoning', async () => {
  assert.equal(hasPersonalMemorySignal('Hello there'), false);
  assert.equal(hasPersonalMemorySignal('Remember that I prefer dark mode in all editors.'), true);
  assert.equal(hasPersonalMemorySignal("Don't remember that I prefer dark mode."), false);

  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'postturn-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'postturn-jobs.sqlite'),
    secret: 'postturn-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation, opts?: { assertActive?: () => void }) =>
      dwn.execute(req, opts?.assertActive),
  } as unknown as CloudCoordinator;

  let memoryExtractCalls = 0;
  const inference: InferenceProvider = {
    model: 'postturn-model',
    generate: async req => {
      if (req.purpose === 'memory') {
        memoryExtractCalls += 1;
        return {
          content: JSON.stringify({
            memories: [
              {
                content: 'Prefers dark mode in all editors',
                category: 'preference',
                kind: 'preference',
                slotKey: 'ui:theme',
              },
            ],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 20, completionTokens: 15, totalTokens: 35 },
          finishReason: 'stop',
        };
      }
      return {
        content: '{"modules":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      };
    },
    run: async () => ({
      content: 'Got it, I will remember that you prefer dark mode.',
      reasoningDetails: [],
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      subagents: [],
      model: 'postturn-model',
      durationMs: 5,
      generationIds: [],
      finishReason: 'stop',
      toolRuns: [],
      actions: [],
    }),
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference });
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Memory dreaming mode:"review" stages proposals without auto-mutating confirmed memories and schedule updates persist', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'dream-review-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'dream-review-jobs.sqlite'),
    secret: 'dream-review-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation, opts?: { assertActive?: () => void }) =>
      dwn.execute(req, opts?.assertActive),
  } as unknown as CloudCoordinator;

  const nowIso = new Date().toISOString();
  const exp = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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

  const inference: InferenceProvider = {
    model: 'dream-review-model',
    generate: async () => ({
      content: JSON.stringify({
        merges: [],
        reconciliations: [],
        archivals: [{ memoryId: exp.recordId, reason: 'Trip ended' }],
        conflicts: [],
        probes: [],
      }),
      reasoningDetails: [],
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      finishReason: 'stop',
    }),
    run: async () => {
      throw new Error('not used');
    },
  };
  const workspace = new BackgroundWorkspace(coordinator, { inference });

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

    const mems = (await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })).records!;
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('PR #21 review regressions: journal purge scrubbing, review-mode keyword/recall isolation, merge constraint guard, 21-chat watermark catchup, and existing-session schedule backfill', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'dream-reg-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const nowMs = Date.now() - 10 * 60_000;
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'dream-reg-jobs.sqlite'),
    secret: 'dream-reg-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation, opts?: { assertActive?: () => void }) =>
      dwn.execute(req, opts?.assertActive),
  } as unknown as CloudCoordinator;

  const baseIso = new Date(nowMs - 60 * 60_000).toISOString();
  const ruleMem = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
      module: ASSISTANT_PROTOCOL_URI,
      path: 'conversation',
      operationId: `reg-conv-${i}`,
      data: { title: `Chat #${String(i).padStart(2, '0')}`, createdAt: ts, updatedAt: ts },
    });
    convIds.push(conv.recordId!);
    await dwn.execute({
      operation: 'commit',
      module: ASSISTANT_PROTOCOL_URI,
      path: 'message',
      operationId: `reg-msg-${i}`,
      data: { conversationId: conv.recordId!, role: 'user', content: `Short note from chat ${i}`, createdAt: ts },
    });
  }

  let phaseMode: 'review' | 'auto-merge' | 'backlog' = 'review';
  const scannedConvIdsByRun: string[][] = [];
  let currentRunScanned: string[] = [];

  const inference: InferenceProvider = {
    model: 'dream-reg-model',
    generate: async req => {
      if (req.system.includes('episodic-to-semantic')) {
        const parsed = JSON.parse(req.prompt) as { conversation: { id: string } };
        currentRunScanned.push(parsed.conversation.id);
        if (phaseMode === 'review' && currentRunScanned.length === 1) {
          return {
            content: JSON.stringify({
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
            reasoningDetails: [],
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            finishReason: 'stop',
          };
        }
        return {
          content: '{"candidates":[]}',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
          finishReason: 'stop',
        };
      }

      if (phaseMode === 'review') {
        return {
          content: JSON.stringify({
            merges: [],
            reconciliations: [],
            archivals: [],
            conflicts: [],
            probes: [
              {
                memoryId: blindMem.recordId,
                query: 'nut allergy food restrictions',
                keywords: ['nut allergy', 'food restrictions'],
              },
            ],
          }),
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }

      if (phaseMode === 'auto-merge') {
        return {
          content: JSON.stringify({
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
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          finishReason: 'stop',
        };
      }

      return {
        content: '{"merges":[],"reconciliations":[],"archivals":[],"conflicts":[],"probes":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        finishReason: 'stop',
      };
    },
    run: async req => {
      // Verify chat inference NEVER receives unreviewed memories!
      assert.equal(
        (req.memories ?? []).some(m => m.status === 'unreviewed' || m.content.includes('aisle seats')),
        false,
        'unapproved review-mode suggestions must not leak into chat replies',
      );
      return {
        content: 'Checked your travel preferences.',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        subagents: [],
        model: 'dream-reg-model',
        durationMs: 5,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
        actions: [],
      };
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference });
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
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
      'journal initially contains staged review-mode probe text before deletion',
    );
    // Permanently delete via the owner wallet (matching browser executeCleanForget), then confirm storage + journal are clean!
    await f.ownerEnbox.dwn.records.delete({ from: owner, recordId: blindMem.recordId!, prune: true });
    await f.ownerEnbox.dwn.records.delete({ recordId: blindMem.recordId!, prune: true }).catch(() => undefined);
    const remainingMems = (await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' }))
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});

test('Dream merges, archival, and restore respect pending unreviewed supersession proposals and reject restoring hidden memories', async () => {
  const f = await createBackgroundDwnHarness();
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'dream-pending-outbox.sqlite'),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'dream-pending-jobs.sqlite'),
    secret: 'dream-pending-secret-key-at-least-32-bytes',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation, opts?: { assertActive?: () => void }) =>
      dwn.execute(req, opts?.assertActive),
  } as unknown as CloudCoordinator;

  const nowIso = new Date().toISOString();
  const dublin = await dwn.execute({
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
    module: ASSISTANT_PROTOCOL_URI,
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
  const inference: InferenceProvider = {
    model: 'dream-pending-model',
    generate: async req => {
      const promptObj = JSON.parse(req.prompt) as {
        activeMemories?: Array<{ id: string; status: string }>;
        slotConflicts?: Array<{ slotKey: string }>;
      };
      if (Array.isArray(promptObj.activeMemories)) {
        sawDublinInPassB = promptObj.activeMemories.some(m => m.id === dublin.recordId && m.status === 'confirmed');
        sawSlotConflictInPassB = (promptObj.slotConflicts?.length ?? 0) > 0;
        return {
          content: JSON.stringify({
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
          reasoningDetails: [],
          usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
          finishReason: 'stop',
        };
      }
      return {
        content: '{"candidates":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
        finishReason: 'stop',
      };
    },
    run: async () => {
      throw new Error('not used');
    },
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference });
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
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
    ).records!.map(r => ({ ...(r.data as unknown as MemoryRecord), id: r.id }));
    assert.equal(rowsAfter.find(m => m.id === dublin.recordId)!.status, 'confirmed', 'Dublin stays confirmed');
    const galwayAfter = rowsAfter.find(m => m.id === galway.recordId)!;
    assert.equal(galwayAfter.status, 'unreviewed', 'pending Galway proposal is never auto-merged or auto-archived');
    assert.equal(galwayAfter.supersedesId, dublin.recordId, 'pending proposal keeps its supersedesId');

    // Restoring Dublin must NOT unlink the pending Galway proposal
    await workspace.memoryDream.restoreMemory(owner, dublin.recordId!);
    const rowsAfterRestore = (
      await dwn.execute({ operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'memory' })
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
    await runner.close();
    ledger.close();
    dwn.close();
    await f.close();
  }
});
