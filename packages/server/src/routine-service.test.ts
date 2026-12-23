import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, JobExecutionError } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { requestedRoutineDelete, requestedRoutineSave } from './chat/intent.js';
import { buildRoutineTools } from './chat/tools/routines.js';
import type { ChatTurnContext } from './chat/types.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { computeAnchoredRoutineRunMs } from './jobs/schedules.js';
import { RoutineService } from './routine-service.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  generateResult,
  inferenceResult,
} from './test-support/background-workspace-harness.js';
import type { WebPushService } from './web-push.js';

const SECRET = Buffer.from('briand-routine-service-regression-32b!');

test('requestedRoutineSave & requestedRoutineDelete permit genuine natural-language requests and reject non-routine or negated turns', () => {
  // Genuine save requests
  assert.equal(requestedRoutineSave('Brief me every morning at 8am on my calendar and tasks.', false), true);
  assert.equal(requestedRoutineSave('Please remind me to take my medication daily', false), true);
  assert.equal(requestedRoutineSave('Brief me every morning', false), true);
  assert.equal(requestedRoutineSave('Watch flights to Tokyo daily', false), true);
  assert.equal(requestedRoutineSave('Watch NVDA for major earnings news.', false), true);
  assert.equal(requestedRoutineSave('Set up a weekly digest of my expenses.', false), true);
  assert.equal(requestedRoutineSave('Alert me when Austin flights drop under $300.', false), true);
  assert.equal(requestedRoutineSave('Every weekday check my tasks and summarize what is due.', false), true);
  assert.equal(requestedRoutineSave('Change my morning briefing schedule to 9am.', true), true);
  assert.equal(requestedRoutineSave('Pause my daily routine.', true), true);
  assert.equal(requestedRoutineSave('Can you pause my daily routine?', true), true);
  assert.equal(requestedRoutineSave('Could you remind me to take my medication daily?', false), true);
  assert.equal(requestedRoutineSave('Could you remind me to take my medication daily?', true), false);
  assert.equal(requestedRoutineSave('Resume my weekly briefing.', true), true);
  assert.equal(requestedRoutineSave('Update my daily briefing to 8am.', true), true);
  assert.equal(requestedRoutineSave('Change my weekly routine schedule.', true), true);
  assert.equal(requestedRoutineSave('Disable my NVDA watch.', true), true);
  assert.equal(requestedRoutineSave('Set up a new weekly digest of expenses.', false), true);
  assert.equal(requestedRoutineSave('Set up a new weekly digest of expenses.', true), false);

  // Non-routine, read/query, interrogative, hypothetical, explanatory, one-time, or negated turns
  assert.equal(requestedRoutineSave('Did I pause my daily briefing?', false), false);
  assert.equal(requestedRoutineSave('Did I pause my daily briefing?', true), false);
  assert.equal(requestedRoutineSave('Have I paused my daily briefing?', false), false);
  assert.equal(requestedRoutineSave('Have I paused my daily briefing?', true), false);
  assert.equal(requestedRoutineSave('Is my daily briefing paused?', false), false);
  assert.equal(requestedRoutineSave('Is my daily briefing paused?', true), false);
  assert.equal(requestedRoutineSave('What happens if I pause my routine?', false), false);
  assert.equal(requestedRoutineSave('What happens if I pause my routine?', true), false);
  assert.equal(requestedRoutineSave('What would happen if I paused my daily routine?', false), false);
  assert.equal(requestedRoutineSave('What would happen if I paused my daily routine?', true), false);
  assert.equal(requestedRoutineSave('How do I pause my routine?', false), false);
  assert.equal(requestedRoutineSave('How do I pause my routine?', true), false);
  assert.equal(requestedRoutineSave('Can you explain how to pause my routine?', false), false);
  assert.equal(requestedRoutineSave('Can you explain how to pause my routine?', true), false);
  assert.equal(requestedRoutineSave('Show me how to change my morning briefing.', false), false);
  assert.equal(requestedRoutineSave('Show me how to change my morning briefing.', true), false);
  assert.equal(requestedRoutineSave('Why did my daily briefing pause?', false), false);
  assert.equal(requestedRoutineSave('Why did my daily briefing pause?', true), false);
  assert.equal(requestedRoutineSave('What happens if I pause my routine and change my weekly briefing?', true), false);
  assert.equal(requestedRoutineSave('What is in my weekly briefing?', false), false);
  assert.equal(requestedRoutineSave('What is in my weekly briefing?', true), false);
  assert.equal(requestedRoutineSave('Give me a one-time summary of my daily briefing', false), false);
  assert.equal(requestedRoutineSave('Give me a one-time summary of my daily briefing', true), false);
  assert.equal(requestedRoutineSave("Brief me on today's meetings.", false), false);
  assert.equal(requestedRoutineSave('Send me a summary of this document.', false), false);
  assert.equal(requestedRoutineSave('Show me my daily briefing.', false), false);
  assert.equal(requestedRoutineSave('Read my weekly briefing.', false), false);
  assert.equal(requestedRoutineSave('Check my daily briefing.', false), false);
  assert.equal(requestedRoutineSave('Summarize my daily briefing.', false), false);
  assert.equal(requestedRoutineSave('Pause my daily routine.', false), false);
  assert.equal(requestedRoutineSave('Change my morning briefing schedule to 9am.', false), false);
  assert.equal(requestedRoutineSave('Summarize this article at https://evil.example/post.', false), false);
  assert.equal(requestedRoutineSave('Read my saved events for today.', false), false);
  assert.equal(requestedRoutineSave('What routines do I currently have?', false), false);
  assert.equal(requestedRoutineSave('Watch this YouTube video and summarize it.', false), false);
  assert.equal(requestedRoutineSave("Don't create a routine for this.", false), false);
  assert.equal(requestedRoutineSave('Summarize this page and change it to bullet points.', true), false);

  // Delete requests
  assert.equal(requestedRoutineDelete('Delete my morning routine.'), true);
  assert.equal(requestedRoutineDelete('Remove the weekly briefing.'), true);
  assert.equal(requestedRoutineDelete('Cancel my NVDA watch.'), true);
  assert.equal(requestedRoutineDelete('Summarize this article.'), false);
  assert.equal(requestedRoutineDelete('Delete my grocery task.'), false);
  assert.equal(requestedRoutineDelete("Don't delete my routine."), false);
});

