import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { computeNextRoutineRunMs } from '@briand/shared/routines';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner, JobExecutionError } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { buildRoutineTools } from './chat/tools/routines.js';
import type { ChatTurnContext } from './chat/types.js';
import type { WorkspaceCoordinator } from './background-workspace.js';
import { computeAnchoredRoutineRunMs } from './jobs/schedules.js';
import { RoutineService } from './routine-service.js';
import { createStubInference, inferenceResult } from './test-support/background-workspace-harness.js';
import type { WebPushService } from './web-push.js';

const SECRET = Buffer.from('briand-routine-service-regression-32b!');

test('RoutineService re-reads live routine before patching status: preserves mid-run edits and never resurrects mid-run deletes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'briand-routine-live-'));
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET });
  const runner = new BackgroundJobRunner(jobs);
  const owner = 'did:dht:routine-live-owner';
  const nowMs = Date.parse('2026-12-21T16:00:00Z');
  const pushCalls: Array<{ title: string }> = [];
  let onGenerateStart: (() => void) | undefined;

  const fakeWorkspace = {
    coordinator: { jobs, jobRunner: runner } as unknown as WorkspaceCoordinator,
    inference: createStubInference({
      model: 'routine-live-model',
      run: async () => {
        onGenerateStart?.();
        return inferenceResult(
          JSON.stringify({
            triggered: true,
            headline: 'Daily update',
            summary: 'All clear for today.',
            markdown: 'Nothing urgent.',
          }),
          { model: 'routine-live-model' },
        );
      },
      generate: async () => {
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

test('chat routine_save and routine_delete tools handle create, update, delete, MCP channel blocks, timezone fallback, and error codes', async () => {
  const owner = 'did:dht:routine-intent-owner';
  const invokeRoutineTool = async (
    args: Record<string, unknown>,
    opts?: {
      text?: string;
      channel?: 'chat' | 'mcp';
      timeZone?: string;
      failCode?: string;
      toolName?: 'routine_save' | 'routine_delete';
    },
  ) => {
    let createCount = 0;
    let updateCount = 0;
    let deleteCount = 0;
    const mockCtx = {
      owner,
      input: {
        text: opts?.text ?? (opts?.toolName === 'routine_delete' ? 'Delete my routine.' : 'Manage my routines.'),
        conversationKey: 'conv-rt-finding4-0001',
        timeZone: opts?.timeZone ?? 'UTC',
      },
      state: { appliedSteerings: [] },
      context: { lease: { job: { origin: { channel: opts?.channel ?? 'chat' } } } },
      workspace: {
        routines: {
          list: () => ({
            routines: [
              { id: 'rt-existing-1', name: 'Briefing' },
              { id: 'rt-1', name: 'Briefing' },
            ],
            briefings: [],
            unreadCount: 0,
          }),
          create: (_owner: string, input: Record<string, unknown>) => {
            if (opts?.failCode) throw new JobExecutionError(opts.failCode, 'Limit reached.', false);
            createCount += 1;
            return { id: `rt-created-${createCount}`, ...input };
          },
          update: (_owner: string, routineId: string, input: Record<string, unknown>) => {
            updateCount += 1;
            return { id: routineId, ...input };
          },
          delete: () => {
            if (opts?.failCode) throw new JobExecutionError(opts.failCode, 'Cannot delete.', false);
            deleteCount += 1;
            return true;
          },
        },
      },
    } as unknown as ChatTurnContext;
    const name = opts?.toolName ?? 'routine_save';
    const tool = buildRoutineTools(mockCtx).find(t => t.definition.function.name === name)!;
    const out = await tool.execute(args, { signal: new AbortController().signal, callId: 'call-routine' });
    return {
      result: out.result as { status: string; routine?: Record<string, unknown> },
      createCount,
      updateCount,
      deleteCount,
    };
  };

  const baseArgs = {
    name: 'Briefing',
    kind: 'briefing',
    prompt: 'Review my schedule and tasks.',
    cadence: 'daily',
    hourLocal: 8,
  };

  // Connected MCP tools cannot create, update, or delete routines.
  const mcpSave = await invokeRoutineTool(baseArgs, { channel: 'mcp' });
  assert.equal(mcpSave.result.status, 'routine_forbidden');
  assert.equal(mcpSave.createCount, 0);
  const mcpDel = await invokeRoutineTool({ routineId: 'rt-1' }, { channel: 'mcp', toolName: 'routine_delete' });
  assert.equal(mcpDel.result.status, 'routine_forbidden');
  assert.equal(mcpDel.deleteCount, 0);

  // First-party create, update, and delete succeed.
  const created = await invokeRoutineTool(baseArgs);
  assert.equal(created.result.status, 'created');
  assert.equal(created.createCount, 1);

  const updated = await invokeRoutineTool({ ...baseArgs, routineId: 'rt-existing-1', enabled: false });
  assert.equal(updated.result.status, 'updated');
  assert.equal(updated.updateCount, 1);

  const deleted = await invokeRoutineTool({ routineId: 'rt-existing-1' }, { toolName: 'routine_delete' });
  assert.equal(deleted.result.status, 'deleted');
  assert.equal(deleted.deleteCount, 1);

  // Invalid timezone falls back to user's timezone; JobExecutionError surfaces as structured tool error.
  const tzFb = await invokeRoutineTool({ ...baseArgs, timeZone: 'Mars/Olympus' }, { timeZone: 'America/New_York' });
  assert.equal(tzFb.result.routine?.timeZone, 'America/New_York');
  const limitRes = await invokeRoutineTool(baseArgs, { failCode: 'ROUTINE_LIMIT' });
  assert.deepEqual(limitRes.result, { status: 'error', code: 'ROUTINE_LIMIT', message: 'Limit reached.' });
  const delErr = await invokeRoutineTool(
    { routineId: 'rt-1' },
    { failCode: 'ROUTINE_DELETE_FAILED', toolName: 'routine_delete' },
  );
  assert.deepEqual(delErr.result, { status: 'error', code: 'ROUTINE_DELETE_FAILED', message: 'Cannot delete.' });

  // Turn-level opHash dedupe via state.routineWrites prevents duplicate creates/deletes across passes while allowing distinct routines.
  let sharedCreates = 0;
  let sharedDeletes = 0;
  let persistedStages: string[] = [];
  const sharedState: ChatTurnContext['state'] = { appliedSteerings: [] };
  const sharedCtx = {
    owner,
    input: {
      text: 'Create a daily briefing and delete my old routine.',
      conversationKey: 'conv-rt-dedupe-0001',
      timeZone: 'UTC',
    },
    state: sharedState,
    persist(stage: string) {
      persistedStages.push(stage);
    },
    context: { lease: { job: { origin: { channel: 'chat' } } } },
    workspace: {
      routines: {
        list: () => ({ routines: [{ id: 'rt-shared-1', name: 'Old routine' }], briefings: [], unreadCount: 0 }),
        create: (_owner: string, input: Record<string, unknown>) => {
          sharedCreates += 1;
          return { id: `rt-shared-${sharedCreates}`, ...input };
        },
        update: (_owner: string, routineId: string, input: Record<string, unknown>) => ({ id: routineId, ...input }),
        delete: () => {
          sharedDeletes += 1;
          return true;
        },
      },
    },
  } as unknown as ChatTurnContext;
  const tools = buildRoutineTools(sharedCtx);
  const saveTool = tools.find(t => t.definition.function.name === 'routine_save')!;
  const delTool = tools.find(t => t.definition.function.name === 'routine_delete')!;
  const sig = new AbortController().signal;

  const firstCreate = await saveTool.execute(baseArgs, { signal: sig, callId: 'c1' });
  const dupCreate = await saveTool.execute(
    { ...baseArgs, enabled: true, notifyPush: true },
    { signal: sig, callId: 'c2' },
  );
  const distinctCreate = await saveTool.execute(
    { ...baseArgs, name: 'Evening Brief', hourLocal: 19 },
    { signal: sig, callId: 'c3' },
  );
  assert.equal((firstCreate.result as { status: string }).status, 'created');
  assert.equal((dupCreate.result as { status: string }).status, 'already_saved');
  assert.equal((distinctCreate.result as { status: string }).status, 'created');
  assert.equal(sharedCreates, 2, 'exact opHash dedupe prevents duplicate routine creation across re-runs');

  const firstDel = await delTool.execute({ routineId: 'rt-shared-1' }, { signal: sig, callId: 'd1' });
  const dupDel = await delTool.execute({ routineId: 'rt-shared-1' }, { signal: sig, callId: 'd2' });
  assert.equal((firstDel.result as { status: string }).status, 'deleted');
  assert.equal((dupDel.result as { status: string }).status, 'already_deleted');
  assert.equal(sharedDeletes, 1, 'exact opHash dedupe prevents duplicate routine deletion');
  assert.equal(persistedStages.filter(s => s === 'routine_written').length, 3);

  // Advice-only questions must not delete a routine; explicit delete requests succeed.
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  try {
    const ws = { coordinator: { jobs: ledger }, listingChanges: { emit() {} } } as unknown as BackgroundWorkspace;
    const routines = new RoutineService(ws);
    (ws as unknown as { routines: RoutineService }).routines = routines;
    const sample = routines.create(owner, {
      name: 'Events',
      kind: 'briefing',
      prompt: 'List my events.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'UTC',
    });
    const runDelete = async (text: string) => {
      const tool = buildRoutineTools({
        owner,
        input: { text, conversationKey: 'conv-rt-confirm-0001' },
        state: { appliedSteerings: [] },
        persist() {},
        context: { lease: { job: { origin: { channel: 'site' } } } },
        workspace: ws,
      } as unknown as ChatTurnContext).find(t => t.definition.function.name === 'routine_delete')!;
      return (await tool.execute({ routineId: sample.id }, { signal: sig, callId: 'del-check' })).result as {
        status: string;
      };
    };
    for (const q of [
      'How do I delete my Events routine?',
      'Can I delete my Events routine?',
      'What happens if I delete my Events routine?',
      'Is it possible to delete my Events routine?',
      'Explain how to delete my Events routine.',
      'Delete my task to buy milk.',
      'Remove the pie chart from my app.',
      'Cancel my dentist appointment.',
      'Delete my task and keep my Events routine.',
    ]) {
      assert.equal((await runDelete(q)).status, 'routine_confirmation_required', q);
      assert.equal(ledger.listSchedules(owner).length, 1, `schedule must stay intact for: ${q}`);
    }
    assert.equal((await runDelete('Delete my Events routine.')).status, 'deleted');
    assert.equal(ledger.listSchedules(owner).length, 0);
  } finally {
    ledger.close();
  }
});

test('routine_delete honors mid-turn steering cancellations applied after tool construction', async () => {
  const owner = 'did:dht:routine-steer-owner';
  const ledger = new BackgroundJobLedger({ path: ':memory:', secret: SECRET });
  const sig = new AbortController().signal;
  try {
    const ws = { coordinator: { jobs: ledger }, listingChanges: { emit() {} } } as unknown as BackgroundWorkspace;
    const routines = new RoutineService(ws);
    (ws as unknown as { routines: RoutineService }).routines = routines;
    const events = routines.create(owner, {
      name: 'Events',
      kind: 'briefing',
      prompt: 'List my events.',
      cadence: 'daily',
      hourLocal: 8,
      timeZone: 'UTC',
    });

    const buildDeleteWithSteering = (note: string) => {
      const state: ChatTurnContext['state'] = { appliedSteerings: [] };
      const tool = buildRoutineTools({
        owner,
        input: { text: 'Delete my Events routine.', conversationKey: 'conv-rt-steer-0001' },
        state,
        persist() {},
        context: { lease: { job: { origin: { channel: 'site' } } } },
        workspace: ws,
      } as unknown as ChatTurnContext).find(t => t.definition.function.name === 'routine_delete')!;
      state.appliedSteerings!.push({
        id: 'steer-1',
        text: note,
        createdAt: '2026-12-24T00:00:00Z',
        appliedAt: '2026-12-24T00:00:01Z',
      });
      return tool;
    };

    const cancelled = await buildDeleteWithSteering("Don't delete my Events routine.").execute(
      { routineId: events.id },
      { signal: sig, callId: 'steer-cancel' },
    );
    assert.equal((cancelled.result as { status: string }).status, 'routine_confirmation_required');
    assert.deepEqual(
      routines.list(owner).routines.map(r => r.name),
      ['Events'],
    );

    const allowed = await buildDeleteWithSteering('List the others too.').execute(
      { routineId: events.id },
      { signal: sig, callId: 'steer-allow' },
    );
    assert.equal((allowed.result as { status: string }).status, 'deleted');
    assert.deepEqual(routines.list(owner).routines, []);
  } finally {
    ledger.close();
  }
});

test('P2 regressions: custom modules + leak filtering and weekly schedule anchor stability across DST/late runs', async () => {
  const [owner, URI, j] = ['did:dht:routine-p2-owner', 'https://custom.example/modules/plants/v1', JSON.parse];
  const dir = mkdtempSync(join(tmpdir(), 'briand-routine-p2-'));
  let nowMs = Date.parse('2026-03-02T14:00:00Z'); // Mon 09:00 EST
  const jobs = new BackgroundJobLedger({ path: join(dir, 'jobs.sqlite'), secret: SECRET, now: () => nowMs });
  let prompt = '';
  const bRaw = `{"id":"plants","label":"Houseplants","version":"1.0.0","definition":{"module":"${URI}","published":false,"types":{"plant":{"schema":"${URI}/s","dataFormats":["application/json"],"encryptionRequired":true}},"structure":{"plant":{}}},"schemas":{"${URI}/s":{"type":"object","properties":{"name":{"type":"string"},"note":{"type":"string"}}}}}`;
  const rRaw =
    '[{"id":"p1","data":{"name":"Monstera deliciosa","note":"Water Tue"}},{"id":"p2","data":{"name":"Secret","note":"sk-proj-1234567890abcdefghijklmnopqrstuvwxyz123456"}}]';
  const okRes = inferenceResult('{"triggered":true,"headline":"Check","summary":"Water.","markdown":"Water."}');
  const inf = createStubInference({ model: 'rt-p2', run: async r => ((prompt = JSON.stringify(r.messages)), okRes) });
  const recs = async (_o: string, m: string, p: string) => (m === URI && p === 'plant' ? j(rRaw) : []);
  const capture = { directory: async () => [{ bundle: j(bRaw) }], records: recs };
  const coord = { jobs, jobRunner: new BackgroundJobRunner(jobs) } as unknown as WorkspaceCoordinator;
  const ws = {
    coordinator: coord,
    inference: inf,
    listingChanges: { emit() {} },
    capture,
    data: async () => ({ modules: [URI] }),
  };
  const service = new RoutineService(ws as unknown as BackgroundWorkspace, { now: () => nowMs });
  try {
    const rtRaw = `{"name":"Plants","kind":"briefing","prompt":"Summarize plants.","cadence":"weekly","hourLocal":8,"timeZone":"America/New_York","modules":["${URI}"]}`;
    const rt = service.create(owner, j(rtRaw));
    const qIn = { trigger: 'manual', routineId: rt.id };
    jobs.enqueue({ ownerDid: owner, kind: 'routine.run', title: rt.name, input: qIn, idempotencyKey: 'rt-p2' });
    const lease = jobs.claim(30_000, ['routine.run'])!;
    await service.run(lease.input, { lease, signal: new AbortController().signal, assertActive() {}, checkpoint() {} });
    assert.match(prompt, /Monstera deliciosa/);
    assert.doesNotMatch(prompt, /sk-proj-/);
    assert.equal(jobs.listSchedules(owner)[0]!.nextRunAt, '2026-03-09T12:00:00.000Z');
    nowMs = Date.parse('2026-03-11T15:00:00Z'); // Wed (2d late, post-DST)
    assert.equal(jobs.enqueueDueSchedules(), 1);
    assert.equal(jobs.listSchedules(owner)[0]!.nextRunAt, '2026-03-16T12:00:00.000Z');
    const aMs = Date.parse('2026-03-16T12:00:00.000Z');
    const edited = computeAnchoredRoutineRunMs({
      cadence: 'weekly',
      hourLocal: 9,
      timeZone: 'America/New_York',
      nowMs,
      anchorMs: aMs,
    });
    assert.equal(new Date(edited).toISOString(), '2026-03-16T13:00:00.000Z');

    for (const [timeZone, hourLocal, nowIso, expIso] of [
      ['America/New_York', 2, '2026-03-08T06:30:00.000Z', '2026-03-08T07:00:00.000Z'],
      ['Europe/London', 1, '2026-03-29T00:30:00.000Z', '2026-03-29T01:00:00.000Z'],
      ['Australia/Sydney', 2, '2026-10-03T15:30:00.000Z', '2026-10-03T16:00:00.000Z'],
    ] as const) {
      const ms = computeNextRoutineRunMs({ cadence: 'daily', hourLocal, timeZone, nowMs: Date.parse(nowIso) });
      assert.equal(new Date(ms).toISOString(), expIso, timeZone);
    }
  } finally {
    jobs.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
