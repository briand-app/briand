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
import type { BackgroundDwnStore } from './background-dwn-store.js';
import type { BackgroundJobLedger } from './background-jobs.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';
import { dreamScheduleId, MAX_PROMPT_BYTES } from './dream/index.js';
import { isRecordBackedReconciliation } from './dream/reconcile.js';
import { hasPersonalMemorySignal } from './chat/index.js';

const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const PLACES_URI = PROTOCOL_CATALOG.find(b => b.id === 'places')!.definition.module;
const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;

const seedMemory = (
  dwn: BackgroundDwnStore,
  operationId: string,
  content: string,
  extra: Record<string, unknown> = {},
) => {
  const nowIso = new Date().toISOString();
  return dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'memory',
    operationId,
    data: {
      content,
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
      ...extra,
    },
  });
};

const seedTask = (dwn: BackgroundDwnStore, operationId: string, title: string, state = 'done') =>
  dwn.execute({
    operation: 'commit',
    module: TASKS_URI,
    path: 'task',
    operationId,
    data: { title, state },
  });

const listMemories = async (dwn: BackgroundDwnStore): Promise<MemoryRecord[]> =>
  ((await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'memory' })).records ?? []).map(r => ({
    ...(r.data as unknown as MemoryRecord),
    id: r.id,
  }));

const runDreamAndWait = async (
  workspace: BackgroundWorkspace,
  ledger: BackgroundJobLedger,
  owner: string,
  key: string,
  mode?: 'auto' | 'review',
) => {
  const job = workspace.memoryDream.runNow(owner, key, mode);
  await until(
    () => ['succeeded', 'failed'].includes(ledger.get(owner, job.id).status),
    () => JSON.stringify(ledger.get(owner, job.id)),
  );
  return ledger.get(owner, job.id);
};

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
    await env.untilJob(skippedIdle.id, 'succeeded');
    assert.equal((ledger.get(owner, skippedIdle.id).result as { skipReason?: string }).skipReason, 'no_new_activity');
    assert.equal(workerCalls, 0, 'idle scheduled dream never wakes worker DWN');
    assert.equal(llmCalls, 0, 'idle scheduled dream makes 0 LLM calls');

    // New activity arrives, but credits are below the $0.15 floor -> skip at $0!
    nowMs += 60_000;
    ledger.recordOwnerActivity(owner, nowMs);
    allowCredits = false;
    const skippedCredits = workspace.submit(owner, 'memory.dream', { trigger: 'schedule' }, 'sched-credits-1');
    await env.untilJob(skippedCredits.id, 'succeeded');
    assert.equal((ledger.get(owner, skippedCredits.id).result as { skipReason?: string }).skipReason, 'low_credits');
    assert.equal(workerCalls, 0, 'low-credit scheduled dream never wakes worker DWN');
    assert.equal(llmCalls, 0, 'low-credit scheduled dream makes 0 LLM calls');
  } finally {
    await env.cleanup();
  }
});