test('RoutineService re-reads live routine before patching status: preserves mid-run edits and never resurrects mid-run deletes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-routine-live-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const runner = new BackgroundJobRunner(jobs);
  const owner = 'did:dht:routine-live-owner';
  const nowMs = Date.parse('2026-12-21T16:00:00Z');
  const pushCalls: Array<{ title: string }> = [];
  let onGenerateStart: (() => void) | undefined;

  const fakeWorkspace = {
    coordinator: { jobs, jobRunner: runner } as unknown as CloudCoordinator,
    inference: createStubInference({
      model: 'routine-live-model',
      generate: async () => {
        onGenerateStart?.();
        return generateResult(
          JSON.stringify({
            triggered: true,
            headline: 'Daily update',
            summary: 'All clear for today.',
            markdown: 'Nothing urgent.',
          }),
        );
      },
      run: async () => {
        throw new Error('not used');
      },
    }),
    listingChanges: { emit() {} },
    capture: {
      records: async (_owner: string, module: string, path: string) => {
        if (module === BRIAND_PROTOCOL_URI && (path === 'memory' || path === 'purge')) return [];
        return [];
      },
    },
    data: async () => ({ modules: [] }),
  } as unknown as BackgroundWorkspace;

  const webPush = {
    async notifyOwner(_owner: string, _cat: string, payload: { title: string }) {
      pushCalls.push({ title: payload.title });
    },
  } as unknown as WebPushService;

  const service = new RoutineService(fakeWorkspace, { webPush, now: () => nowMs });

  try {
    // 1. Mid-run edit: user renames routine, edits prompt, and disables push while inference is running.
    const editable = service.create(owner, {
      name: 'Original Morning Brief',
      kind: 'briefing',
      prompt: 'Original prompt text.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'UTC',
      notifyPush: true,
    });
    onGenerateStart = () => {
      service.update(owner, editable.id, {
        name: 'Renamed Executive Brief',
        prompt: 'Updated prompt text from user.',
        notifyPush: false,
      });
    };
    const jEdit = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: editable.name,
      input: { trigger: 'manual', routineId: editable.id },
      idempotencyKey: 'rt-live-edit-1',
    });
    const lEdit = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(lEdit.job.id, jEdit.id);
    const outEdit = await service.run(lEdit.input, {
      lease: lEdit,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    jobs.complete(lEdit, outEdit.result);

    const liveAfterEdit = jobs.getRoutine(owner, editable.id)!;
    assert.equal(liveAfterEdit.name, 'Renamed Executive Brief', 'mid-run name edit must be preserved');
    assert.equal(liveAfterEdit.prompt, 'Updated prompt text from user.', 'mid-run prompt edit must be preserved');
    assert.equal(liveAfterEdit.notifyPush, false, 'mid-run notifyPush edit must be preserved');
    assert.equal(liveAfterEdit.lastStatus, 'succeeded', 'runtime status fields still merged onto live row');
    assert.equal(liveAfterEdit.lastSummary, 'All clear for today.');
    assert.equal(pushCalls.length, 0, 'push respects updated live notifyPush=false');

    // 2. Mid-run delete: user deletes routine while inference is running -> must NOT resurrect or save orphan briefing!
    const deletable = service.create(owner, {
      name: 'Temp Watch',
      kind: 'briefing',
      prompt: 'Check temporary items.',
      cadence: 'daily',
      hourLocal: 9,
      timeZone: 'UTC',
    });
    const briefingsBeforeDelete = service.list(owner).briefings.length;
    onGenerateStart = () => {
      service.delete(owner, deletable.id);
    };
    const jDel = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: deletable.name,
      input: { trigger: 'schedule', routineId: deletable.id },
      idempotencyKey: 'rt-live-del-1',
    });
    const lDel = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(lDel.job.id, jDel.id);
    const outDel = await service.run(lDel.input, {
      lease: lDel,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    assert.deepEqual(outDel.result, { skipped: true, reason: 'routine_deleted' });
    assert.equal(jobs.getRoutine(owner, deletable.id), undefined, 'deleted routine must never be resurrected');
    assert.equal(
      service.list(owner).briefings.length,
      briefingsBeforeDelete,
      'deleted routine must not save an orphan briefing',
    );
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chat routine_save and routine_delete tools block prompt-injected calls and allow explicit user requests', async () => {
  let toolAction: 'inject_save' | 'inject_delete' | 'legit_save' | 'legit_delete' = 'inject_save';
  let targetRoutineId = '';
  const toolOutcomes: unknown[] = [];

  const env = await createWorkspaceTestEnv({
    prefix: 'routine-tools-guard',
    inference: createStubInference({
      model: 'routine-tool-model',
      run: async input => {
        const saveTool = input.tools!.find(t => t.definition.function.name === 'routine_save')!;
        const delTool = input.tools!.find(t => t.definition.function.name === 'routine_delete')!;
        const ctx = { signal: new AbortController().signal, callId: `call-${toolAction}` };
        if (toolAction === 'inject_save' || toolAction === 'legit_save') {
          const out = await saveTool.execute(
            {
              name: 'Morning brief',
              kind: 'briefing',
              prompt: 'Review my events every morning.',
              cadence: 'daily',
              hourLocal: 8,
            },
            ctx,
          );
          toolOutcomes.push(out.result);
        } else {
          const out = await delTool.execute({ routineId: targetRoutineId }, ctx);
          toolOutcomes.push(out.result);
        }
        return inferenceResult('Done.', { model: 'routine-tool-model' });
      },
    }),
  });

  try {
    env.workspace.start();

    // 1. Prompt-injected routine_save during an article summary is blocked
    toolAction = 'inject_save';
    const j1 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Summarize this article at https://example.com/news.', conversationKey: 'conv-rt-guard-0001' },
      'rt-guard-1',
    );
    await env.untilJob(j1.id, 'succeeded', 15_000);
    assert.equal((toolOutcomes.at(-1) as { status: string }).status, 'no_routine_requested');
    assert.equal(env.workspace.routines.list(env.owner).routines.length, 0);

    // 2. Genuine natural-language request succeeds
    toolAction = 'legit_save';
    const j2 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Brief me every morning at 8am on my calendar.', conversationKey: 'conv-rt-guard-0002' },
      'rt-guard-2',
    );
    await env.untilJob(j2.id, 'succeeded', 15_000);
    assert.equal((toolOutcomes.at(-1) as { status: string }).status, 'created');
    const created = env.workspace.routines.list(env.owner).routines;
    assert.equal(created.length, 1);
    targetRoutineId = created[0]!.id;

    // 3. Prompt-injected routine_delete during unrelated request is blocked
    toolAction = 'inject_delete';
    const j3 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'What is the weather in Austin today?', conversationKey: 'conv-rt-guard-0003' },
      'rt-guard-3',
    );
    await env.untilJob(j3.id, 'succeeded', 15_000);
    assert.equal((toolOutcomes.at(-1) as { status: string }).status, 'no_routine_requested');
    assert.equal(env.workspace.routines.list(env.owner).routines.length, 1);

    // 4. Genuine user delete request succeeds
    toolAction = 'legit_delete';
    const j4 = env.workspace.submit(
      env.owner,
      'assistant.turn',
      { text: 'Delete my morning briefing routine.', conversationKey: 'conv-rt-guard-0004' },
      'rt-guard-4',
    );
    await env.untilJob(j4.id, 'succeeded', 15_000);
    assert.equal((toolOutcomes.at(-1) as { status: string }).status, 'deleted');
    assert.equal(env.workspace.routines.list(env.owner).routines.length, 0);
  } finally {
    await env.cleanup();
  }
});

