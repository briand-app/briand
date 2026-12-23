import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { requestedRoutineDelete, requestedRoutineSave } from './chat/intent.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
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
  assert.equal(requestedRoutineSave('Watch NVDA for major earnings news.', false), true);
  assert.equal(requestedRoutineSave('Set up a weekly digest of my expenses.', false), true);
  assert.equal(requestedRoutineSave('Alert me when Austin flights drop under $300.', false), true);
  assert.equal(requestedRoutineSave('Every weekday check my tasks and summarize what is due.', false), true);
  assert.equal(requestedRoutineSave('Change my morning briefing schedule to 9am.', true), true);
  assert.equal(requestedRoutineSave('Pause my daily routine.', true), true);

  // Non-routine or negated turns that prompt injection must not bypass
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
