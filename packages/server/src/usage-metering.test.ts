import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { computeTinfoilMicroUsd } from '@briand/shared/tinfoil-pricing';
import express from 'express';
import { createBackgroundRouter } from './background-routes.js';
import { createAccountOverviewProxyHandler, createLoopbackErrorHandler } from './confidential-worker-main.js';
import { ExternalMediaProxyClient, ExternalMediaProxyError, formatMediaStatusCopy } from './external-media/index.js';
import { EntitlementError } from './http-error.js';
import {
  BRIAND_METER_ID_HEADER,
  BRIAND_TASK_ID_HEADER,
  BRIAND_USAGE_CATEGORY_HEADER,
  DEFAULT_TINFOIL_MODELS,
  InferenceError,
  METERING_TASK_ID_RE,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  getMeteringContext,
  runWithMeteringContext,
  sanitizeMeteringTaskId,
} from './inference/index.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { MemoryMcpServer, MemoryMcpError } from './mcp/server/index.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  inferenceResult,
} from './test-support/background-workspace-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';

describe('usage metering (PR 3 server + shared)', () => {
  it('sanitizeMeteringTaskId strictly enforces /^[A-Za-z0-9._:-]{1,96}$/', () => {
    assert.equal(sanitizeMeteringTaskId('turn:job-123_abc.1'), 'turn:job-123_abc.1');
    const samples = [
      '',
      '   ',
      '///',
      'task with spaces\r\nEvil: header',
      'a'.repeat(120),
      '🔥/unicode/task/id',
      `${'x'.repeat(90)}/bad`,
    ];
    for (const raw of samples) {
      const sanitized = sanitizeMeteringTaskId(raw);
      assert.match(sanitized, METERING_TASK_ID_RE, `failed regex for ${JSON.stringify(raw)} -> ${sanitized}`);
      assert.ok(sanitized.length >= 1 && sanitized.length <= 96);
    }
    // Overlong distinct inputs remain collision-resistant via hash suffix
    assert.notEqual(sanitizeMeteringTaskId(`${'a'.repeat(100)}1`), sanitizeMeteringTaskId(`${'a'.repeat(100)}2`));
  });

  it('TinfoilEhbpTransport sends task/category headers, registers task-release BEFORE fetch (503 safe), and settles exact/failed calls', async () => {
    let mode: 'ok' | 'fail_stream' | 'first_503' | 'suspended_403' | 'routine_429' = 'ok';
    let callSeq = 0;
    const server = await LocalEhbpMockServer.start({
      behavior: {
        handle: async () => {
          callSeq += 1;
          if (mode === 'first_503') {
            return {
              rawStatusWithoutNonce: 503,
              contentType: 'application/json',
              rawUnencryptedErrorBody: JSON.stringify({
                code: 'METERING_UNAVAILABLE',
                message: 'Metering temporarily unavailable',
              }),
            };
          }
          if (mode === 'suspended_403') {
            return {
              rawStatusWithoutNonce: 403,
              contentType: 'application/json',
              rawUnencryptedErrorBody: JSON.stringify({
                code: 'ACCOUNT_SUSPENDED',
                message: 'Suspended',
              }),
            };
          }
          if (mode === 'routine_429') {
            return {
              rawStatusWithoutNonce: 429,
              contentType: 'application/json',
              rawUnencryptedErrorBody: JSON.stringify({
                code: 'ROUTINE_RESERVE_REACHED',
                bucket: 'private_ai',
                resetsAt: '2027-01-09T00:00:00.000Z',
                message: 'Reserve reached',
              }),
            };
          }
          if (mode === 'fail_stream') {
            return {
              status: 200,
              headers: { [BRIAND_METER_ID_HEADER]: `meter-fail-${callSeq}` },
              streamChunks: [
                `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'error' }] })}\n\n`,
              ],
            };
          }
          return {
            status: 200,
            headers: { [BRIAND_METER_ID_HEADER]: `meter-ok-${callSeq}` },
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello!' } }] })}\n\n`,
              `data: ${JSON.stringify({
                choices: [{ delta: {}, finish_reason: 'stop' }],
                usage: {
                  prompt_tokens: 1500,
                  completion_tokens: 500,
                  total_tokens: 2000,
                  prompt_tokens_details: { cached_tokens: 500 },
                },
              })}\n\n`,
              'data: [DONE]\n\n',
            ],
          };
        },
      },
    });
    const transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        sessionId: 'sess-meter-1',
        allowLoopbackProxyForTests: true,
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const provider = new TinfoilEhbpProvider(transport);
    try {
      // 1. Multi-call interactive context: sends exact headers, settles exact micro-USD, releases task ONCE on exit.
      await runWithMeteringContext({ taskId: 'turn:chat-1', category: 'interactive' }, async () => {
        const res1 = await provider.run({ messages: [{ role: 'user', content: 'Hi 1' }] });
        const res2 = await provider.run({ messages: [{ role: 'user', content: 'Hi 2' }] });
        assert.equal(res1.content, 'Hello!');
        assert.equal(res2.content, 'Hello!');
        // Task must NOT be released mid-turn!
        assert.equal(server.observedTaskReleases.length, 0);
      });
      assert.equal(server.observedProxyHops.length, 2);
      assert.equal(server.observedProxyHops[0]!.headers[BRIAND_TASK_ID_HEADER], 'turn:chat-1');
      assert.equal(server.observedProxyHops[0]!.headers[BRIAND_USAGE_CATEGORY_HEADER], 'interactive');
      assert.equal(server.observedMeteringSettles.length, 2);
      const expectedMicro = computeTinfoilMicroUsd(DEFAULT_TINFOIL_MODELS.chat, {
        promptTokens: 1500,
        cachedPromptTokens: 500,
        completionTokens: 500,
      });
      assert.deepEqual(server.observedMeteringSettles[0]!.body, {
        requestId: 'meter-ok-1',
        taskId: 'turn:chat-1',
        category: 'interactive',
        actualMicroUsd: expectedMicro,
      });
      assert.equal(server.observedTaskReleases.length, 1);
      assert.deepEqual(server.observedTaskReleases[0]!.body, { taskId: 'turn:chat-1', category: 'interactive' });

      // 2. CRITICAL: First-call 503 MUST STILL trigger task-release on scope exit (zero slot leak!)
      server.resetObservations();
      mode = 'first_503';
      await assert.rejects(
        () =>
          runWithMeteringContext({ taskId: 'turn:503-slot', category: 'interactive' }, () =>
            provider.run({ messages: [{ role: 'user', content: 'boom' }] }),
          ),
        (err: unknown) => err instanceof EntitlementError && err.status === 503 && err.code === 'METERING_UNAVAILABLE',
      );
      assert.equal(server.observedMeteringSettles.length, 0);
      assert.equal(server.observedTaskReleases.length, 1);
      assert.deepEqual(server.observedTaskReleases[0]!.body, { taskId: 'turn:503-slot', category: 'interactive' });

      // 3. Stream failure after 2xx settles with `failed: true`!
      server.resetObservations();
      mode = 'fail_stream';
      await assert.rejects(() =>
        runWithMeteringContext({ taskId: 'turn:stream-err', category: 'interactive' }, () =>
          provider.run({ messages: [{ role: 'user', content: 'fail mid-stream' }] }),
        ),
      );
      assert.equal(server.observedMeteringSettles.length, 1);
      const failedSettle = server.observedMeteringSettles[0]!.body as Record<string, unknown>;
      assert.equal(failedSettle.failed, true);
      assert.equal(failedSettle.taskId, 'turn:stream-err');
      assert.equal(server.observedTaskReleases.length, 1);

      // 4. Structured 403 ACCOUNT_SUSPENDED & 429 ROUTINE_RESERVE_REACHED parse cleanly into dollar-free EntitlementError
      mode = 'suspended_403';
      await assert.rejects(
        () => provider.run({ messages: [{ role: 'user', content: 'blocked' }] }),
        (err: unknown) =>
          err instanceof EntitlementError &&
          err.status === 403 &&
          err.code === 'ACCOUNT_SUSPENDED' &&
          !/\$|\bcredits?\b/i.test(err.message),
      );
      mode = 'routine_429';
      await assert.rejects(
        () =>
          runWithMeteringContext({ taskId: 'routine:r1', category: 'routine' }, () =>
            provider.run({ messages: [{ role: 'user', content: 'routine' }] }),
          ),
        (err: unknown) =>
          err instanceof EntitlementError &&
          err.status === 429 &&
          err.code === 'ROUTINE_RESERVE_REACHED' &&
          err.bucket === 'private_ai' &&
          err.resetsAt === '2027-01-09T00:00:00.000Z' &&
          !/\$|\bcredits?\b/i.test(err.message),
      );
    } finally {
      await transport.close();
      await server.stop();
    }
  });

  it('GET /api/account/overview proxies to briand-private-api GET /v1/account/overview with gateway token', async () => {
    const seenAuth: string[] = [];
    const sampleOverview: AccountOverviewResponse = {
      accountId: 'ac_11112222333344445555666677778888',
      suspended: false,
      plan: {
        active: true,
        vmSeatActive: true,
        weekNumber: 2,
        totalWeeks: 13,
        aiExpiresAt: '2027-04-01T00:00:00.000Z',
        vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
        weekResetsAt: '2027-01-09T00:00:00.000Z',
      },
      usage: {
        privateAi: { percent: 25, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
        imageGen: { percent: 12, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
        videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
      },
    };
    const app = express();
    app.get(
      '/api/account/overview',
      createAccountOverviewProxyHandler({
        getUpstreamBaseUrl: () => 'https://private-api.briand.app',
        fetchImpl: (async (url, init) => {
          assert.equal(String(url), 'https://private-api.briand.app/v1/account/overview');
          seenAuth.push(new Headers(init?.headers).get('authorization') ?? '');
          return Response.json(sampleOverview);
        }) as typeof fetch,
      }),
    );
    app.use(createLoopbackErrorHandler());
    const srv = createServer(app);
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/account/overview`, {
        headers: { Authorization: 'Bearer gw_token_abc123' },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), sampleOverview);
      assert.deepEqual(seenAuth, ['Bearer gw_token_abc123']);
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
    }
  });

  it('Dreaming runs as category=dreaming, blocks direct POST /jobs memory.dream with 403, and defers calmly with partial trace on cap hit', async () => {
    const observedContexts: Array<{ taskId: string; category: string }> = [];
    const env = await createWorkspaceTestEnv({
      prefix: 'dream-metering',
      inference: createStubInference({
        generate: async () => {
          const ctx = getMeteringContext();
          if (ctx) observedContexts.push({ taskId: ctx.taskId, category: ctx.category });
          throw new EntitlementError('Dreaming cap reached', 429, 'DREAMING_CAP_REACHED');
        },
      }),
    });
    const app = express();
    app.use(express.json());
    app.use(
      '/api/background',
      createBackgroundRouter({
        auth: {
          account: () => env.owner,
          principal: () => env.owner,
          requireManagement: async () => env.owner,
        },
        workspace: env.workspace,
      }),
    );
    app.use(createLoopbackErrorHandler());
    const srv = createServer(app);
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      // 1. Direct client submission of kind='memory.dream' MUST be rejected with 403!
      const directRes = await fetch(`http://127.0.0.1:${port}/api/background/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'memory.dream', input: { trigger: 'manual' }, requestId: 'direct-dream-1' }),
      });
      assert.equal(directRes.status, 403);
      const directBody = (await directRes.json()) as { code?: string };
      assert.equal(directBody.code, 'DIRECT_DREAM_JOB_FORBIDDEN');

      // 2. Seed one expired memory + one active memory so deterministic archival mutates before LLM reconciliation hits DREAMING_CAP_REACHED.
      const nowIso = new Date().toISOString();
      await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: 'seed-exp-1',
        data: {
          content: 'Temporary trip to Boston ends yesterday.',
          category: 'fact',
          kind: 'fact',
          status: 'confirmed',
          originClass: 'user',
          expiresAt: '2020-01-01T00:00:00.000Z',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });
      await env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: 'seed-active-1',
        data: {
          content: 'Prefers dark roast coffee.',
          category: 'preference',
          kind: 'preference',
          status: 'confirmed',
          originClass: 'user',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      });

      env.workspace.start();
      const job = env.workspace.memoryDream.runNow(env.owner, 'dream-cap-test-1', 'auto');
      const done = await env.untilJob(job.id, 'succeeded');
      assert.equal(observedContexts.length, 1);
      assert.equal(observedContexts[0]!.category, 'dreaming');
      assert.match(observedContexts[0]!.taskId, /^dream:/);

      const res = done.result as { status: string; skipReason: string; deferred: boolean; partialTrace?: boolean };
      assert.equal(res.status, 'skipped');
      assert.equal(res.skipReason, 'dreaming_cap_reached');
      assert.equal(res.deferred, true);
      assert.equal(res.partialTrace, true);

      // Partial dream trace was written because the expired memory archival already mutated state!
      const traces = (await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace' }))
        .records!;
      const dreamTrace = traces.find(row => row.data.kind === 'memory.dream' && row.data.traceId === job.id);
      assert.ok(dreamTrace, 'partial dream trace must be written when mutations occurred before cap');
      assert.equal(dreamTrace.data.status, 'skipped');
      assert.equal((dreamTrace.data.actions as unknown[]).length, 1);
    } finally {
      await new Promise<void>(resolve => srv.close(() => resolve()));
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('Routines use category=routine on schedule (rescheduling to resetsAt / pausing on AI_PLAN_EXPIRED) and category=interactive on manual Run now', async () => {
    const nowMs = Date.parse('2027-01-05T10:00:00.000Z');
    const resetsAt = '2027-01-09T00:00:00.000Z';
    let mode: 'reserve' | 'expired' | 'ok' = 'reserve';
    const seenCategories: string[] = [];

    const env = await createWorkspaceTestEnv({
      prefix: 'routine-metering',
      now: () => nowMs,
      workspace: { now: () => nowMs },
      inference: createStubInference({
        run: async () => {
          seenCategories.push(getMeteringContext()?.category ?? 'none');
          if (mode === 'reserve') {
            throw new EntitlementError('Reserve reached', 429, 'ROUTINE_RESERVE_REACHED', {
              bucket: 'private_ai',
              resetsAt,
            });
          }
          if (mode === 'expired') {
            throw new EntitlementError('Plan expired', 402, 'AI_PLAN_EXPIRED');
          }
          return inferenceResult(
            JSON.stringify({
              triggered: true,
              headline: 'Manual check',
              summary: 'Completed manually.',
              markdown: 'All good.',
            }),
          );
        },
      }),
    });
    try {
      const routine = env.workspace.routines.create(env.owner, {
        name: 'Morning digest',
        kind: 'briefing',
        prompt: 'Summarize my upcoming items.',
        cadence: 'daily',
        hourLocal: 8,
        timeZone: 'UTC',
      });
      env.workspace.start();

      // 1. Scheduled run hitting ROUTINE_RESERVE_REACHED -> category='routine', reschedules to resetsAt + 60s!
      const schedJob1 = env.workspace.submit(
        env.owner,
        'routine.run',
        { trigger: 'schedule', routineId: routine.id },
        'rt-sched-1',
        { channel: 'system', actorId: env.owner },
      );
      const done1 = await env.untilJob(schedJob1.id, 'succeeded');
      assert.equal(seenCategories[0], 'routine');
      assert.equal((done1.result as { skipped?: boolean; reason?: string }).reason, 'routine_reserve_reached');
      const afterReserve = env.workspace.routines.list(env.owner).routines[0]!;
      assert.equal(afterReserve.lastStatus, 'skipped');
      assert.equal(afterReserve.enabled, true);
      assert.equal(afterReserve.nextRunAt, new Date(Date.parse(resetsAt) + 60_000).toISOString());

      // 2. Manual "Run now" -> runs as category='interactive'!
      mode = 'ok';
      const manualJob = env.workspace.routines.runNow(env.owner, routine.id, 'rt-manual-1');
      await env.untilJob(manualJob.id, 'succeeded');
      assert.equal(seenCategories[1], 'interactive');

      // 3. Scheduled run hitting AI_PLAN_EXPIRED -> pauses routine cleanly (enabled: false)!
      mode = 'expired';
      const schedJob2 = env.workspace.submit(
        env.owner,
        'routine.run',
        { trigger: 'schedule', routineId: routine.id },
        'rt-sched-2',
        { channel: 'system', actorId: env.owner },
      );
      const done2 = await env.untilJob(schedJob2.id, 'succeeded');
      assert.equal(seenCategories[2], 'routine');
      assert.equal((done2.result as { paused?: boolean; reason?: string }).paused, true);
      const afterExpired = env.workspace.routines.list(env.owner).routines[0]!;
      assert.equal(afterExpired.enabled, false);
      assert.equal(afterExpired.lastStatus, 'skipped');
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('Year-1 MCP write safety tags screenProposalSafety & MCP capture.records as category=safety and fails closed on EntitlementError', async () => {
    const seenSafetyCategories: string[] = [];
    const captureCategories: string[] = [];
    const env = await createWorkspaceTestEnv({
      prefix: 'mcp-capture-safety',
      approveModules: ['https://enbox.id/modules/tasks/v1'],
      workspace: {
        safety: {
          check: async () => {
            captureCategories.push(getMeteringContext()?.category ?? 'none');
            return {
              allowed: true,
              categories: [],
              usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
              model: 'gpt-oss-safeguard-120b',
              version: 'test',
              durationMs: 1,
            };
          },
        },
        connectorAccess: {
          connectorModuleAccess: () => ({ name: 'Test Connector', read: true, write: true }),
          approveConnectorModules: () => {},
        },
      },
    });
    const entry = {
      entryId: 'conn-1',
      ownerDid: env.owner,
      spiffeId: 'spiffe://briand.app/connector/test',
      clientId: 'client-1',
      displayName: 'Test Connector',
      grantGeneration: 1,
      allowedProtocols: ['https://enbox.id/modules/tasks/v1'],
      allowedMemoryScopes: ['*'],
      grantedScopes: ['memory:propose', 'module:prepare'],
    } as any;

    try {
      // 1. screenProposalSafety runs under category='safety' AND rethrows EntitlementError (never swallowed!)
      const mcpServer = new MemoryMcpServer({
        ownerDid: entry.ownerDid,
        connectorEntry: entry,
        siteOrigin: 'https://private.briand.app',
        store: new InMemoryMcpStore(),
        background: env.workspace,
        safety: {
          check: async () => {
            seenSafetyCategories.push(getMeteringContext()?.category ?? 'none');
            throw new EntitlementError('Weekly safety screening limit reached.', 429, 'SAFETY_CAP_REACHED');
          },
        },
      });
      await assert.rejects(
        () => mcpServer.screenProposalSafety('User prefers window seats.'),
        (err: unknown) => err instanceof EntitlementError && err.status === 429 && err.code === 'SAFETY_CAP_REACHED',
      );
      assert.deepEqual(seenSafetyCategories, ['safety']);

      // Through callTool, EntitlementError becomes MemoryMcpError with dollar/credit-free guidance
      await assert.rejects(
        () =>
          mcpServer.callTool('memory_propose', {
            content: 'User prefers window seats.',
            kind: 'preference',
            idempotencyKey: 'mem-safety-1',
          }),
        (err: unknown) =>
          err instanceof MemoryMcpError &&
          err.status === 429 &&
          err.code === 'SAFETY_CAP_REACHED' &&
          !/\$|\bcredits?\b/i.test(err.message),
      );

      // 2. MCP capture.records runs under category='safety' while site capture.records runs under category='interactive'
      env.workspace.start();
      const mcpJob = env.workspace.submit(
        env.owner,
        'capture.records',
        {
          source: 'mcp',
          sourceId: 'mcp-cap-1',
          actorId: entry.spiffeId,
          text: 'Save milk task',
          candidates: [
            {
              module: 'https://enbox.id/modules/tasks/v1',
              path: 'task',
              data: { title: 'Buy milk', state: 'todo' },
              excerpt: 'Save milk task',
              confidence: 0.99,
            },
          ],
        },
        'cap-mcp-1',
        { channel: 'mcp', actorId: entry.spiffeId, grantGeneration: 1, grantedScopes: ['module:prepare'] },
      );
      const waitTerminalOrReview = async (jobId: string) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const j = env.ledger.get(env.owner, jobId);
          if (j.status === 'succeeded' || j.status === 'waiting_review') return j;
          if (j.status === 'failed' || j.status === 'cancelled' || j.status === 'waiting_permission') {
            assert.fail(`Unexpected capture job status ${j.status}: ${JSON.stringify(j.error)}`);
          }
          await new Promise(r => setTimeout(r, 15));
        }
        assert.fail(`Timed out waiting for capture job ${jobId}`);
      };
      await waitTerminalOrReview(mcpJob.id);
      await env.workspace.setPolicy(env.owner, 'https://enbox.id/modules/tasks/v1', 'automatic', 'pol-tasks-auto');
      const siteJob = env.workspace.submit(
        env.owner,
        'capture.records',
        {
          source: 'site',
          sourceId: 'site-cap-1',
          actorId: env.owner,
          text: 'Save bread task',
          candidates: [
            {
              module: 'https://enbox.id/modules/tasks/v1',
              path: 'task',
              data: { title: 'Buy bread', state: 'todo' },
              excerpt: 'Save bread task',
              confidence: 0.99,
            },
          ],
        },
        'cap-site-1',
        { channel: 'site', actorId: env.owner },
      );
      await waitTerminalOrReview(siteJob.id);
      assert.equal(captureCategories[0], 'safety');
      assert.equal(captureCategories[1], 'interactive');
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });

  it('ExternalMediaProxyClient accepts USD-free proxy responses and parses structured metering errors', async () => {
    const client = new ExternalMediaProxyClient({
      baseUrl: 'https://private-api.briand.app',
      sessionId: 'sess-media-1',
      getToken: () => 'tok-1',
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/v1/external-media/images')) {
          return Response.json({
            outcome: 'completed',
            purchaseId: 'mp_0123456789abcdef0123456789abcdef',
            model: 'google/gemini-nano-banana-3',
            b64Json: 'AAAA',
            settlement: 'pending_ack',
          });
        }
        return Response.json(
          {
            code: 'WEEKLY_LIMIT_REACHED',
            bucket: 'video_gen',
            resetsAt: '2027-01-09T00:00:00.000Z',
            message: 'raw upstream $7.50 text should be replaced',
          },
          { status: 429 },
        );
      }) as typeof fetch,
    });

    const img = await client.generateImage({
      purchaseId: 'mp_0123456789abcdef0123456789abcdef',
      approvalDigest: 'dig',
      submitDeadlineAtMs: Date.now() + 60_000,
      prompt: 'A boat',
      model: 'google/gemini-nano-banana-3',
      aspectRatio: '1:1',
      catalogVersion: '2027-01-01.v1',
      expectedCeilingMicroUsd: 150_000,
      providerOnly: ['google-vertex', 'google-ai-studio'],
      dataCollection: 'deny',
    });
    assert.equal(img.outcome, 'completed');
    if (img.outcome === 'completed') {
      assert.equal(img.userDebitMicroUsd, undefined);
      assert.equal(img.ceilingMicroUsd, undefined);
    }

    await assert.rejects(
      () =>
        client.submitVideo({
          purchaseId: 'mp_fedcba9876543210fedcba9876543210',
          approvalDigest: 'dig',
          submitDeadlineAtMs: Date.now() + 60_000,
          prompt: 'A boat moving',
          model: 'google/veo-3.1-lite',
          aspectRatio: '16:9',
          resolution: '720p',
          durationSeconds: 6,
          generateAudio: true,
          catalogVersion: '2027-01-01.v1',
          expectedCeilingMicroUsd: 400_000,
          providerOnly: ['google-vertex'],
          dataCollection: 'deny',
        }),
      (err: unknown) =>
        err instanceof ExternalMediaProxyError &&
        err.status === 429 &&
        err.code === 'WEEKLY_LIMIT_REACHED' &&
        err.bucket === 'video_gen' &&
        err.resetsAt === '2027-01-09T00:00:00.000Z' &&
        !/\$|\bUSD\b|\bcredits?\b/i.test(err.message),
    );

    // Provider-billed failures (billing='settled', billingReason !== 'completed') are NOT debited from the user's weekly allowance.
    assert.match(
      formatMediaStatusCopy({
        status: 'failed',
        kind: 'video',
        failureCode: 'provider_failed',
        billing: 'settled',
        billingReason: 'failed_provider',
      }),
      /not counted against your weekly allowance/,
    );
    assert.match(
      formatMediaStatusCopy({
        status: 'failed',
        kind: 'video',
        failureCode: 'provider_cancelled',
        billing: 'settled',
        billingReason: 'cancelled_provider',
      }),
      /not counted against your weekly allowance/,
    );
    assert.match(
      formatMediaStatusCopy({
        status: 'failed',
        kind: 'video',
        failureCode: 'expired',
        billing: 'settled',
        billingReason: 'expired',
      }),
      /not counted against your weekly allowance/,
    );
    // Completed videos whose download later expired ARE counted against the weekly allowance even when userDebitMicroUsd is stripped.
    assert.match(
      formatMediaStatusCopy({
        status: 'failed',
        kind: 'video',
        failureCode: 'expired',
        billing: 'settled',
        billingReason: 'completed',
      }),
      /\(counted against your weekly allowance\)/,
    );
  });

  it('User-stopped chat streams settle with failed:false and estimated/floored micro-USD, while idle stall/corrupt errors stay failed:true', async () => {
    let mode: 'two_chunks' | 'corrupt_nonce' | 'hang_stream' = 'two_chunks';
    let callSeq = 0;
    let releaseHang: (() => void) | undefined;
    const server = await LocalEhbpMockServer.start({
      behavior: {
        handle: async () => {
          callSeq += 1;
          if (mode === 'corrupt_nonce') {
            return {
              status: 200,
              headers: { [BRIAND_METER_ID_HEADER]: `meter-corrupt-${callSeq}` },
              corruptResponseNonce: true,
              streamChunks: ['data: [DONE]\n\n'],
            };
          }
          if (mode === 'hang_stream') {
            await new Promise<void>(resolve => {
              releaseHang = resolve;
            });
            return { status: 200, streamChunks: ['data: [DONE]\n\n'] };
          }
          return {
            status: 200,
            headers: { [BRIAND_METER_ID_HEADER]: `meter-stop-${callSeq}` },
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'A'.repeat(400) } }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'B'.repeat(400) } }] })}\n\n`,
              'data: [DONE]\n\n',
            ],
          };
        },
      },
    });
    let abortOnDecrypt: AbortController | undefined;
    const transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        sessionId: 'sess-abort-1',
        allowLoopbackProxyForTests: true,
      },
      async ({ guardedFetch, proxyHref, verificationCheck }) => {
        const inner = await server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck });
        return {
          ...inner,
          fetch: async (input, init) => {
            if (!abortOnDecrypt) return inner.fetch(input, init);
            const ctrl = abortOnDecrypt;
            abortOnDecrypt = undefined;
            const res = await inner.fetch(input, init);
            await res.body?.cancel().catch(() => {});
            ctrl.abort();
            throw new DOMException('Aborted', 'AbortError');
          },
        };
      },
    );
    const provider = new TinfoilEhbpProvider(transport, { idleTimeoutMs: 40 });
    try {
      // 1. Mid-stream user stop settles with failed:false (omitted) and estimated prompt + streamed output micro-USD.
      const stopCtrl = new AbortController();
      await assert.rejects(
        () =>
          runWithMeteringContext({ taskId: 'turn:user-stop', category: 'interactive' }, () =>
            provider.run({
              messages: [{ role: 'user', content: 'Write a long answer' }],
              signal: stopCtrl.signal,
              onEvent: ev => {
                if (ev.type === 'delta') stopCtrl.abort();
              },
            }),
          ),
        (err: unknown) => err instanceof InferenceError && err.code === 'TINFOIL_ABORTED' && err.status === 408,
      );
      assert.equal(server.observedMeteringSettles.length, 1);
      const stopSettle = server.observedMeteringSettles[0]!.body;
      const sentMsgs = (server.decryptedRequests[0]!.json?.messages as Array<{ content?: string }>) ?? [];
      const inChars = sentMsgs.reduce((n, m) => n + (m.content?.length ?? 0), 0);
      const expectedEst = computeTinfoilMicroUsd(DEFAULT_TINFOIL_MODELS.chat, {
        promptTokens: Math.ceil(inChars / 4),
        completionTokens: Math.ceil(400 / 4),
      });
      assert.equal(stopSettle.requestId, 'meter-stop-1');
      assert.equal(stopSettle.failed, undefined);
      assert.equal(stopSettle.actualMicroUsd, expectedEst);

      // 2. Immediate user stop before stream opens (0 estimate) settles with failed:false and $0.05 (50_000) floor.
      server.resetObservations();
      const immediateCtrl = new AbortController();
      abortOnDecrypt = immediateCtrl;
      await assert.rejects(
        () =>
          runWithMeteringContext({ taskId: 'turn:immediate-stop', category: 'interactive' }, () =>
            provider.run({
              messages: [{ role: 'user', content: 'Cancel right away' }],
              signal: immediateCtrl.signal,
            }),
          ),
        (err: unknown) => err instanceof InferenceError && err.status === 408,
      );
      assert.equal(server.observedMeteringSettles.length, 1);
      assert.equal(server.observedMeteringSettles[0]!.body.failed, undefined);
      assert.equal(server.observedMeteringSettles[0]!.body.actualMicroUsd, 50_000);

      // 3. Genuine upstream/decryption error after 2xx stays failed:true with actualMicroUsd=0.
      server.resetObservations();
      mode = 'corrupt_nonce';
      await assert.rejects(() =>
        runWithMeteringContext({ taskId: 'turn:corrupt-nonce', category: 'interactive' }, () =>
          provider.run({ messages: [{ role: 'user', content: 'corrupt' }] }),
        ),
      );
      assert.equal(server.observedMeteringSettles.length, 1);
      assert.equal(server.observedMeteringSettles[0]!.body.failed, true);
      assert.equal(server.observedMeteringSettles[0]!.body.actualMicroUsd, 0);

      // 4. Idle timeout (no user stop) does not count as user abort.
      server.resetObservations();
      mode = 'hang_stream';
      await assert.rejects(
        () => provider.run({ messages: [{ role: 'user', content: 'stall' }] }),
        (err: unknown) => err instanceof InferenceError && err.code === 'TINFOIL_TIMEOUT',
      );
      releaseHang?.();
    } finally {
      releaseHang?.();
      await transport.close();
      await server.stop();
    }
  });

  it('POST /v1/metering/settle retries transient network/5xx errors (3 attempts, same requestId), skips 4xx, and never throws into caller', async () => {
    let callSeq = 0;
    const server = await LocalEhbpMockServer.start({
      behavior: {
        handle: async () => {
          callSeq += 1;
          return {
            status: 200,
            headers: { [BRIAND_METER_ID_HEADER]: `meter-retry-${callSeq}` },
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'Done!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`,
              'data: [DONE]\n\n',
            ],
          };
        },
      },
    });
    let settlePlan: Array<'network' | 502 | 503 | 400 | 'pass'> = [];
    const seenSettlePayloads: Array<Record<string, unknown>> = [];
    const transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        sessionId: 'sess-retry-1',
        allowLoopbackProxyForTests: true,
        fetch: async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith('/v1/metering/settle')) {
            seenSettlePayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
            const next = settlePlan.shift() ?? 'pass';
            if (next === 'network') throw new TypeError('transient socket reset');
            if (typeof next === 'number') return new Response('err', { status: next });
          }
          return fetch(input, init);
        },
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const provider = new TinfoilEhbpProvider(transport);
    try {
      // 1. Network error -> 503 -> 200 succeeds on attempt 3 with exact same requestId.
      settlePlan = ['network', 503, 'pass'];
      const r1 = await provider.run({ messages: [{ role: 'user', content: 'Hi 1' }] });
      assert.equal(r1.content, 'Done!');
      assert.equal(seenSettlePayloads.length, 3);
      assert.equal(server.observedMeteringSettles.length, 1);
      assert.deepEqual(seenSettlePayloads[0], seenSettlePayloads[1]);
      assert.deepEqual(seenSettlePayloads[1], seenSettlePayloads[2]);
      assert.equal(seenSettlePayloads[0]!.requestId, 'meter-retry-1');

      // 2. All 3 attempts fail with 502: stops after 3 attempts and preserves completed turn without throwing.
      seenSettlePayloads.length = 0;
      server.resetObservations();
      settlePlan = [502, 502, 502, 'pass'];
      const r2 = await provider.run({ messages: [{ role: 'user', content: 'Hi 2' }] });
      assert.equal(r2.content, 'Done!');
      assert.equal(seenSettlePayloads.length, 3);
      assert.equal(server.observedMeteringSettles.length, 0);

      // 3. 4xx response does NOT retry (1 attempt only).
      seenSettlePayloads.length = 0;
      settlePlan = [400, 'pass'];
      const r3 = await provider.run({ messages: [{ role: 'user', content: 'Hi 3' }] });
      assert.equal(r3.content, 'Done!');
      assert.equal(seenSettlePayloads.length, 1);
    } finally {
      await transport.close();
      await server.stop();
    }
  });

  it('Dream writes partial journal on ANY post-mutation error (provider error/post-merge error) and skips journal when zero mutations occurred', async () => {
    let mode: 'provider_error' | 'merge_then_fail' | 'timeout_no_mutation' = 'provider_error';
    let failOnOpPrefix = '';
    const env = await createWorkspaceTestEnv({
      prefix: 'dream-partial-any-err',
      executeBackgroundData: async (_owner, req, opts, fallback) => {
        if (
          failOnOpPrefix &&
          req.operation === 'commit' &&
          typeof req.operationId === 'string' &&
          req.operationId.startsWith(failOnOpPrefix)
        ) {
          throw new InferenceError('DWN timeout during second step', 504, 'TINFOIL_TIMEOUT');
        }
        return fallback(req, opts);
      },
      inference: createStubInference({
        generate: async req => {
          if (mode === 'provider_error') {
            throw new InferenceError('Upstream provider failed', 502, 'TINFOIL_PROVIDER_ERROR');
          }
          if (mode === 'timeout_no_mutation') {
            throw new InferenceError('Timed out', 408, 'INFERENCE_TIMEOUT');
          }
          const payload = JSON.parse(req.prompt) as { activeMemories: Array<{ id: string; content: string }> };
          const dupA = payload.activeMemories.find(m => m.content.includes('espresso'))!;
          const dupB = payload.activeMemories.find(m => m.content.includes('dark roast'))!;
          const target = payload.activeMemories.find(m => m.content.includes('Austin'))!;
          return {
            content: JSON.stringify({
              merges: [
                {
                  keepId: dupA.id,
                  mergeIds: [dupB.id],
                  mergedContent: 'Prefers dark roast espresso.',
                  reason: 'Merged duplicate coffee preferences.',
                },
              ],
              reconciliations: [
                {
                  targetId: target.id,
                  newContent: 'Lives in Denver now.',
                  reason: 'Updated city.',
                },
              ],
            }),
            reasoningDetails: [],
            usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
            finishReason: 'stop',
            model: 'dream-test-model',
          };
        },
      }),
    });
    const nowIso = new Date().toISOString();
    const seed = (opId: string, content: string, extra: Record<string, unknown> = {}) =>
      env.dwn.execute({
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: opId,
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
    try {
      // 1. Pre-mutation timeout (0 mutations): job fails and NO partial dream trace is written.
      await seed('mem-active-only', 'Likes hiking in Oregon.');
      mode = 'timeout_no_mutation';
      env.workspace.start();
      const jobNoMut = env.workspace.memoryDream.runNow(env.owner, 'dream-no-mut-1', 'auto');
      await env.untilJob(jobNoMut.id, 'failed');
      let traces = (await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace' })).records!;
      assert.equal(
        traces.some(row => row.data.kind === 'memory.dream' && row.data.traceId === jobNoMut.id),
        false,
      );

      // 2. Post-expiration provider error: error rethrown (job fails) AND partial dream trace is written with archived action!
      await seed('mem-exp-1', 'Flying to Seattle yesterday.', { expiresAt: '2020-01-01T00:00:00.000Z' });
      mode = 'provider_error';
      const jobProvErr = env.workspace.memoryDream.runNow(env.owner, 'dream-prov-err-1', 'auto');
      await env.untilJob(jobProvErr.id, 'failed');
      traces = (await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace' })).records!;
      const provTrace = traces.find(row => row.data.kind === 'memory.dream' && row.data.traceId === jobProvErr.id);
      assert.ok(provTrace, 'partial dream trace must be written on provider error after archival');
      assert.equal(provTrace.data.status, 'failed');
      assert.equal((provTrace.data.error as { code?: string })?.code, 'TINFOIL_PROVIDER_ERROR');
      assert.equal((provTrace.data.actions as Array<{ type: string; applied: boolean }>).length, 1);
      assert.equal((provTrace.data.actions as Array<{ type: string; applied: boolean }>)[0]!.type, 'archived');

      // 3. Post-merge error (merge succeeds & mutates, subsequent reconciliation write fails): partial trace preserves merged action!
      await seed('mem-dup-a', 'Prefers espresso in the morning.');
      await seed('mem-dup-b', 'Likes dark roast coffee every morning.');
      await seed('mem-city', 'Lives in Austin.');
      mode = 'merge_then_fail';
      const jobMergeFail = env.workspace.memoryDream.runNow(env.owner, 'dream-merge-fail-1', 'auto');
      failOnOpPrefix = `dream:${jobMergeFail.id}:reconcile-`;
      await env.untilJob(jobMergeFail.id, 'failed');
      traces = (await env.dwn.execute({ operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'trace' })).records!;
      const mergeTrace = traces.find(row => row.data.kind === 'memory.dream' && row.data.traceId === jobMergeFail.id);
      assert.ok(mergeTrace, 'partial dream trace must be written after applied merge fails later');
      assert.equal(mergeTrace.data.status, 'failed');
      assert.equal((mergeTrace.data.error as { code?: string })?.code, 'TINFOIL_TIMEOUT');
      assert.equal(
        (mergeTrace.data.actions as Array<{ type: string; applied: boolean }>).some(
          a => a.type === 'merged' && a.applied,
        ),
        true,
      );
    } finally {
      env.workspace.dispose();
      await env.cleanup();
    }
  });
});