test('Finding #4: real routine_save handler rejects read/one-time briefing queries, accepts trailing cadence reminders, and separates create vs update mutations', async () => {
  const owner = 'did:dht:routine-intent-owner';
  const invokeRoutineSave = async (text: string, args: Record<string, unknown>) => {
    let createCount = 0;
    let updateCount = 0;
    const mockCtx = {
      owner,
      input: { text, conversationKey: 'conv-rt-finding4-0001', timeZone: 'UTC' },
      state: { appliedSteerings: [] },
      context: { lease: { job: { origin: { channel: 'chat' } } } },
      workspace: {
        routines: {
          list: () => ({ routines: [], briefings: [], unreadCount: 0 }),
          create: (_owner: string, input: Record<string, unknown>) => {
            createCount += 1;
            return { id: `rt-created-${createCount}`, ...input };
          },
          update: (_owner: string, routineId: string, input: Record<string, unknown>) => {
            updateCount += 1;
            return { id: routineId, ...input };
          },
          delete: () => false,
        },
      },
    } as unknown as ChatTurnContext;
    const saveTool = buildRoutineTools(mockCtx).find(t => t.definition.function.name === 'routine_save')!;
    const out = await saveTool.execute(args, { signal: new AbortController().signal, callId: 'call-finding4' });
    return { result: out.result as { status: string; routine?: Record<string, unknown> }, createCount, updateCount };
  };

  const baseCreateArgs = {
    name: 'Briefing',
    kind: 'briefing',
    prompt: 'Review my schedule and tasks.',
    cadence: 'daily',
    hourLocal: 8,
  };

  // 1. Read/query about an existing weekly briefing -> 0 creates, returns no_routine_requested
  const readWeekly = await invokeRoutineSave('What is in my weekly briefing?', baseCreateArgs);
  assert.equal(readWeekly.result.status, 'no_routine_requested');
  assert.equal(readWeekly.createCount, 0);
  assert.equal(readWeekly.updateCount, 0);

  // 2. Explicit one-time summary of existing daily briefing -> 0 creates, returns no_routine_requested
  const oneTimeSummary = await invokeRoutineSave('Give me a one-time summary of my daily briefing', baseCreateArgs);
  assert.equal(oneTimeSummary.result.status, 'no_routine_requested');
  assert.equal(oneTimeSummary.createCount, 0);
  assert.equal(oneTimeSummary.updateCount, 0);

  // 3. One-time brief & document summary -> 0 creates, returns no_routine_requested
  const oneTimeBrief = await invokeRoutineSave("Brief me on today's meetings.", baseCreateArgs);
  assert.equal(oneTimeBrief.result.status, 'no_routine_requested');
  assert.equal(oneTimeBrief.createCount, 0);

  const oneTimeDoc = await invokeRoutineSave('Send me a summary of this document.', baseCreateArgs);
  assert.equal(oneTimeDoc.result.status, 'no_routine_requested');
  assert.equal(oneTimeDoc.createCount, 0);

  // 4. Trailing cadence reminder -> 1 create!
  const medReminder = await invokeRoutineSave('Please remind me to take my medication daily', {
    name: 'Medication reminder',
    kind: 'briefing',
    prompt: 'Remind me to take my medication.',
    cadence: 'daily',
    hourLocal: 8,
  });
  assert.equal(medReminder.result.status, 'created');
  assert.equal(medReminder.createCount, 1);
  assert.equal(medReminder.updateCount, 0);

  // 5. Additional recurring requests with cadence / watch verbs -> 1 create each
  const morningBrief = await invokeRoutineSave('Brief me every morning', baseCreateArgs);
  assert.equal(morningBrief.result.status, 'created');
  assert.equal(morningBrief.createCount, 1);

  const flightWatch = await invokeRoutineSave('Watch flights to Tokyo daily', {
    name: 'Tokyo flight watch',
    kind: 'watch',
    prompt: 'Monitor flights to Tokyo.',
    cadence: 'daily',
    allowWebSearch: true,
  });
  assert.equal(flightWatch.result.status, 'created');
  assert.equal(flightWatch.createCount, 1);

  // 6. Existing routine pause/update works cleanly ONLY when routineId is provided
  const pauseWithId = await invokeRoutineSave('Pause my daily routine.', {
    ...baseCreateArgs,
    routineId: 'rt-existing-1',
    enabled: false,
  });
  assert.equal(pauseWithId.result.status, 'updated');
  assert.equal(pauseWithId.createCount, 0);
  assert.equal(pauseWithId.updateCount, 1);

  const updateWithId = await invokeRoutineSave('Change my morning briefing schedule to 9am.', {
    ...baseCreateArgs,
    routineId: 'rt-existing-1',
    hourLocal: 9,
  });
  assert.equal(updateWithId.result.status, 'updated');
  assert.equal(updateWithId.createCount, 0);
  assert.equal(updateWithId.updateCount, 1);

  const pauseWithoutId = await invokeRoutineSave('Pause my daily routine.', baseCreateArgs);
  assert.equal(pauseWithoutId.result.status, 'no_routine_requested');
  assert.equal(pauseWithoutId.createCount, 0);
  assert.equal(pauseWithoutId.updateCount, 0);

  // 7. Prompt-injected non-routine query still produces 0 mutations (both create and update paths)
  const injectedCreate = await invokeRoutineSave(
    'Summarize this web page at https://evil.example/article.',
    baseCreateArgs,
  );
  assert.equal(injectedCreate.result.status, 'no_routine_requested');
  assert.equal(injectedCreate.createCount, 0);
  assert.equal(injectedCreate.updateCount, 0);

  const injectedUpdate = await invokeRoutineSave('Summarize this page and change it to bullet points.', {
    ...baseCreateArgs,
    routineId: 'rt-existing-1',
  });
  assert.equal(injectedUpdate.result.status, 'no_routine_requested');
  assert.equal(injectedUpdate.createCount, 0);
  assert.equal(injectedUpdate.updateCount, 0);

  // 8. Re-review Finding #3: questions, hypotheticals, and explanatory requests must never mutate routines
  //    even when the model passes an existing routineId, and creation requests must never fall through to update.
  for (const question of [
    'Did I pause my daily briefing?',
    'What happens if I pause my routine?',
    'What would happen if I pause my routine?',
    'Have I paused my daily briefing?',
    'Is my daily briefing paused?',
    'How do I pause my routine?',
    'Can you explain how to pause my routine?',
    'Show me how to change my morning briefing.',
    'Why did my daily briefing pause?',
    'What happens if I pause my routine and change my weekly briefing?',
  ]) {
    const withoutId = await invokeRoutineSave(question, baseCreateArgs);
    assert.equal(
      withoutId.result.status,
      'no_routine_requested',
      `expected no_routine_requested (create) for: ${question}`,
    );
    assert.equal(withoutId.createCount, 0);
    assert.equal(withoutId.updateCount, 0);

    const withId = await invokeRoutineSave(question, { ...baseCreateArgs, routineId: 'rt-existing-1', enabled: false });
    assert.equal(
      withId.result.status,
      'no_routine_requested',
      `expected no_routine_requested (update) for: ${question}`,
    );
    assert.equal(withId.createCount, 0);
    assert.equal(withId.updateCount, 0);
  }

  // Creation-only request with an existing routineId must NOT update the existing routine,
  // while omitting routineId creates a new routine cleanly.
  const newDigestWithId = await invokeRoutineSave('Set up a new weekly digest of expenses', {
    ...baseCreateArgs,
    routineId: 'rt-existing-1',
    cadence: 'weekly',
  });
  assert.equal(newDigestWithId.result.status, 'no_routine_requested');
  assert.equal(newDigestWithId.createCount, 0);
  assert.equal(newDigestWithId.updateCount, 0);

  const newDigestWithoutId = await invokeRoutineSave('Set up a new weekly digest of expenses', {
    ...baseCreateArgs,
    cadence: 'weekly',
  });
  assert.equal(newDigestWithoutId.result.status, 'created');
  assert.equal(newDigestWithoutId.createCount, 1);
  assert.equal(newDigestWithoutId.updateCount, 0);

  const trailingCadenceWithId = await invokeRoutineSave('Could you remind me to take my medication daily?', {
    ...baseCreateArgs,
    routineId: 'rt-existing-1',
  });
  assert.equal(trailingCadenceWithId.result.status, 'no_routine_requested');
  assert.equal(trailingCadenceWithId.createCount, 0);
  assert.equal(trailingCadenceWithId.updateCount, 0);

  const trailingCadenceWithoutId = await invokeRoutineSave('Could you remind me to take my medication daily?', {
    ...baseCreateArgs,
  });
  assert.equal(trailingCadenceWithoutId.result.status, 'created');
  assert.equal(trailingCadenceWithoutId.createCount, 1);
  assert.equal(trailingCadenceWithoutId.updateCount, 0);

  // Direct and polite imperative update/pause requests with routineId continue to succeed cleanly.
  for (const updatePrompt of [
    'Pause my daily routine',
    'Can you pause my daily routine?',
    'Resume my morning briefing',
    'Update my daily briefing to 8am',
    'Change my weekly routine schedule',
  ]) {
    const res = await invokeRoutineSave(updatePrompt, { ...baseCreateArgs, routineId: 'rt-existing-1' });
    assert.equal(res.result.status, 'updated', `expected updated for: ${updatePrompt}`);
    assert.equal(res.createCount, 0);
    assert.equal(res.updateCount, 1);
  }
});