test('Memory dreaming: purge non-resurrection, MINJA provenance guard, record reconciliation, expiration archival + Restore, and journal overview', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-full' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;

  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

  const nowIso = new Date().toISOString();
  const purgedMem = await seedMemory(dwn, 'mpurge', 'PURGED_CANARY_MUST_NEVER_APPEAR');
  const purgedMemDigest = await purgeTargetDigest('memory', purgedMem.recordId!);
  await dwn.execute({
    operation: 'commit',
    module: BRIAND_PROTOCOL_URI,
    path: 'purge',
    operationId: 'purge-m4',
    tags: { key: 'purge-m4' },
    data: {
      schemaVersion: 1,
      purgeId: 'purge-m4',
      targetType: 'memory',
      targetDigest: purgedMemDigest,
      cascadedDigests: [],
      createdAt: nowIso,
    },
  });

  // Seed existing memories: duplicates, expired fact, outdated task fact, protected constraint, and lexical blind spots.
  const dupA = await seedMemory(dwn, 'dupA', 'Prefers TypeScript over plain JavaScript', {
    category: 'preference',
    kind: 'preference',
    slotKey: 'dev:lang',
    evidence: [{ conversationId: 'old-c1' }],
  });
  const dupB = await seedMemory(dwn, 'dupB', 'Likes using TypeScript rather than JavaScript', {
    category: 'preference',
    kind: 'preference',
    evidence: [{ conversationId: 'old-c2' }],
  });
  const expiredMem = await seedMemory(dwn, 'exp1', 'Visiting Chicago for a conference this week', {
    expiresAt: '2025-01-01T00:00:00.000Z',
    createdAt: '2024-12-25T00:00:00.000Z',
    updatedAt: '2024-12-25T00:00:00.000Z',
  });
  const taxTask = await seedTask(dwn, 'tax-done', 'Submit 2025 tax return');
  const outdatedTaskMem = await seedMemory(dwn, 'taskmem', 'Still needs to submit 2025 tax return', {
    category: 'project',
    slotKey: 'taxes:2025',
    evidence: [{ recordId: taxTask.recordId!, protocol: TASKS_URI }],
  });
  const constraintMem = await seedMemory(dwn, 'cons1', 'Never spend more than $500 per night on hotels', {
    category: 'project',
    kind: 'constraint',
    slotKey: 'travel:hotel-cap',
  });
  const allergyMem = await seedMemory(dwn, 'allergy1', 'Severely allergic to peanuts', { category: 'profile' });
  const blindMem = await seedMemory(dwn, 'blind1', 'Severe reaction to legumes like peanuts');

  // Confirm pre-dream lexical behavior: profile gives +1 baseScore while fact misses without keywords.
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
  assert.equal(beforeProbe.memories.length, 1);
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

  const inference = createStubInference({
    model: 'dream-test-model',
    generate: async req => {
      assert.equal(req.purpose, 'memory');
      assert.equal(
        req.prompt.includes('PURGED_CANARY_MUST_NEVER_APPEAR'),
        false,
        'purged memory never enters LLM prompt',
      );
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
    const job = await runDreamAndWait(workspace, ledger, owner, 'full-dream-1', 'auto');
    assert.equal(job.status, 'succeeded');
    const result = job.result as { status: string; appliedCount: number };
    assert.equal(result.status, 'completed');
    assert.ok(result.appliedCount >= 3);

    const allMems = await listMemories(dwn);

    // 1. Semantic dedup merged dupB into dupA and unioned evidence
    const keptDup = allMems.find(m => m.id === dupA.recordId)!;
    const mergedDup = allMems.find(m => m.id === dupB.recordId)!;
    assert.equal(mergedDup.status, 'superseded');
    assert.equal(mergedDup.archiveReason, 'merged');
    assert.equal(mergedDup.supersededById, dupA.recordId);
    assert.deepEqual(keptDup.evidence?.map(e => e.conversationId).sort(), ['old-c1', 'old-c2']);

    // 2. Structured-record reconciliation created successor with supersedesId (NOT in evidence!)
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

    // 3. Protected user constraint was NOT overwritten — staged as unreviewed agent suggestion instead!
    const protectedCons = allMems.find(m => m.id === constraintMem.recordId)!;
    assert.equal(protectedCons.status, 'confirmed');
    assert.equal(protectedCons.content, 'Never spend more than $500 per night on hotels');
    const stagedCons = allMems.find(m => m.content === 'Hotel spending limit is now $2000 per night')!;
    assert.ok(stagedCons);
    assert.equal(stagedCons.status, 'unreviewed');
    assert.equal(stagedCons.originClass, 'agent');

    // 4. Expired time-bounded memory was soft-archived AND 1-click Restore brings it back!
    const archivedExp = allMems.find(m => m.id === expiredMem.recordId)!;
    assert.equal(archivedExp.status, 'superseded');
    assert.equal(archivedExp.archiveReason, 'expired');
    const restored = await workspace.memoryDream.restoreMemory(owner, expiredMem.recordId!);
    assert.equal(restored.status, 'confirmed');
    assert.equal(restored.archiveReason, undefined);

    // 4b. Restoring a reconciled memory unlinks supersedesId on the successor so resolveMemorySet keeps it active!
    const restoredReconciled = await workspace.memoryDream.restoreMemory(owner, outdatedTaskMem.recordId!);
    assert.equal(restoredReconciled.status, 'confirmed');
    const resolvedPostRestore = resolveMemorySet(await listMemories(dwn));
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

    // 5. Dream Journal trace persisted and returned by getOverview(); Dream state stays strictly in Gateway SQLite
    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.journals.length, 1);
    assert.ok(overview.state?.lastTraceId === job.id);
    const opReceipts =
      (await dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'opReceipt' })).records ?? [];
    assert.equal(opReceipts.length, 0, 'dream config/state is stored in Gateway SQLite, never DWN opReceipt');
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
  try {
    env.workspace.start();
    await env.runTurn(
      {
        text: 'Decision: Use PostgreSQL for analytics.\nRemember that I prefer dark mode in all editors.',
        conversationKey: 'postturn-conversation-01',
      },
      'postturn-1',
    );
    assert.equal(memoryExtractCalls, 1);

    const memories = await listMemories(env.dwn!);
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

  const exp = await seedMemory(dwn, 'rev-exp', 'Temporary Denver trip', { expiresAt: '2025-01-01T00:00:00.000Z' });
  const workspace = env.createWorkspace({
    inference: createStubInference({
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
    }),
  });

  try {
    workspace.start();
    const updated = await workspace.memoryDream.updateSchedule(owner, {
      enabled: true,
      intervalHours: 24,
      mode: 'review',
    });
    assert.equal(updated.config.intervalHours, 24);
    assert.equal(updated.config.mode, 'review');

    const job = await runDreamAndWait(workspace, ledger, owner, 'review-run-1');
    assert.equal(job.status, 'succeeded');

    const stillConfirmed = (await listMemories(dwn)).find(r => r.id === exp.recordId)!;
    assert.equal(stillConfirmed.status, 'confirmed', 'review mode never auto-archives confirmed memories');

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

test('PR #21 review regressions: journal purge scrubbing, review-mode isolation, merge constraint guard, and existing-session schedule backfill', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-reg' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;
  const baseIso = new Date(Date.now() - 70 * 60_000).toISOString();

  const ruleMem = await seedMemory(dwn, 'reg-rule-1', 'Never spend more than $500 per night on hotels', {
    category: 'project',
    kind: 'constraint',
    slotKey: 'travel:hotel-cap',
    createdAt: baseIso,
    updatedAt: baseIso,
  });
  const dupNote = await seedMemory(dwn, 'reg-dup-1', 'Hotel budget note for upcoming travel', {
    createdAt: baseIso,
    updatedAt: baseIso,
  });
  const blindMem = await seedMemory(
    dwn,
    'reg-blind-1',
    'FORGOTTEN_PRIVATE_CANARY_TEXT severe reaction to legumes like peanuts',
    { createdAt: baseIso, updatedAt: baseIso },
  );

  let phaseMode: 'review' | 'auto-merge' = 'review';
  const workspace = env.createWorkspace({
    inference: createStubInference({
      model: 'dream-reg-model',
      generate: async () =>
        generateResult(
          JSON.stringify(
            phaseMode === 'review'
              ? {
                  merges: [],
                  reconciliations: [
                    {
                      targetId: dupNote.recordId,
                      newContent: 'Unapproved suggestion about preferring aisle seats in economy',
                      confidence: 0.95,
                      reason: 'Suggested travel preference update.',
                    },
                  ],
                  archivals: [{ memoryId: blindMem.recordId, reason: 'Check whether this note is still current.' }],
                  conflicts: [],
                }
              : {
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
                },
          ),
          { usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
        ),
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
    }),
  });

  try {
    workspace.start();

    // Existing connected user with NO schedule row gets default schedule automatically via getOverview()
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

    // Review mode NEVER mutates existing memory keywords AND unreviewed suggestions do NOT affect chat replies
    phaseMode = 'review';
    assert.equal((await runDreamAndWait(workspace, ledger, owner, 'reg-review-1', 'review')).status, 'succeeded');
    const memsAfterReview = await listMemories(dwn);
    assert.equal(
      memsAfterReview.find(m => m.id === blindMem.recordId)!.keywords,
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
    await env.untilJob(chatTurn.id, 'succeeded');

    // Auto-mode duplicate merge CANNOT rewrite confirmed user constraint ($500 -> $2,000)
    phaseMode = 'auto-merge';
    assert.equal((await runDreamAndWait(workspace, ledger, owner, 'reg-merge-1', 'auto')).status, 'succeeded');
    const memsAfterMerge = await listMemories(dwn);
    assert.equal(
      memsAfterMerge.find(m => m.id === ruleMem.recordId)!.content,
      'Never spend more than $500 per night on hotels',
      'confirmed rule preserved verbatim',
    );
    assert.equal(
      memsAfterMerge.find(m => m.id === dupNote.recordId)!.status,
      'confirmed',
      'duplicate not archived when merge was staged for review',
    );

    // Permanently deleting a memory scrubs its full text from Dream Journal immediately!
    const preDeleteOverview = await workspace.memoryDream.getOverview(owner);
    assert.equal(
      JSON.stringify(preDeleteOverview.journals).includes('FORGOTTEN_PRIVATE_CANARY_TEXT'),
      true,
      'journal initially contains staged review-mode archival text before deletion',
    );
    await f.ownerEnbox.dwn.records.delete({ from: owner, recordId: blindMem.recordId!, prune: true });
    await f.ownerEnbox.dwn.records.delete({ recordId: blindMem.recordId!, prune: true }).catch(() => undefined);
    assert.equal(
      (await listMemories(dwn)).some(r => r.id === blindMem.recordId),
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

  const dublin = await seedMemory(dwn, 'pend-dublin', 'Prefers living in Dublin.', {
    category: 'preference',
    kind: 'preference',
    slotKey: 'profile:city',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const galway = await seedMemory(dwn, 'pend-galway', 'Prefers living in Galway.', {
    category: 'preference',
    kind: 'preference',
    status: 'unreviewed',
    originClass: 'agent',
    slotKey: 'profile:city',
    supersedesId: dublin.recordId!,
    expiresAt: '2025-01-01T00:00:00.000Z',
  });
  const hiddenMem = await seedMemory(dwn, 'pend-hidden', 'Dismissed preference should stay hidden.', {
    category: 'preference',
    kind: 'preference',
    status: 'hidden',
  });

  let sawDublinInPassB = false;
  let sawSlotConflictInPassB = false;
  const workspace = env.createWorkspace({
    inference: createStubInference({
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
    }),
  });

  try {
    workspace.start();
    assert.equal((await runDreamAndWait(workspace, ledger, owner, 'pend-dream-1', 'auto')).status, 'succeeded');

    assert.equal(sawDublinInPassB, true, 'confirmed Dublin remains active in Dream inputs while Galway awaits review');
    assert.equal(sawSlotConflictInPassB, false, 'pending supersession proposal does not create a false slot conflict');

    const rowsAfter = await listMemories(dwn);
    assert.equal(rowsAfter.find(m => m.id === dublin.recordId)!.status, 'confirmed', 'Dublin stays confirmed');
    const galwayAfter = rowsAfter.find(m => m.id === galway.recordId)!;
    assert.equal(galwayAfter.status, 'unreviewed', 'pending Galway proposal is never auto-merged or auto-archived');
    assert.equal(galwayAfter.supersedesId, dublin.recordId, 'pending proposal keeps its supersedesId');

    // Restoring Dublin must NOT unlink the pending Galway proposal
    await workspace.memoryDream.restoreMemory(owner, dublin.recordId!);
    const rowsAfterRestore = await listMemories(dwn);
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

test('Batch 1 Dream security & correctness: decision/profile/backingRecord guards, paginated restore #55, semantic retry opIds, and mid-run schedule finalize', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-batch1' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

  const baseIso = '2026-12-20T12:00:00.000Z';
  const ts = { createdAt: baseIso, updatedAt: baseIso };

  // Seed 55 memories so #55 exceeds raw 50-row page limit, plus decision, profile, and home-address targets
  const decisionMem = await seedMemory(dwn, 'b1-mem-decision', 'Decided to keep primary database on PostgreSQL', {
    category: 'project',
    kind: 'decision',
    slotKey: 'arch:db',
    ...ts,
  });
  const profileMem = await seedMemory(dwn, 'b1-mem-profile', 'Name is Jordan Rivera and speaks Spanish', {
    category: 'profile',
    ...ts,
  });
  const homeMem = await seedMemory(dwn, 'b1-mem-home', 'Home city is Austin, Texas', { slotKey: 'home:city', ...ts });
  for (let i = 1; i <= 52; i++) await seedMemory(dwn, `b1-pad-${i}`, `Padding memory item #${i}`, ts);
  const deepArchivedMem = await seedMemory(dwn, 'b1-deep-archived', 'Deep archived memory #55 beyond 50 rows', {
    status: 'superseded',
    archiveReason: 'reconciled',
    consolidationId: 'old-dream-job',
    ...ts,
  });
  const deepSuccessorMem = await seedMemory(dwn, 'b1-deep-successor', 'Deep successor memory #56 beyond 50 rows', {
    supersedesId: deepArchivedMem.recordId!,
    consolidationId: 'old-dream-job',
    ...ts,
  });
  const taskRec = await seedTask(dwn, 'b1-task-rec', 'Buy organic bananas');

  let passBAttempt = 0;
  let workspace!: ReturnType<typeof env.createWorkspace>;

  workspace = env.createWorkspace({
    inference: createStubInference({
      model: 'dream-batch1-model',
      generate: async () => {
        passBAttempt++;
        if (passBAttempt === 1) {
          await workspace.memoryDream.updateSchedule(owner, { intervalHours: 48, mode: 'auto', enabled: true });
        }
        const recs = [
          {
            targetId: decisionMem.recordId,
            newContent: 'Decided to switch database to SQLite',
            recordId: taskRec.recordId,
            protocol: TASKS_URI,
            confidence: 0.99,
            reason: 'Trying to overwrite decision.',
          },
          {
            targetId: homeMem.recordId,
            newContent: 'Home city is EvilCity',
            recordId: taskRec.recordId,
            // Mismatched protocol must fail exact recordId+protocol backing verification.
            protocol: PLACES_URI,
            confidence: 0.99,
            reason: 'Mismatched protocol on backing record.',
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
    }),
  });

  try {
    workspace.start();
    const job = await runDreamAndWait(workspace, ledger, owner, 'batch1-dream-1', 'auto');
    assert.equal(
      job.status,
      'succeeded',
      `mid-run updateDreamSchedule must not cause 409 in finalize: ${JSON.stringify(job.error)}`,
    );

    const allMems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(r => ({
      ...(r.data as unknown as MemoryRecord),
      id: r.id,
    }));

    // 1. Decision protected in applyReconciliations (original remains confirmed, proposal stays unreviewed)
    assert.equal(allMems.find(m => m.id === decisionMem.recordId)!.status, 'confirmed');
    assert.equal(
      allMems.find(m => m.id === decisionMem.recordId)!.content,
      'Decided to keep primary database on PostgreSQL',
    );

    // 2. Mismatched protocol on backingRecord rejected for auto-reconciliation (homeMem stays confirmed)
    assert.equal(allMems.find(m => m.id === homeMem.recordId)!.status, 'confirmed');
    assert.equal(allMems.find(m => m.id === homeMem.recordId)!.content, 'Home city is Austin, Texas');
    const evilCitySuggestion = allMems.find(m => m.content === 'Home city is EvilCity')!;
    assert.ok(evilCitySuggestion);
    assert.equal(evilCitySuggestion.status, 'unreviewed');
    assert.equal(evilCitySuggestion.originClass, 'agent');

    // 3. Profile memory protected in applyArchivals (remains confirmed)
    assert.equal(allMems.find(m => m.id === profileMem.recordId)!.status, 'confirmed');

    // 4. Mid-run updateDreamSchedule config (48h) preserved after finalize!
    const overview = await workspace.memoryDream.getOverview(owner);
    assert.equal(overview.config.intervalHours, 48, 'mid-run schedule edit preserved after finalize');
    assert.ok(overview.state?.lastDreamAt, 'lastDreamAt persisted cleanly after mid-run schedule edit');

    // 5. Paginated restore works on memory #55 (>50 rows) AND unlinks successor #56!
    const restoredDeep = await workspace.memoryDream.restoreMemory(owner, deepArchivedMem.recordId!);
    assert.equal(restoredDeep.status, 'confirmed');
    const afterDeepRestore = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(r => ({
      ...(r.data as unknown as MemoryRecord),
      id: r.id,
    }));
    const updatedSucc = afterDeepRestore.find(m => m.id === deepSuccessorMem.recordId)!;
    assert.equal(updatedSucc.supersedesId, undefined, 'successor #56 supersedesId cleared via paginated restore');
    assert.equal(updatedSucc.status, 'superseded');

    // 6. Semantic opIds prevent 409 when a dream job retries with reordered LLM outputs!
    let attempt = 0;
    const retryWorkspace = env.createWorkspace({
      inference: createStubInference({
        model: 'dream-retry-model',
        generate: async () => {
          attempt++;
          if (attempt === 1) throw new Error('Transient Pass B failure to trigger job retry');
          return generateResult(
            JSON.stringify({
              merges: [],
              reconciliations: [
                {
                  targetId: homeMem.recordId,
                  newContent: 'Hikes Mount Rainier every summer',
                  confidence: 0.95,
                  reason: 'Retry proposal B.',
                },
                {
                  targetId: decisionMem.recordId,
                  newContent: 'Drinks oat milk lattes every morning',
                  confidence: 0.95,
                  reason: 'Retry proposal A.',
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
      }),
    });
    const retryJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'memory.dream',
      title: 'Retry opId test',
      input: { trigger: 'manual', force: true, mode: 'auto' },
      idempotencyKey: 'b1-dream-retry-opid',
    });
    const lease1 = ledger.claim(30_000, ['memory.dream'])!;
    const runCtx = {
      lease: lease1,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint(stage: string, value: unknown) {
        ledger.checkpoint(lease1, stage, value);
      },
    };
    await assert.rejects(() => retryWorkspace.memoryDream.run(lease1.input, runCtx));
    const retryOutcome = await retryWorkspace.memoryDream.run(lease1.input, runCtx);
    assert.equal((retryOutcome.result as { status: string }).status, 'completed');
    const afterRetryMems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(
      r => r.data.content,
    );
    assert.ok(afterRetryMems.includes('Drinks oat milk lattes every morning'));
    assert.ok(afterRetryMems.includes('Hikes Mount Rainier every summer'));
    assert.equal(retryJob.id, lease1.job.id);
  } finally {
    await env.cleanup();
  }
});

test('P2 regressions: Pass B multi-byte UTF-8 prompt cap and unreviewed proposal dedup', async () => {
  const env = await createWorkspaceTestEnv({ prefix: 'dream-p2' });
  const { owner, ledger } = env;
  const baseMs = Date.parse('2026-12-21T10:00:00Z');
  const iso = (off: number) => new Date(baseMs + off).toISOString();
  const constraint = await seedMemory(env.dwn!, 'p2-c', 'Never spend more than $400 on a flight upgrade', {
    category: 'project',
    kind: 'constraint',
    createdAt: iso(90_000),
    updatedAt: iso(90_000),
  });
  const cjk = '🍜日本語メモテスト🌟'.repeat(30);
  for (let i = 0; i < 110; i++) {
    const t = iso(-(120 - i) * 1000);
    await seedMemory(env.dwn!, `p2-k-${i}`, `Entry ${i} ${cjk}`, { createdAt: t, updatedAt: t });
  }

  let passBPrompt = '';
  const workspace = env.createWorkspace({
    inference: createStubInference({
      model: 'dream-p2',
      generate: async req => {
        passBPrompt = req.prompt;
        return generateResult(
          `{"merges":[],"archivals":[],"conflicts":[],"reconciliations":[{"targetId":"${constraint.recordId}","newContent":"Raise flight upgrade cap to $900","confidence":0.95,"reason":"Update cap."}]}`,
        );
      },
    }),
  });
  try {
    workspace.start();
    await runDreamAndWait(workspace, ledger, owner, 'p2-dream-run-1', 'auto');
    assert.ok(passBPrompt.length > 0 && Buffer.byteLength(passBPrompt, 'utf8') <= MAX_PROMPT_BYTES);
    assert.doesNotThrow(() => JSON.parse(passBPrompt));
    await runDreamAndWait(workspace, ledger, owner, 'p2-dream-run-2', 'auto');
    const mems = (await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).map(
      r => r.data as unknown as MemoryRecord,
    );
    assert.equal(
      mems.filter(m => m.status === 'unreviewed' && m.content === 'Raise flight upgrade cap to $900').length,
      1,
    );
  } finally {
    await env.cleanup();
  }
});

test('Dream reconciliation grounding requires direct evidence[].recordId links, rejects protocol/module mismatches, and allows linked omitted-protocol, module-alias, 2-letter, and CJK updates', async () => {
  // 1) Unit checks for isRecordBackedReconciliation
  const unitCases: Array<
    [Pick<MemoryRecord, 'evidence'>, { module: string; recordId: string }, string | undefined, boolean, string]
  > = [
    [{ evidence: [] }, { module: PLACES_URI, recordId: 'place-sushi' }, PLACES_URI, false, 'unlinked memory rejected'],
    [
      { evidence: [{ recordId: 'other-record' }] },
      { module: EVENTS_URI, recordId: 'ev-austin-fest' },
      EVENTS_URI,
      false,
      'different recordId rejected',
    ],
    [
      { evidence: [{ recordId: 'place-la' }] },
      { module: PLACES_URI, recordId: 'place-la' },
      EVENTS_URI,
      false,
      'mismatched explicit protocol rejected',
    ],
    [
      { evidence: [{ recordId: 'place-la' }] },
      { module: PLACES_URI, recordId: 'place-la' },
      PLACES_URI,
      true,
      'linked 2-letter record accepted',
    ],
    [
      { evidence: [{ recordId: 'place-osaka', protocol: PLACES_URI }] },
      { module: PLACES_URI, recordId: 'place-osaka' },
      undefined,
      true,
      'linked CJK record accepted with omitted protocol',
    ],
  ];
  for (const [mem, rec, proto, expected, msg] of unitCases) {
    assert.equal(isRecordBackedReconciliation(mem, rec, proto), expected, msg);
  }

  // 2) End-to-end dream run covering all grounding / Anti-MINJA reconciliation variants in one pass
  const env = await createWorkspaceTestEnv({ prefix: 'dream-grounding' });
  const { f, owner, ledger } = env;
  const dwn = env.dwn!;
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);
  await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'places')!);

  const bananaTask = await seedTask(dwn, 'g-task-banana', 'Buy organic bananas');
  const taxTask = await seedTask(dwn, 'g-task-tax', 'Submit 2025 tax return');
  const dentistTask = await seedTask(dwn, 'g-task-dentist', 'Book annual dentist cleaning');
  const passportTask = await seedTask(dwn, 'g-task-passport', 'Renew passport');
  const laPlace = await dwn.execute({
    operation: 'commit',
    module: PLACES_URI,
    path: 'place',
    operationId: 'g-place-la',
    data: { name: 'Home', address: { locality: 'LA' } },
  });
  const osakaPlace = await dwn.execute({
    operation: 'commit',
    module: PLACES_URI,
    path: 'place',
    operationId: 'g-place-osaka',
    data: { name: '大阪', address: { locality: '大阪' } },
  });

  const homeMem = await seedMemory(dwn, 'g-home', 'Home city is Austin, Texas', { slotKey: 'home:city' });
  const unlinkedTaxMem = await seedMemory(dwn, 'g-tax-unlinked', 'Needs to file 2025 tax return soon', {
    category: 'project',
    slotKey: 'taxes:unlinked',
  });
  const taxMem = await seedMemory(dwn, 'g-tax', 'Still needs to submit 2025 tax return', {
    category: 'project',
    slotKey: 'taxes:2025',
    evidence: [{ recordId: taxTask.recordId! }],
  });
  const dentistMem = await seedMemory(dwn, 'g-dentist', 'Needs to book annual dentist cleaning', {
    category: 'project',
    slotKey: 'health:dentist',
    evidence: [{ recordId: dentistTask.recordId!, protocol: TASKS_URI }],
  });
  const passportMem = await seedMemory(dwn, 'g-passport', 'Needs to renew passport before summer', {
    category: 'project',
    slotKey: 'travel:passport',
    evidence: [{ recordId: passportTask.recordId! }],
  });
  const passportEmptyProtoMem = await seedMemory(dwn, 'g-passport-empty', 'Needs to renew secondary passport soon', {
    category: 'project',
    slotKey: 'travel:passport2',
    evidence: [{ recordId: passportTask.recordId! }],
  });
  const sfMem = await seedMemory(dwn, 'g-sf', 'Lives in SF', {
    slotKey: 'home:city-short',
    evidence: [{ recordId: laPlace.recordId! }],
  });
  const tokyoMem = await seedMemory(dwn, 'g-tokyo', '住在東京', {
    slotKey: 'home:cjk-city',
    evidence: [{ recordId: osakaPlace.recordId! }],
  });

  const workspace = env.createWorkspace({
    inference: createStubInference({
      model: 'dream-grounding-model',
      generate: async req => {
        assert.match(req.system, /structuredRecords\[\]\.module/);
        return generateResult(
          JSON.stringify({
            merges: [],
            archivals: [],
            conflicts: [],
            reconciliations: [
              // 1) Prompt-injected unrelated record WITH matching (recordId, protocol): must NOT auto-apply!
              {
                targetId: homeMem.recordId,
                newContent: 'Home city is EvilCity',
                recordId: bananaTask.recordId,
                protocol: TASKS_URI,
                confidence: 0.99,
                reason: 'Unrelated banana task attempting home overwrite.',
              },
              // 1b) Unlinked memory with matching text tokens but no direct evidence[].recordId: stages for review!
              {
                targetId: unlinkedTaxMem.recordId,
                newContent: 'Filed 2025 tax return already',
                recordId: taxTask.recordId,
                protocol: TASKS_URI,
                confidence: 0.99,
                reason: 'Unlinked memory should stage for owner review.',
              },
              // 2) Linked record WITH explicit mismatched protocol: must NOT auto-apply!
              {
                targetId: passportMem.recordId,
                newContent: 'Completed renewing passport',
                recordId: passportTask.recordId,
                protocol: PLACES_URI,
                confidence: 0.99,
                reason: 'Mismatched protocol on linked record.',
              },
              // 2b) Empty protocol "" must fall through to mismatched `module`, blocking auto-apply!
              {
                targetId: passportEmptyProtoMem.recordId,
                newContent: 'Completed renewing secondary passport',
                recordId: passportTask.recordId,
                protocol: '',
                module: 'https://wrong/v1',
                confidence: 0.99,
                reason: 'Empty protocol masking wrong module.',
              },
              // 3) Directly linked record WITH omitted protocol: MUST auto-apply!
              {
                targetId: taxMem.recordId,
                newContent: 'Completed submitting 2025 tax return',
                recordId: taxTask.recordId,
                confidence: 0.95,
                reason: 'Tax task is done.',
              },
              // 4) Directly linked record using `module` instead of `protocol`: MUST auto-apply!
              {
                targetId: dentistMem.recordId,
                newContent: 'Booked annual dentist cleaning',
                recordId: dentistTask.recordId,
                module: TASKS_URI,
                confidence: 0.95,
                reason: 'Dentist task is done.',
              },
              // 5) Directly linked 2-letter and CJK place updates: MUST auto-apply!
              {
                targetId: sfMem.recordId,
                newContent: 'Moved to LA',
                recordId: laPlace.recordId,
                protocol: PLACES_URI,
                confidence: 0.95,
                reason: 'Updated home place to LA.',
              },
              {
                targetId: tokyoMem.recordId,
                newContent: '搬到大阪',
                recordId: osakaPlace.recordId,
                protocol: PLACES_URI,
                confidence: 0.95,
                reason: 'Updated home place to Osaka.',
              },
            ],
          }),
        );
      },
    }),
  });

  try {
    workspace.start();
    assert.equal((await runDreamAndWait(workspace, ledger, owner, 'grounding-run-1', 'auto')).status, 'succeeded');

    const allMems = await listMemories(dwn);
    const byId = (id: string) => allMems.find(m => m.id === id)!;
    const byContent = (content: string) => allMems.find(m => m.content === content)!;

    // Blocked / staged cases
    for (const [origId, stagedText, label] of [
      [homeMem.recordId!, 'Home city is EvilCity', 'unrelated record blocked'],
      [unlinkedTaxMem.recordId!, 'Filed 2025 tax return already', 'unlinked memory staged'],
      [passportMem.recordId!, 'Completed renewing passport', 'mismatched protocol rejected'],
      [
        passportEmptyProtoMem.recordId!,
        'Completed renewing secondary passport',
        'empty protocol + wrong module blocked',
      ],
    ] as const) {
      assert.equal(byId(origId).status, 'confirmed', label);
      const staged = byContent(stagedText);
      assert.equal(staged.status, 'unreviewed', label);
      assert.equal(staged.originClass, 'agent', label);
    }
    assert.equal(byId(homeMem.recordId!).content, 'Home city is Austin, Texas');

    // Auto-applied directly linked cases
    for (const [origId, newText, expectedRecId, expectedProto, label] of [
      [
        taxMem.recordId!,
        'Completed submitting 2025 tax return',
        taxTask.recordId!,
        TASKS_URI,
        'omitted protocol accepted',
      ],
      [
        dentistMem.recordId!,
        'Booked annual dentist cleaning',
        dentistTask.recordId!,
        TASKS_URI,
        'module alias accepted',
      ],
      [sfMem.recordId!, 'Moved to LA', laPlace.recordId!, PLACES_URI, 'SF -> LA auto-applied'],
      [tokyoMem.recordId!, '搬到大阪', osakaPlace.recordId!, PLACES_URI, '住在東京 -> 搬到大阪 auto-applied'],
    ] as const) {
      const created = byContent(newText);
      assert.equal(created.status, 'confirmed', label);
      assert.equal(created.evidence?.[0]?.recordId, expectedRecId, label);
      assert.equal(created.evidence?.[0]?.protocol, expectedProto, label);
      assert.equal(byId(origId).status, 'superseded', label);
    }
  } finally {
    await env.cleanup();
  }
});