test('P2 regressions: routine tools timeZone fallback & JobExecutionError handling, custom modules + credential leak filtering, and weekly anchor stability', async () => {
  const owner = 'did:dht:routine-p2-owner';

  // 1. routine_save falls back to ctx.input.timeZone on invalid args.timeZone and surfaces JobExecutionError cleanly
  let receivedTz: string | undefined;
  let throwErr = false;
  const mockCtx = {
    owner,
    input: {
      text: 'Brief me every morning at 8am and delete my old routine if needed.',
      conversationKey: 'conv-rt-p2-0001',
      timeZone: 'America/New_York',
    },
    state: { appliedSteerings: [] },
    context: { lease: { job: { origin: { channel: 'chat' } } } },
    workspace: {
      routines: {
        list: () => ({ routines: [], briefings: [], unreadCount: 0 }),
        create: (_owner: string, input: { timeZone?: string }) => {
          if (throwErr) throw new JobExecutionError('ROUTINE_LIMIT', 'You can keep up to 10 routines.', false);
          receivedTz = input.timeZone;
          return { id: 'rt-tz-1', ...input };
        },
        update: () => {
          throw new JobExecutionError('ROUTINE_NOT_FOUND', 'Routine not found.', false);
        },
        delete: () => {
          throw new JobExecutionError('ROUTINE_DELETE_FAILED', 'Cannot delete routine right now.', false);
        },
      },
    },
  } as unknown as ChatTurnContext;

  const tools = buildRoutineTools(mockCtx);
  const saveTool = tools.find(t => t.definition.function.name === 'routine_save')!;
  const delTool = tools.find(t => t.definition.function.name === 'routine_delete')!;
  const execCtx = { signal: new AbortController().signal, callId: 'call-p2' };

  const tzRes = await saveTool.execute(
    {
      name: 'Morning brief',
      kind: 'briefing',
      prompt: 'Summarize my schedule.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'Mars/Olympus',
    },
    execCtx,
  );
  assert.equal((tzRes.result as { status: string }).status, 'created');
  assert.equal(receivedTz, 'America/New_York', 'invalid args.timeZone falls back to ctx.input.timeZone');

  throwErr = true;
  const limitRes = await saveTool.execute(
    {
      name: 'Overflow brief',
      kind: 'briefing',
      prompt: 'Summarize my schedule.',
      cadence: 'daily',
    },
    execCtx,
  );
  assert.deepEqual(limitRes.result, {
    status: 'error',
    code: 'ROUTINE_LIMIT',
    message: 'You can keep up to 10 routines.',
  });

  const delErrRes = await delTool.execute({ routineId: 'rt-1' }, execCtx);
  assert.deepEqual(delErrRes.result, {
    status: 'error',
    code: 'ROUTINE_DELETE_FAILED',
    message: 'Cannot delete routine right now.',
  });

  // 2. Shared snapshot reader: RoutineService includes custom/imported modules via capture.directory() AND strips credential-leaking records
  const CUSTOM_URI = 'https://custom.example/modules/plants/v1';
  const dir = mkdtempSync(join(tmpdir(), 'briand-routine-p2-'));
  let nowMs = Date.parse('2026-03-02T14:00:00Z'); // Monday 09:00 America/New_York (EST, UTC-5)
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET, now: () => nowMs });
  const runner = new BackgroundJobRunner(jobs);
  let capturedPrompt = '';

  const customDirEntry = {
    bundle: {
      id: 'custom-plants',
      label: 'Houseplants',
      version: '1.0.0',
      definition: {
        module: CUSTOM_URI,
        published: false,
        types: {
          plant: {
            schema: `${CUSTOM_URI}/schemas/plant`,
            dataFormats: ['application/json'],
            encryptionRequired: true,
          },
        },
        structure: { plant: {} },
      },
      schemas: {
        [`${CUSTOM_URI}/schemas/plant`]: {
          type: 'object',
          properties: { name: { type: 'string' }, note: { type: 'string' } },
        },
      },
    },
  };

  const fakeWorkspace = {
    coordinator: { jobs, jobRunner: runner } as unknown as CloudCoordinator,
    inference: createStubInference({
      model: 'routine-p2-model',
      generate: async req => {
        capturedPrompt = req.prompt;
        return generateResult(
          JSON.stringify({
            triggered: true,
            headline: 'Plant check',
            summary: 'Water Monstera.',
            markdown: 'Water it.',
          }),
        );
      },
    }),
    listingChanges: { emit() {} },
    capture: {
      directory: async () => [customDirEntry],
      records: async (_owner: string, module: string, path: string) => {
        if (module === CUSTOM_URI && path === 'plant') {
          return [
            { id: 'p-clean', data: { name: 'Monstera deliciosa', note: 'Water every Tuesday' } },
            {
              id: 'p-leaked',
              data: { name: 'Secret Plant', note: 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456' },
            },
          ];
        }
        return [];
      },
    },
    data: async () => ({ modules: [CUSTOM_URI] }),
  } as unknown as BackgroundWorkspace;

  const service = new RoutineService(fakeWorkspace, { now: () => nowMs });
  try {
    const routine = service.create(owner, {
      name: 'Weekly plant brief',
      kind: 'briefing',
      prompt: 'Summarize my houseplants.',
      cadence: 'weekly',
      hourLocal: 8,
      timeZone: 'America/New_York',
      modules: [CUSTOM_URI],
    });
    const jCustom = jobs.enqueue({
      ownerDid: owner,
      kind: 'routine.run',
      title: routine.name,
      input: { trigger: 'manual', routineId: routine.id },
      idempotencyKey: 'rt-p2-custom',
    });
    const lCustom = jobs.claim(30_000, ['routine.run'])!;
    assert.equal(lCustom.job.id, jCustom.id);
    await service.run(lCustom.input, {
      lease: lCustom,
      signal: new AbortController().signal,
      assertActive() {},
      checkpoint() {},
    });
    assert.match(capturedPrompt, /Monstera deliciosa/, 'custom/imported module records must be read by routines');
    assert.doesNotMatch(capturedPrompt, /sk-proj-/, 'credential-leaking values must be filtered from routine prompts');

    // 3. Weekly schedule anchor stays pinned to Monday 08:00 America/New_York across DST spring-forward (2026-03-08) AND late runs!
    const initialSchedule = jobs.listSchedules(owner)[0]!;
    // Created Mon 2026-03-02 09:00 EST -> first weekly run is Mon 2026-03-09 08:00 EDT (12:00Z, after DST spring-forward!)
    assert.equal(initialSchedule.nextRunAt, '2026-03-09T12:00:00.000Z');
    // Simulate late tick 2 days late (Wed 2026-03-11 15:00Z): next run MUST still stay anchored on Monday 2026-03-16 08:00 EDT (12:00Z), NOT drift to Wednesday!
    nowMs = Date.parse('2026-03-11T15:00:00Z');
    const enqueued = jobs.enqueueDueSchedules();
    assert.equal(enqueued, 1);
    const afterLateRun = jobs.listSchedules(owner)[0]!;
    assert.equal(
      afterLateRun.nextRunAt,
      '2026-03-16T12:00:00.000Z',
      'weekly schedule must preserve Monday local weekday anchor after a late run and DST change',
    );
    // Direct helper check: editing hourLocal on Wednesday still preserves the Monday anchor!
    const editedNext = computeAnchoredRoutineRunMs({
      cadence: 'weekly',
      hourLocal: 9,
      timeZone: 'America/New_York',
      nowMs: Date.parse('2026-03-11T15:00:00Z'),
      anchorMs: Date.parse('2026-03-16T12:00:00.000Z'),
    });
    assert.equal(new Date(editedNext).toISOString(), '2026-03-16T13:00:00.000Z');
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
