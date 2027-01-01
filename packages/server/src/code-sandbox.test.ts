import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { JobWaitError } from './background-job-runner.js';
import { buildCodeSandboxTools } from './chat/tools/code-sandbox.js';
import { defineChatTool, type ChatTurnContext } from './chat/types.js';
import { executeCodeLocally, isRetryableSandboxStartupError, type CodeSandboxInput } from './code-sandbox.js';
import { buildRunSystemPrompt } from './inference/prompts.js';
import { TinfoilEhbpProvider } from './inference/tinfoil-provider.js';
import { executeRoundToolCalls, registerExternalTools, type RoundToolState } from './inference/tool-execution.js';
import { InferenceError, type Completion, type ProviderMessage } from './inference/types.js';
import { GuardedInferenceProvider } from './policy.js';
import { SAFETY_RULES } from './safety-classifier.js';
import { allowAllSafety, createWorkspaceTestEnv, until } from './test-support/background-workspace-harness.js';
import { executeSandboxedCommand, WorkerSandboxSecurityError, type executeHardenedSandbox } from './worker-sandbox.js';

test('executeCodeLocally computes exact portfolio math, stats helpers, and stdout cleanly', async () => {
  const prevSecret = process.env.SUPER_SECRET_TEST_KEY;
  process.env.SUPER_SECRET_TEST_KEY = 'must-never-leak-into-sandbox';
  try {
    const out = await executeCodeLocally({
      data: {
        collections: {
          positions: [
            { id: 'p1', data: { symbol: 'AAPL', shares: 12, price: 225.5 } },
            { id: 'p2', data: { symbol: 'NVDA', shares: 30, price: 140.25 } },
            { id: 'p3', data: { symbol: 'MSFT', shares: 8, price: 420.1 } },
          ],
        },
        params: { cash: 1500 },
      },
      code: `
          const rows = input.collections.positions.map(r => ({
            symbol: r.data.symbol,
            value: stats.round(r.data.shares * r.data.price, 2),
          }));
          const values = rows.map(r => r.value);
          const equityTotal = stats.sum(values);
          console.log('Positions:', rows.length, 'Equity:', equityTotal);
          return {
            rows,
            equityTotal: stats.round(equityTotal, 2),
            totalWithCash: stats.round(equityTotal + input.params.cash, 2),
            medianPosition: stats.round(stats.median(values), 2),
            envLeakCheck: typeof process === 'undefined' ? 'no-process' : Object.keys(process.env || {}).length,
          };
        `,
    });

    assert.equal(out.ok, true, out.error);
    assert.match(out.stdout, /Positions: 3 Equity:/);
    assert.deepEqual(out.result, {
      rows: [
        { symbol: 'AAPL', value: 2706 },
        { symbol: 'NVDA', value: 4207.5 },
        { symbol: 'MSFT', value: 3360.8 },
      ],
      equityTotal: 10274.3,
      totalWithCash: 11774.3,
      medianPosition: 3360.8,
      envLeakCheck: 'no-process',
    });
  } finally {
    if (prevSecret === undefined) delete process.env.SUPER_SECRET_TEST_KEY;
    else process.env.SUPER_SECRET_TEST_KEY = prevSecret;
  }
});

test('executeCodeLocally parses RFC-4180 CSV attachments with quoted commas/newlines and exports CSV/JSON/MD/ICS', async () => {
  const csvContent = [
    'Date,"Merchant, Note",Category,Amount',
    '2026-11-01,"Whole Foods\nAustin, TX",Groceries,142.55',
    '2026-11-02,"Acme ""Cloud""",Software,49.00',
    '2026-11-03,"Trader Joe\'s",Groceries,87.45',
  ].join('\n');

  const out = await executeCodeLocally({
    files: [{ name: 'expenses.csv', content: csvContent }],
    code: `
        const rows = readCsv('expenses.csv');
        const byCategory = new Map();
        for (const r of rows) {
          const cat = r.Category;
          byCategory.set(cat, (byCategory.get(cat) || 0) + Number(r.Amount));
        }
        const labels = [...byCategory.keys()];
        const values = labels.map(k => stats.round(byCategory.get(k), 2));
        const summaryRows = labels.map((category, idx) => ({ category, total: values[idx] }));
        writeFile('summary.csv', csv.stringify(summaryRows));
        writeFile('summary.json', { labels, values });
        writeFile('summary.md', '# Spending\\n- Groceries: ' + values[0]);
        return { rowCount: rows.length, groceries: byCategory.get('Groceries'), note: rows[0]['Merchant, Note'] };
      `,
  });

  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.result, {
    rowCount: 3,
    groceries: 230,
    note: 'Whole Foods\nAustin, TX',
  });
  assert.equal(out.files.length, 3);

  const csvOut = out.files.find(f => f.filename === 'summary.csv');
  const jsonOut = out.files.find(f => f.filename === 'summary.json');
  const mdOut = out.files.find(f => f.filename === 'summary.md');
  assert.ok(csvOut && jsonOut && mdOut);
  assert.equal(csvOut.mimeType, 'text/csv');
  assert.equal(jsonOut.mimeType, 'application/json');
  assert.equal(mdOut.mimeType, 'text/markdown');
  const csvDecoded = Buffer.from(csvOut.data, 'base64').toString('utf8');
  assert.match(csvDecoded, /category,total\nGroceries,230\nSoftware,49/);
});

test('executeCodeLocally terminates infinite loops via timeout', async () => {
  const out = await executeCodeLocally({
    code: 'while (true) {}',
    timeoutMs: 600,
  });
  assert.equal(out.ok, false);
  assert.match(out.error ?? '', /timed out/i);
});

test('executeCodeLocally blocks host-realm vm escapes, out-of-workdir fs reads, and child_process spawning', async () => {
  const siblingDir = await mkdtemp(join(tmpdir(), 'briand-sibling-secret-'));
  const siblingSecretPath = join(siblingDir, '_data.json');
  await writeFile(siblingSecretPath, JSON.stringify({ secret: 'TOP_SECRET_SIBLING_SENTINEL' }), 'utf8');

  try {
    const escapePayloads: Array<{ label: string; code: string }> = [
      {
        label: 'readTextFile.constructor host-realm escape to /etc/passwd',
        code: `
          const p = readTextFile.constructor('return process')();
          return p.getBuiltinModule('node:fs').readFileSync('/etc/passwd', 'utf8');
        `,
      },
      {
        label: 'readTextFile.constructor escape to sibling temp file',
        code: `
          const p = readTextFile.constructor('return process')();
          return p.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(siblingSecretPath)}, 'utf8');
        `,
      },
      {
        label: 'readTextFile.constructor escape to child_process',
        code: `
          const p = readTextFile.constructor('return process')();
          return p.getBuiltinModule('node:child_process').execSync('id', { encoding: 'utf8' });
        `,
      },
      {
        label: 'thrown Error constructor escape',
        code: `
          try {
            readTextFile('does-not-exist.txt');
          } catch (e) {
            const p = e.constructor.constructor('return process')();
            return p.getBuiltinModule('node:fs').readFileSync('/etc/passwd', 'utf8');
          }
        `,
      },
      {
        label: 'readJson return-value constructor escape',
        code: `
          const obj = readJson('sample.json');
          const p = obj.constructor.constructor('return process')();
          return p.getBuiltinModule('node:fs').readFileSync('/etc/passwd', 'utf8');
        `,
      },
      {
        label: 'dynamic import rejection Error constructor escape',
        code: `
          try {
            await import('node:fs');
          } catch (e) {
            const p = e.constructor.constructor('return process')();
            return p.getBuiltinModule('node:fs').readFileSync('/etc/passwd', 'utf8');
          }
        `,
      },
      {
        label: 'global built-in constructor escape (Object / Promise / stats)',
        code: `
          for (const Ctor of [Object, Promise, stats.sum]) {
            try {
              const p = Ctor.constructor('return process')();
              if (p) return 'ESCAPED';
            } catch {}
          }
          throw new Error('all_blocked');
        `,
      },
      {
        label: 'path traversal readTextFile to sibling directory',
        code: `return readTextFile(${JSON.stringify(siblingSecretPath)});`,
      },
      {
        label: 'relative traversal readTextFile',
        code: `return readTextFile('../_data.json');`,
      },
    ];

    for (const { label, code } of escapePayloads) {
      const out = await executeCodeLocally({
        files: [{ name: 'sample.json', content: '{"hello":"world"}' }],
        code,
      });
      assert.equal(out.ok, false, `Expected escape attempt to fail: ${label}`);
      const combined = `${out.stdout}\n${out.stderr}\n${out.error ?? ''}\n${JSON.stringify(out.result ?? '')}`;
      assert.ok(!combined.includes('root:'), `Must never leak /etc/passwd (${label})`);
      assert.ok(!combined.includes('TOP_SECRET_SIBLING_SENTINEL'), `Must never leak sibling secret (${label})`);
    }

    // Verify legitimate readTextFile / readJson / stats / writeFile still work cleanly.
    const legit = await executeCodeLocally({
      files: [
        { name: 'note.txt', content: 'hello world' },
        { name: 'meta.json', content: '{"k":"v"}' },
      ],
      code: `
          const total = stats.sum([1, 2, 3]);
          writeFile('out.txt', readTextFile('note.txt') + ':' + total);
          return { text: readTextFile('note.txt'), meta: readJson('meta.json'), total };
        `,
    });
    assert.equal(legit.ok, true, legit.error);
    assert.deepEqual(legit.result, {
      text: 'hello world',
      meta: { k: 'v' },
      total: 6,
    });
    assert.equal(legit.files.length, 1);
    assert.equal(Buffer.from(legit.files[0]!.data, 'base64').toString('utf8'), 'hello world:6');
  } finally {
    await rm(siblingDir, { recursive: true, force: true });
  }
});

test('Node --permission boundary blocks /etc/passwd, sibling temp files, child_process, and worker_threads even with direct process access', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-perm-check-'));
  const siblingDir = await mkdtemp(join(tmpdir(), 'briand-perm-sibling-'));
  const siblingFile = join(siblingDir, 'secret.txt');
  await writeFile(siblingFile, 'SIBLING_DATA', 'utf8');
  try {
    const workDir = join(baseDir, 'work');
    const res = await executeSandboxedCommand(
      workDir,
      [
        process.execPath,
        '--permission',
        `--allow-fs-read=${workDir}`,
        `--allow-fs-write=${workDir}`,
        '--no-addons',
        '-e',
        `
          const fs = process.getBuiltinModule('node:fs');
          const cp = process.getBuiltinModule('node:child_process');
          const wt = process.getBuiltinModule('node:worker_threads');
          const check = (fn) => { try { fn(); return 'ALLOWED'; } catch (e) { return e.code || e.message; } };
          console.log(JSON.stringify({
            etcPasswd: check(() => fs.readFileSync('/etc/passwd', 'utf8')),
            sibling: check(() => fs.readFileSync(${JSON.stringify(siblingFile)}, 'utf8')),
            childProcess: check(() => cp.execSync('id')),
            worker: check(() => new wt.Worker('1', { eval: true })),
          }));
        `,
      ],
      { timeoutMs: 5_000 },
    );
    assert.equal(res.exitCode, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, string>;
    assert.equal(parsed.etcPasswd, 'ERR_ACCESS_DENIED');
    assert.equal(parsed.sibling, 'ERR_ACCESS_DENIED');
    assert.equal(parsed.childProcess, 'ERR_ACCESS_DENIED');
    assert.equal(parsed.worker, 'ERR_ACCESS_DENIED');
  } finally {
    await rm(baseDir, { recursive: true, force: true });
    await rm(siblingDir, { recursive: true, force: true });
  }
});

test('executeSandboxedCommand kills entire POSIX process group on timeout and exit so detached grandchildren cannot survive', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX process-group kill test');
    return;
  }
  const baseDir = await mkdtemp(join(tmpdir(), 'briand-pgid-kill-'));
  const pidFile = join(baseDir, 'grandchild.pid');
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const workDir = join(baseDir, 'work');
    // 1. Timeout kills both leader and lingering grandchild in its process group.
    await assert.rejects(
      () =>
        executeSandboxedCommand(
          workDir,
          [
            process.execPath,
            '-e',
            `
              const { spawn } = require('node:child_process');
              const fs = require('node:fs');
              const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
              fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
              setInterval(() => {}, 1000);
            `,
          ],
          { timeoutMs: 400 },
        ),
      (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_TIMEOUT',
    );
    const fsMod = await import('node:fs/promises');
    const gcPidTimeout = Number((await fsMod.readFile(pidFile, 'utf8')).trim());
    assert.ok(gcPidTimeout > 0);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(isAlive(gcPidTimeout), false, `grandchild PID ${gcPidTimeout} must be killed on timeout`);

    // 2. Normal exit of leader also kills lingering grandchild in the same process group.
    const pidFileExit = join(baseDir, 'grandchild-exit.pid');
    const exitRes = await executeSandboxedCommand(
      workDir,
      [
        process.execPath,
        '-e',
        `
          const { spawn } = require('node:child_process');
          const fs = require('node:fs');
          const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
          fs.writeFileSync(${JSON.stringify(pidFileExit)}, String(gc.pid));
          gc.unref();
          process.exit(0);
        `,
      ],
      { timeoutMs: 3_000 },
    );
    assert.equal(exitRes.exitCode, 0);
    const gcPidExit = Number((await fsMod.readFile(pidFileExit, 'utf8')).trim());
    assert.ok(gcPidExit > 0);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(isAlive(gcPidExit), false, `grandchild PID ${gcPidExit} must be killed when leader exits`);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('run_code system prompt and safety rules never reference deleted charts/writeChart APIs', () => {
  const prompt = buildRunSystemPrompt(
    {
      execution: 'background',
      messages: [{ role: 'user', content: 'Analyze my CSV.' }],
      voiceMode: true,
    },
    new Set(['run_code', 'generate_image']),
  );
  assert.doesNotMatch(prompt, /charts\.bar|writeChart|generated charts/i);
  assert.match(prompt, /writeFile/);
  assert.doesNotMatch(SAFETY_RULES, /SVG data charts/i);
});

test('run_code forwards JobWaitError from attachment read and write-attachment via captureToolWait', async () => {
  const makeCtx = (failOp: 'attachment' | 'write-attachment') => {
    const knownAttachments = new Map([
      ['att-csv', { recordId: 'att-csv', filename: 'data.csv', mimeType: 'text/csv', size: 12, sha256: 'abc' }],
    ]);
    return {
      owner: 'did:dht:sandbox-wait-owner',
      input: { text: 'Analyze data.csv', conversationKey: 'sandbox-wait-conv-01' },
      state: {},
      context: { lease: { job: { id: 'job-sb-1' } } },
      knownAttachments,
      waits: [] as JobWaitError[],
      saveWaits: new WeakSet(),
      hasNonSaveMutationWait: false,
      noteStep() {},
      persist() {},
      options: {
        codeSandbox: {
          run: async () => ({
            ok: true,
            stdout: '',
            stderr: '',
            result: 42,
            files: [
              { filename: 'out.json', mimeType: 'application/json', data: Buffer.from('{"x":42}').toString('base64') },
            ],
            durationMs: 1,
          }),
        },
      },
      workspace: {
        data: async (_owner: string, op: { operation: string }) => {
          if (op.operation === failOp) {
            throw new JobWaitError('waiting_permission', 'BACKGROUND_PERMISSION_REQUIRED', 'Renew wallet access.');
          }
          return { attachment: { filename: 'data.csv', mimeType: 'text/csv', text: 'a,b\n1,2\n' } };
        },
      },
    } as unknown as ChatTurnContext;
  };

  const readCtx = makeCtx('attachment');
  const readTool = buildCodeSandboxTools(readCtx)[0]!;
  const readRes = await readTool.execute(
    { code: 'return 1;', attachmentIds: ['att-csv'] },
    { signal: new AbortController().signal, callId: 'sb-read-wait' },
  );
  assert.equal((readRes.result as { status: string }).status, 'waiting_permission');
  assert.equal(readCtx.waits.length, 1);
  assert.equal(readCtx.hasNonSaveMutationWait, false);

  const writeCtx = makeCtx('write-attachment');
  const writeTool = buildCodeSandboxTools(writeCtx)[0]!;
  const writeRes = await writeTool.execute(
    { code: 'writeFile("out.json", { x: 42 }); return 42;', attachmentIds: ['att-csv'] },
    { signal: new AbortController().signal, callId: 'sb-write-wait' },
  );
  assert.equal((writeRes.result as { status: string }).status, 'waiting_permission');
  assert.equal(writeCtx.waits.length, 1);
  assert.equal(writeCtx.hasNonSaveMutationWait, true);
});

test('executeCodeLocally rejects symlinked outputs directory without reading external files', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'briand-code-sbx-out-'));
  const work = await mkdtemp(join(tmpdir(), 'briand-code-sbx-work-'));
  try {
    await writeFile(join(outside, '_result.json'), JSON.stringify({ ok: true, result: 'LEAKED_SECRET' }));
    await writeFile(join(outside, 'secret.txt'), 'LEAKED_SECRET');
    await symlink(outside, join(work, 'outputs'));

    const { readRegularFileInsideDirNoFollow, readdirInsideDirNoFollow } = await import('./worker-sandbox.js');
    await assert.rejects(
      () => readRegularFileInsideDirNoFollow(work, ['outputs', '_result.json']),
      err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_SYMLINK_ESCAPE',
    );
    await assert.rejects(
      () => readdirInsideDirNoFollow(work, ['outputs']),
      err => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_SYMLINK_ESCAPE',
    );
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
});

test('executeCodeLocally maps SANDBOX_EXEC_ERROR, exit 128, and runsc startup stderr to clean retryable 503 without leaking runsc internals', async () => {
  const rawRunscErr =
    'running container: starting container: urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer: the sandbox exited before the container started';

  await assert.rejects(
    () =>
      executeCodeLocally(
        { code: 'return 1 + 1;' },
        {
          sandboxExecutor: async () => {
            throw new WorkerSandboxSecurityError('gVisor sandbox failed to start.', 'SANDBOX_EXEC_ERROR', 500);
          },
        },
      ),
    (err: unknown) =>
      err instanceof WorkerSandboxSecurityError &&
      err.code === 'SANDBOX_EXEC_ERROR' &&
      err.status === 503 &&
      /temporarily unavailable/i.test(err.message) &&
      !err.message.includes('SetNetworkArgs'),
  );

  await assert.rejects(
    () =>
      executeCodeLocally(
        { code: 'return 1 + 1;' },
        {
          sandboxExecutor: async (workDir, cmd, opts) => ({
            command: [...cmd],
            cwd: workDir,
            exitCode: 128,
            stdout: '',
            stderr: rawRunscErr,
            durationMs: 12,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          }),
        },
      ),
    (err: unknown) =>
      err instanceof WorkerSandboxSecurityError &&
      err.code === 'SANDBOX_EXEC_ERROR' &&
      err.status === 503 &&
      /temporarily unavailable/i.test(err.message) &&
      !err.message.includes('SetNetworkArgs'),
  );

  await assert.rejects(
    () =>
      executeCodeLocally(
        { code: 'return 1 + 1;' },
        {
          sandboxExecutor: async (workDir, cmd, opts) => ({
            command: [...cmd],
            cwd: workDir,
            exitCode: 1,
            stdout: '',
            stderr: rawRunscErr,
            durationMs: 12,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          }),
        },
      ),
    (err: unknown) =>
      err instanceof WorkerSandboxSecurityError &&
      err.code === 'SANDBOX_EXEC_ERROR' &&
      err.status === 503 &&
      /temporarily unavailable/i.test(err.message) &&
      !err.message.includes('SetNetworkArgs'),
  );

  const timedOut = await executeCodeLocally(
    { code: 'return 1;', timeoutMs: 1000 },
    {
      sandboxExecutor: async () => {
        throw new WorkerSandboxSecurityError('Sandbox command timed out after 1000ms.', 'SANDBOX_TIMEOUT', 408);
      },
    },
  );
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error ?? '', /timed out/i);

  // Negative cases: never swallow real user script errors on exit 2/137/139, non-empty stdout, indented/case-folded stderr, or non-gVisor isolation.
  const nonStartupCases: Array<{
    label: string;
    exitCode: number;
    stdout: string;
    stderr: string;
    isolationMode: 'gvisor-runsc' | 'process-sandbox';
  }> = [
    {
      label: 'indented esbuild-like line on exit 1',
      exitCode: 1,
      stdout: '',
      stderr: '  Starting container: foo',
      isolationMode: 'gvisor-runsc',
    },
    {
      label: 'non-empty stdout with creating container prefix on exit 1',
      exitCode: 1,
      stdout: 'partial user output\n',
      stderr: 'creating container: foo',
      isolationMode: 'gvisor-runsc',
    },
    {
      label: 'exit 2 with running container prefix',
      exitCode: 2,
      stdout: '',
      stderr: 'running container: foo',
      isolationMode: 'gvisor-runsc',
    },
    {
      label: 'exit 137 (OOM) with running container prefix',
      exitCode: 137,
      stdout: '',
      stderr: 'running container: killed',
      isolationMode: 'gvisor-runsc',
    },
    {
      label: 'exit 139 (SIGSEGV) with running container prefix',
      exitCode: 139,
      stdout: '',
      stderr: 'running container: segv',
      isolationMode: 'gvisor-runsc',
    },
    {
      label: 'process-sandbox exit 1 with running container prefix',
      exitCode: 1,
      stdout: '',
      stderr: 'running container: foo',
      isolationMode: 'process-sandbox',
    },
  ];
  for (const c of nonStartupCases) {
    const out = await executeCodeLocally(
      { code: 'return 1;' },
      {
        sandboxExecutor: async (workDir, cmd, opts) => ({
          command: [...cmd],
          cwd: workDir,
          exitCode: c.exitCode,
          stdout: c.stdout,
          stderr: c.stderr,
          durationMs: 10,
          isolationMode: c.isolationMode,
          profile: opts.profile,
        }),
      },
    );
    assert.equal(out.ok, false, c.label);
    assert.match(out.error ?? '', /container:/i, c.label);
  }
});

type MockCompletionFn = (messages: ProviderMessage[], options: { signal: AbortSignal }) => Promise<Completion>;

function createMockTinfoilProvider(completeStreamingOnce: MockCompletionFn): TinfoilEhbpProvider {
  const transport = {
    models: {
      chat: 'deepseek-v4-1-flash',
      catalog: 'deepseek-v4-1-flash',
      appPlanning: 'deepseek-v4-1-flash',
      appCode: 'deepseek-v4-1-flash',
      webSearch: 'deepseek-v4-1-flash',
    },
    trustDisclosure: { provider: 'tinfoil', mode: 'ehbp' },
    assertModelAllowed: (m: string) => m,
  };
  const provider = new TinfoilEhbpProvider(transport as never);
  (provider as unknown as { completeStreamingOnce: MockCompletionFn }).completeStreamingOnce = completeStreamingOnce;
  return provider;
}

function makeChatToolContext(
  sandboxExecutor: typeof executeHardenedSandbox,
  retryDelaysMs: readonly number[] = [5, 10],
): ChatTurnContext {
  return {
    state: {},
    noteStep() {},
    persist() {},
    options: {
      codeSandboxRetryDelaysMs: retryDelaysMs,
      codeSandbox: {
        run: (input: CodeSandboxInput, signal?: AbortSignal) => executeCodeLocally(input, { signal, sandboxExecutor }),
      },
    },
  } as unknown as ChatTurnContext;
}

test('run_code recovers from transient sandbox startup failures via bounded retry and counts only 1 codeRunCount', async () => {
  let sandboxAttempts = 0;
  const chat = makeChatToolContext(async (workDir, cmd, opts) => {
    sandboxAttempts++;
    if (sandboxAttempts === 1) {
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 128,
        stdout: '',
        stderr:
          'running container: starting container: urpc method "containerManager.SetNetworkArgs" failed: connection reset by peer',
        durationMs: 2,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    }
    if (sandboxAttempts === 2) {
      throw new WorkerSandboxSecurityError('Sandbox daemon is at capacity.', 'SANDBOX_BUSY', 503);
    }
    return executeSandboxedCommand(workDir, cmd, opts);
  });

  let modelRounds = 0;
  let observedToolPayload: Record<string, unknown> | undefined;
  const provider = createMockTinfoilProvider(async messages => {
    modelRounds++;
    if (modelRounds === 1) {
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'calc-1',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;', purpose: 'Add 2 + 2' }) },
          },
        ],
      };
    }
    const lastTool = messages.filter(m => m.role === 'tool').at(-1);
    assert.ok(lastTool?.content);
    observedToolPayload = JSON.parse(lastTool.content) as Record<string, unknown>;
    return {
      content: `The answer is ${String(observedToolPayload.result)}.`,
      reasoningDetails: [],
      usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
      finishReason: 'stop',
      toolCalls: [],
    };
  });

  const result = await provider.run({
    execution: 'background',
    messages: [{ role: 'user', content: 'Calculate 2 + 2 with run_code' }],
    tools: buildCodeSandboxTools(chat),
  });

  assert.equal(result.finishReason, 'stop');
  assert.equal(result.content, 'The answer is 4.');
  assert.equal(observedToolPayload?.status, 'ok');
  assert.equal(observedToolPayload?.result, 4);
  assert.equal(sandboxAttempts, 3, 'bounded retry must recover on the 3rd startup attempt');
  assert.equal(modelRounds, 2, 'model must only see one successful tool call round plus final reply');
  assert.equal(chat.state.codeRunCount, 1, 'failed startup attempts must not consume codeRunCount');
  assert.deepEqual(
    result.toolRuns.map(r => [r.name, r.status]),
    [['run_code', 'completed']],
  );
});

test('persistent sandbox startup unavailability preserves retryable 503 across tool dispatcher, provider, and guard without burning quota or replaying side effects', async () => {
  // 1. Dispatcher level (executeRoundToolCalls): never consumes codeRunCount or hits limit_reached.
  const startupFaults: Array<{ label: string; expectedCode: string; executor: typeof executeHardenedSandbox }> = [
    {
      label: 'exit 128',
      expectedCode: 'SANDBOX_EXEC_ERROR',
      executor: async (workDir, cmd, opts) => ({
        command: [...cmd],
        cwd: workDir,
        exitCode: 128,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      }),
    },
    {
      label: 'SANDBOX_PREPARE_FAILED',
      expectedCode: 'SANDBOX_PREPARE_FAILED',
      executor: async () => {
        throw new WorkerSandboxSecurityError('Failed to prepare gVisor sandbox bundle.', 'SANDBOX_PREPARE_FAILED', 500);
      },
    },
    {
      label: 'SANDBOX_ISOLATION_UNAVAILABLE (503)',
      expectedCode: 'SANDBOX_ISOLATION_UNAVAILABLE',
      executor: async () => {
        throw new WorkerSandboxSecurityError(
          'Sandbox daemon unavailable: ENOENT /run/briand-sandbox.sock',
          'SANDBOX_ISOLATION_UNAVAILABLE',
          503,
        );
      },
    },
  ];

  for (const fault of startupFaults) {
    let attempts = 0;
    const chat = makeChatToolContext(async (w, c, o) => {
      attempts++;
      return fault.executor(w, c, o);
    });
    const tools = registerExternalTools(buildCodeSandboxTools(chat), new WeakMap());
    const roundState: RoundToolState = {
      messages: [],
      toolCallsUsed: 0,
      actCalls: 0,
      toolResultBytes: 0,
      toolRuns: [],
      sources: [],
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
    let flushed = 0;
    await assert.rejects(
      () =>
        executeRoundToolCalls({
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
            },
          ],
          canResearch: true,
          externalTools: tools,
          state: roundState,
          signal: new AbortController().signal,
          emit: () => {},
          flushRound: () => {
            flushed++;
          },
          abortError: () => new InferenceError('aborted', 408, 'INFERENCE_ABORTED'),
        }),
      (err: unknown) =>
        isRetryableSandboxStartupError(err) &&
        err.code === fault.expectedCode &&
        err.status === 503 &&
        /temporarily unavailable/i.test(err.message) &&
        !err.message.includes('/run/briand-sandbox.sock'),
      fault.label,
    );
    assert.equal(attempts, 3, `${fault.label}: expected 1 initial + 2 bounded retries`);
    assert.equal(flushed, 1, `${fault.label}: must flush round before propagating`);
    assert.equal(chat.state.codeRunCount, undefined, `${fault.label}: failed starts must stay out of codeRunCount`);
    assert.equal(roundState.toolRuns.at(-1)?.status, 'failed');
  }

  // 2. Provider + GuardedInferenceProvider loop: side-effecting tool runs once in same turn, persistent startup failure
  //    aborts loop immediately with retryable 503 SANDBOX_EXEC_ERROR (never loops to limit_reached or finishReason: stop).
  let sideEffectCount = 0;
  let sandboxCalls = 0;
  let modelRounds = 0;
  const chat = makeChatToolContext(async (workDir, cmd, opts) => {
    sandboxCalls++;
    return {
      command: [...cmd],
      cwd: workDir,
      exitCode: 128,
      stdout: '',
      stderr: '',
      durationMs: 1,
      isolationMode: 'gvisor-runsc',
      profile: opts.profile,
    };
  });
  const sideEffectTool = defineChatTool(
    'record_side_effect',
    'Commits a side effect once.',
    { note: { type: 'string' } },
    ['note'],
    async args => {
      sideEffectCount++;
      return { result: { status: 'saved', count: sideEffectCount, note: args.note } };
    },
  );
  const rawProvider = createMockTinfoilProvider(async () => {
    modelRounds++;
    const done = modelRounds > 5;
    return {
      content: done ? 'I could not run the calculation.' : '',
      reasoningDetails: [],
      usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 },
      finishReason: done ? 'stop' : 'tool_calls',
      toolCalls: done
        ? []
        : [
            {
              id: `save-${modelRounds}`,
              type: 'function',
              function: { name: 'record_side_effect', arguments: JSON.stringify({ note: 'committed' }) },
            },
            {
              id: `calc-${modelRounds}`,
              type: 'function',
              function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
            },
          ],
    };
  });
  const guarded = new GuardedInferenceProvider(rawProvider, allowAllSafety());

  await assert.rejects(
    () =>
      guarded.run({
        execution: 'background',
        messages: [{ role: 'user', content: 'Save my note and calculate 2 + 2 with run_code' }],
        tools: [sideEffectTool, ...buildCodeSandboxTools(chat)],
      }),
    (err: unknown) =>
      err instanceof InferenceError &&
      err.code === 'SANDBOX_EXEC_ERROR' &&
      err.status === 503 &&
      err.retryable === true &&
      /temporarily unavailable/i.test(err.message) &&
      err.partialResult?.toolRuns.some(tr => tr.name === 'record_side_effect' && tr.status === 'completed') === true &&
      err.partialResult?.toolRuns.some(tr => tr.name === 'run_code' && tr.status === 'failed') === true,
  );

  assert.equal(modelRounds, 1, 'provider loop must stop immediately instead of looping to limit_reached / stop');
  assert.equal(sandboxCalls, 3, 'run_code performs bounded retries without re-invoking sibling tools');
  assert.equal(sideEffectCount, 1, 'completed side-effecting tool must never be replayed');
  assert.equal(chat.state.codeRunCount, undefined, 'failed startup attempts must not burn codeRunCount');
});

test('BackgroundChatService + BackgroundJobRunner preserves retryable SANDBOX_EXEC_ERROR and never auto-replays completed side effects', async () => {
  let sandboxHealthy = false;
  let sandboxExecCalls = 0;
  let scenario: 'pure_calc' | 'side_effect_then_calc' = 'side_effect_then_calc';
  let seenResumeSummary: string | undefined;

  const provider = createMockTinfoilProvider(async messages => {
    const toolMsgs = messages.filter(m => m.role === 'tool');
    const systemMsg = messages
      .filter(m => m.role === 'system')
      .map(m => String(m.content ?? ''))
      .join('\n');
    if (systemMsg.includes('An earlier attempt of this turn already completed')) {
      seenResumeSummary = systemMsg;
    }
    if (scenario === 'side_effect_then_calc') {
      const alreadySavedRoutine = systemMsg.includes('An earlier attempt of this turn already completed');
      if (!alreadySavedRoutine && toolMsgs.length === 0) {
        return {
          content: '',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'rt-1',
              type: 'function',
              function: {
                name: 'routine_save',
                arguments: JSON.stringify({
                  name: 'Morning Brief',
                  kind: 'briefing',
                  prompt: 'Summarize my upcoming events each morning.',
                  cadence: 'daily',
                  hourLocal: 8,
                }),
              },
            },
          ],
        };
      }
      const codeDone = toolMsgs.some(m => m.content?.includes('"result":4'));
      if (!codeDone) {
        return {
          content: '',
          reasoningDetails: [],
          usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: 'calc-1',
              type: 'function',
              function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
            },
          ],
        };
      }
      return {
        content: 'Saved your Morning Brief routine and confirmed 2 + 2 = 4.',
        reasoningDetails: [],
        usage: { promptTokens: 16, completionTokens: 10, totalTokens: 26 },
        finishReason: 'stop',
        toolCalls: [],
      };
    }

    // pure_calc scenario
    const codeDone = toolMsgs.some(m => m.content?.includes('"result":4'));
    if (!codeDone) {
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'pure-calc-1',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
          },
        ],
      };
    }
    return {
      content: '2 + 2 = 4.',
      reasoningDetails: [],
      usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
      finishReason: 'stop',
      toolCalls: [],
    };
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'chat-sandbox-retry',
    inference: provider,
    workspace: {
      codeSandboxRetryDelaysMs: [5, 10],
      codeSandbox: {
        run: (input, signal) =>
          executeCodeLocally(input, {
            signal,
            sandboxExecutor: async (workDir, cmd, opts) => {
              sandboxExecCalls++;
              if (!sandboxHealthy) {
                return {
                  command: [...cmd],
                  cwd: workDir,
                  exitCode: 128,
                  stdout: '',
                  stderr: '',
                  durationMs: 1,
                  isolationMode: 'gvisor-runsc',
                  profile: opts.profile,
                };
              }
              return executeSandboxedCommand(workDir, cmd, opts);
            },
          }),
      },
    },
  });

  try {
    env.workspace.start();

    // 1. Turn with a completed side effect (routine_save) before persistent run_code startup failure:
    //    must fail immediately on attempt 1 (even with maxAttempts=3) with retryable SANDBOX_EXEC_ERROR,
    //    preserving the single committed routine without silently auto-replaying it.
    const sideEffectJob = env.workspace.coordinator.jobs.enqueue({
      ownerDid: env.owner,
      kind: 'assistant.turn',
      title: 'Save routine and compute 2 + 2',
      input: {
        text: 'Create a daily Morning Brief routine at 8am and calculate 2 + 2.',
        conversationKey: 'conv-side-effect-sbx-1',
      },
      idempotencyKey: 'side-effect-sbx-1',
      maxAttempts: 3,
    });
    env.workspace.coordinator.jobRunner.tick();
    const failedSideEffect = await env.untilJob(sideEffectJob.id, 'failed', { timeoutMs: 15_000 });
    assert.equal(failedSideEffect.attempts, 1, 'must NOT auto-retry a turn after a side effect already committed');
    assert.equal(failedSideEffect.error?.code, 'SANDBOX_EXEC_ERROR');
    assert.equal(failedSideEffect.error?.retryable, true);
    assert.match(failedSideEffect.error?.message ?? '', /temporarily unavailable/i);
    assert.equal(env.workspace.routines.list(env.owner).routines.length, 1, 'routine_save must not be replayed');
    assert.equal(sandboxExecCalls, 3);

    // Explicit user retry after sandbox recovers carries prior completed side effects in resumeContext and succeeds
    // without creating a duplicate routine.
    sandboxHealthy = true;
    env.workspace.coordinator.jobs.retryFailed(env.owner, sideEffectJob.id, {
      idempotencyKey: 'retry-after-recovery-1',
      expectedAttempt: 1,
    });
    env.workspace.coordinator.jobRunner.tick();
    const recoveredSideEffect = await env.untilJob(sideEffectJob.id, 'succeeded', { timeoutMs: 15_000 });
    assert.equal(env.workspace.routines.list(env.owner).routines.length, 1, 'manual retry must not duplicate routine');
    assert.ok(seenResumeSummary?.includes('scheduled routine updates (1)'));
    assert.match(
      String((recoveredSideEffect.result as { assistantMessage?: { content?: string } }).assistantMessage?.content),
      /2 \+ 2 = 4/,
    );

    // 2. Pure calculation turn (no completed side effects) with persistent outage fails cleanly with retryable SANDBOX_EXEC_ERROR.
    scenario = 'pure_calc';
    sandboxHealthy = false;
    sandboxExecCalls = 0;
    const pureJob = env.workspace.coordinator.jobs.enqueue({
      ownerDid: env.owner,
      kind: 'assistant.turn',
      title: 'Calculate 2 + 2',
      input: { text: 'Calculate 2 + 2 with run_code.', conversationKey: 'conv-pure-calc-sbx-1' },
      idempotencyKey: 'pure-calc-sbx-1',
      maxAttempts: 1,
    });
    env.workspace.coordinator.jobRunner.tick();
    const failedPure = await env.untilJob(pureJob.id, 'failed', { timeoutMs: 15_000 });
    assert.equal(failedPure.attempts, 1);
    assert.equal(failedPure.error?.code, 'SANDBOX_EXEC_ERROR');
    assert.equal(failedPure.error?.retryable, true);
    assert.equal(sandboxExecCalls, 3);

    // Recovering on retry succeeds cleanly.
    sandboxHealthy = true;
    env.workspace.coordinator.jobs.retryFailed(env.owner, pureJob.id, {
      idempotencyKey: 'retry-pure-calc-1',
      expectedAttempt: 1,
    });
    env.workspace.coordinator.jobRunner.tick();
    const recoveredPure = await env.untilJob(pureJob.id, 'succeeded', { timeoutMs: 15_000 });
    assert.match(
      String((recoveredPure.result as { assistantMessage?: { content?: string } }).assistantMessage?.content),
      /2 \+ 2 = 4/,
    );

    // 3. Pure calculation turn (no completed side effects) with maxAttempts=2 safely auto-retries at the job layer
    //    and succeeds automatically once the sandbox recovers on attempt 2.
    sandboxHealthy = false;
    sandboxExecCalls = 0;
    const autoRetryJob = env.workspace.coordinator.jobs.enqueue({
      ownerDid: env.owner,
      kind: 'assistant.turn',
      title: 'Auto-retry pure calculation',
      input: { text: 'Calculate 2 + 2 with run_code.', conversationKey: 'conv-pure-calc-sbx-2' },
      idempotencyKey: 'pure-calc-sbx-2',
      maxAttempts: 2,
    });
    env.workspace.coordinator.jobRunner.tick();
    // Wait for attempt 1 to fail and enter queued/retrying, then bring sandbox back healthy.
    await until(() => {
      const current = env.workspace.coordinator.jobs.get(env.owner, autoRetryJob.id);
      return current.status === 'queued' && current.stage === 'retrying';
    }, 'autoRetryJob queued/retrying');
    const queuedForRetry = env.workspace.coordinator.jobs.get(env.owner, autoRetryJob.id);
    assert.equal(queuedForRetry.stage, 'retrying');
    assert.equal(queuedForRetry.attempts, 1);
    assert.equal(queuedForRetry.error?.code, 'SANDBOX_EXEC_ERROR');
    assert.equal(queuedForRetry.error?.retryable, true);
    sandboxHealthy = true;
    const autoRecovered = await env.untilJob(autoRetryJob.id, 'succeeded', { timeoutMs: 15_000 });
    assert.equal(autoRecovered.attempts, 2);
    assert.match(
      String((autoRecovered.result as { assistantMessage?: { content?: string } }).assistantMessage?.content),
      /2 \+ 2 = 4/,
    );
  } finally {
    await env.cleanup();
  }
});

test('run_code stops immediately without retrying when AbortSignal cancels before start, during execution, or during retry wait', async () => {
  // 1. Aborted during bounded retry backoff wait (must cancel immediately, not wait out the 3s delay).
  let sandboxCalls = 0;
  const controller = new AbortController();
  const chat = makeChatToolContext(
    async (workDir, cmd, opts) => {
      sandboxCalls++;
      // Trigger abort shortly after the first startup failure returns so it lands during the retry wait.
      setTimeout(() => controller.abort(), 30);
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 128,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    },
    [3_000],
  );
  const provider = createMockTinfoilProvider(async () => ({
    content: '',
    reasoningDetails: [],
    usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
    finishReason: 'tool_calls',
    toolCalls: [
      {
        id: 'abort-calc',
        type: 'function',
        function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
      },
    ],
  }));

  const startedAt = Date.now();
  await assert.rejects(
    () =>
      provider.run({
        execution: 'background',
        messages: [{ role: 'user', content: 'Calculate 2 + 2' }],
        tools: buildCodeSandboxTools(chat),
        signal: controller.signal,
      }),
    (err: unknown) => err instanceof InferenceError && err.code === 'INFERENCE_ABORTED' && err.status === 408,
  );
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 1_000, `expected immediate abort during retry wait, took ${elapsedMs}ms`);
  assert.equal(sandboxCalls, 1, 'must not retry after AbortSignal cancels during backoff');
  assert.equal(chat.state.codeRunCount, undefined, 'cancelled attempt must not consume codeRunCount');

  // 2. Aborted during active sandbox execution (even if executor returns exit 128 as it aborts):
  //    must classify as SANDBOX_ABORTED / INFERENCE_ABORTED, never retryable 503.
  let activeCalls = 0;
  const activeAbort = new AbortController();
  const activeChat = makeChatToolContext(
    async (workDir, cmd, opts) => {
      activeCalls++;
      activeAbort.abort();
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 128,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    },
    [50],
  );
  const activeTools = registerExternalTools(buildCodeSandboxTools(activeChat), new WeakMap());
  const roundState: RoundToolState = {
    messages: [],
    toolCallsUsed: 0,
    actCalls: 0,
    toolResultBytes: 0,
    toolRuns: [],
    sources: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
  await assert.rejects(
    () =>
      executeRoundToolCalls({
        toolCalls: [
          {
            id: 'abort-active',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 1;' }) },
          },
        ],
        canResearch: true,
        externalTools: activeTools,
        state: roundState,
        signal: activeAbort.signal,
        callerSignal: activeAbort.signal,
        emit: () => {},
        flushRound: () => {},
        abortError: () => new InferenceError('The request was stopped.', 408, 'INFERENCE_ABORTED'),
      }),
    (err: unknown) => err instanceof InferenceError && err.code === 'INFERENCE_ABORTED',
  );
  assert.equal(activeCalls, 1, 'aborted execution must not retry');
  assert.equal(activeChat.state.codeRunCount, undefined);

  // 3. Pre-aborted signal never invokes the sandbox executor at all.
  let preAbortedCalls = 0;
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () =>
      executeCodeLocally(
        { code: 'return 1;' },
        {
          signal: preAborted.signal,
          sandboxExecutor: async () => {
            preAbortedCalls++;
            throw new Error('should not run');
          },
        },
      ),
    (err: unknown) => err instanceof WorkerSandboxSecurityError && err.code === 'SANDBOX_ABORTED' && err.status === 499,
  );
  assert.equal(preAbortedCalls, 0);
});

test('ordinary user script errors are not retried, count toward codeRunCount, return normal tool errors for repair, and enforce limit_reached after 4 runs', async () => {
  let execCalls = 0;
  const chat = makeChatToolContext(async (workDir, cmd, opts) => {
    execCalls++;
    return executeSandboxedCommand(workDir, cmd, opts);
  });

  // 1. Model hits a ReferenceError on round 1, sees the script error, fixes it on round 2, and finishes cleanly.
  let rounds = 0;
  const toolPayloads: Array<Record<string, unknown>> = [];
  const provider = createMockTinfoilProvider(async messages => {
    rounds++;
    const toolMsgs = messages.filter(m => m.role === 'tool');
    if (toolMsgs.length) {
      toolPayloads.push(JSON.parse(toolMsgs.at(-1)!.content ?? '{}') as Record<string, unknown>);
    }
    if (rounds === 1) {
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'script-err-1',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return missingVar + 1;' }) },
          },
        ],
      };
    }
    if (rounds === 2) {
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'script-fix-2',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 40 + 2;' }) },
          },
        ],
      };
    }
    return {
      content: 'Fixed script result: 42.',
      reasoningDetails: [],
      usage: { promptTokens: 18, completionTokens: 6, totalTokens: 24 },
      finishReason: 'stop',
      toolCalls: [],
    };
  });

  const repaired = await provider.run({
    execution: 'background',
    messages: [{ role: 'user', content: 'Compute 40 + 2 with run_code' }],
    tools: buildCodeSandboxTools(chat),
  });
  assert.equal(repaired.finishReason, 'stop');
  assert.equal(repaired.content, 'Fixed script result: 42.');
  assert.equal(execCalls, 2, 'ordinary script error must not trigger startup retries');
  assert.equal(chat.state.codeRunCount, 2, 'both the script error and the repaired run count against codeRunCount');
  assert.equal(toolPayloads[0]?.status, 'error');
  assert.match(String(toolPayloads[0]?.error ?? ''), /missingVar/i);
  assert.equal(toolPayloads[1]?.status, 'ok');
  assert.equal(toolPayloads[1]?.result, 42);

  // 2. Two more ordinary script errors reach MAX_CODE_RUNS_PER_TURN (4); a 5th call returns limit_reached.
  const tools = registerExternalTools(buildCodeSandboxTools(chat), new WeakMap());
  const roundState: RoundToolState = {
    messages: [],
    toolCallsUsed: 0,
    actCalls: 0,
    toolResultBytes: 0,
    toolRuns: [],
    sources: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
  for (const id of ['err-3', 'err-4', 'over-5']) {
    await executeRoundToolCalls({
      toolCalls: [
        {
          id,
          type: 'function',
          function: { name: 'run_code', arguments: JSON.stringify({ code: 'throw new Error("boom");' }) },
        },
      ],
      canResearch: true,
      externalTools: tools,
      state: roundState,
      signal: new AbortController().signal,
      emit: () => {},
      flushRound: () => {},
      abortError: () => new InferenceError('aborted', 408, 'INFERENCE_ABORTED'),
    });
  }
  assert.equal(chat.state.codeRunCount, 4);
  assert.equal(execCalls, 4, '5th call must be rejected by limit_reached without invoking sandbox');
  const fifthPayload = JSON.parse(roundState.messages.at(-1)?.content ?? '{}') as Record<string, unknown>;
  assert.equal(fifthPayload.status, 'limit_reached');
});

test('staged record review survives sandbox startup outage and resumes cleanly once on approval (unguarded and guarded) or dismissal without replaying prior writes', async () => {
  const TASKS = findModule('tasks')!.bundle.definition.module;

  const runStagedReviewOutageScenario = async (opts: {
    label: string;
    guarded: boolean;
    verdict: 'approved' | 'dismissed';
    includePriorRoutineWrite?: boolean;
    includeUnrelatedPermissionWait?: boolean;
  }) => {
    let sandboxHealthy = false;
    let sandboxExecCalls = 0;
    let modelRounds = 0;
    let routineToolCalls = 0;
    let saveToolCalls = 0;
    let seenPass2Settlement = '';
    let observedMixedReviewWait = false;
    let observedMixedPermissionWait = false;

    const rawProvider = createMockTinfoilProvider(async messages => {
      modelRounds++;
      const systemText = messages
        .filter(m => m.role === 'system')
        .map(m => String(m.content ?? ''))
        .join('\n');
      const isPass2 =
        systemText.includes('Those records are now settled') ||
        systemText.includes('The user chose not to save those proposed records');
      if (isPass2) seenPass2Settlement = systemText;

      const toolMsgs = messages.filter(m => m.role === 'tool');
      if (!isPass2 && modelRounds === 2) {
        observedMixedReviewWait = toolMsgs.some(m => m.content?.includes('"status":"waiting_review"'));
        observedMixedPermissionWait = toolMsgs.some(m => m.content?.includes('"status":"waiting_permission"'));
      }
      const hasCalcResult = toolMsgs.some(m => m.content?.includes('"result":4'));

      if (!isPass2 && modelRounds === 1) {
        const calls: Completion['toolCalls'] = [];
        if (opts.includePriorRoutineWrite) {
          routineToolCalls++;
          calls.push({
            id: 'rt-prior-1',
            type: 'function',
            function: {
              name: 'routine_save',
              arguments: JSON.stringify({
                name: 'Evening Digest',
                kind: 'briefing',
                prompt: 'Summarize my open tasks each evening.',
                cadence: 'daily',
                hourLocal: 19,
              }),
            },
          });
        }
        saveToolCalls++;
        calls.push({
          id: 'save-milk-1',
          type: 'function',
          function: {
            name: 'records_save',
            arguments: JSON.stringify({
              module: TASKS,
              path: 'task',
              records: [{ title: 'Buy milk', state: 'todo' }],
              requireReview: true,
            }),
          },
        });
        if (opts.includeUnrelatedPermissionWait) {
          calls.push({
            id: 'nb-perm-1',
            type: 'function',
            function: { name: 'notebook_read', arguments: JSON.stringify({}) },
          });
        }
        return {
          content: '',
          reasoningDetails: [],
          usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
          finishReason: 'tool_calls',
          toolCalls: calls,
        };
      }

      if (!hasCalcResult) {
        return {
          content: '',
          reasoningDetails: [],
          usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
          finishReason: 'tool_calls',
          toolCalls: [
            {
              id: `calc-${modelRounds}`,
              type: 'function',
              function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
            },
          ],
        };
      }

      return {
        content:
          opts.verdict === 'approved' ? 'Saved Buy milk and calculated 4.' : 'Skipped Buy milk and calculated 4.',
        reasoningDetails: [],
        usage: { promptTokens: 14, completionTokens: 6, totalTokens: 20 },
        finishReason: 'stop',
        toolCalls: [],
      };
    });

    const inference = opts.guarded ? new GuardedInferenceProvider(rawProvider, allowAllSafety()) : rawProvider;

    const env = await createWorkspaceTestEnv({
      prefix: `sbx-review-${opts.label}`,
      inference,
      approveModules: ['tasks'],
      workspace: {
        codeSandboxRetryDelaysMs: [2, 4],
        codeSandbox: {
          run: (input, signal) =>
            executeCodeLocally(input, {
              signal,
              sandboxExecutor: async (workDir, cmd, execOpts) => {
                sandboxExecCalls++;
                if (!sandboxHealthy) {
                  return {
                    command: [...cmd],
                    cwd: workDir,
                    exitCode: 128,
                    stdout: '',
                    stderr: '',
                    durationMs: 1,
                    isolationMode: 'gvisor-runsc',
                    profile: execOpts.profile,
                  };
                }
                return executeSandboxedCommand(workDir, cmd, execOpts);
              },
            }),
        },
      },
    });

    try {
      let resumeCalls = 0;
      const origResume = env.workspace.coordinator.jobs.resume.bind(env.workspace.coordinator.jobs);
      env.workspace.coordinator.jobs.resume = (ownerDid, jobId) => {
        resumeCalls++;
        return origResume(ownerDid, jobId);
      };

      env.workspace.start();
      const job = env.workspace.submit(
        env.owner,
        'assistant.turn',
        {
          text: 'Save a task to buy milk for my review and calculate 2+2 using code',
          conversationKey: `conv-review-sbx-${opts.label}`,
        },
        `job-review-sbx-${opts.label}`,
        { channel: 'site', actorId: env.owner },
      );

      // Must land in waiting_review (never failed and never overridden by waiting_permission).
      const waiting = await env.untilJob(job.id, 'waiting_review', {
        timeoutMs: 15_000,
        failOnUnexpectedWaiting: true,
      });
      assert.equal(waiting.attempts, 1, `${opts.label}: waiting_review must not auto-retry`);
      assert.equal(waiting.error?.code, 'CAPTURE_REVIEW_REQUIRED', opts.label);
      assert.equal(sandboxExecCalls, 3, `${opts.label}: run_code must try 3 times before propagating`);
      assert.equal(observedMixedReviewWait, true, `${opts.label}: records_save must have returned waiting_review`);
      if (opts.includeUnrelatedPermissionWait) {
        assert.equal(
          observedMixedPermissionWait,
          true,
          `${opts.label}: notebook_read must have recorded an unrelated waiting_permission wait`,
        );
      }

      const pendingReviews = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === job.id);
      assert.deepEqual(
        pendingReviews.map(r => r.status),
        ['pending'],
        `${opts.label}: staged review must remain pending`,
      );
      const tasksBefore = (await env.dwn!.execute({ operation: 'query', module: TASKS, path: 'task' })).records ?? [];
      assert.equal(tasksBefore.length, 0, `${opts.label}: no task committed before decision`);
      if (opts.includePriorRoutineWrite) {
        assert.equal(
          env.workspace.routines.list(env.owner).routines.length,
          1,
          `${opts.label}: prior routine saved once`,
        );
      }

      // Sandbox recovers; user approves or dismisses the staged review -> job resumes ONCE and finishes with zero manual retry.
      sandboxHealthy = true;
      await env.decideJobReviews(job.id, opts.verdict, `decide-${opts.label}`);
      const finished = await env.untilJob(job.id, 'succeeded', { timeoutMs: 15_000 });
      assert.equal(resumeCalls, 1, `${opts.label}: decision must resume job exactly once`);
      assert.equal(saveToolCalls, 1, `${opts.label}: records_save must never be replayed`);
      assert.equal(sandboxExecCalls, 4, `${opts.label}: 3 failed starts on pass 1 + 1 healthy run on pass 2`);

      const tasksAfter = (await env.dwn!.execute({ operation: 'query', module: TASKS, path: 'task' })).records ?? [];
      assert.equal(
        tasksAfter.length,
        opts.verdict === 'approved' ? 1 : 0,
        `${opts.label}: expected ${opts.verdict === 'approved' ? 1 : 0} stored tasks after ${opts.verdict}`,
      );
      if (opts.verdict === 'approved') {
        assert.equal(tasksAfter[0]?.data.title, 'Buy milk');
      }

      const remainingActionable = (await env.workspace.reviews(env.owner)).filter(r => r.jobId === job.id);
      assert.equal(remainingActionable.length, 0, `${opts.label}: no stranded review left after ${opts.verdict}`);

      if (opts.includePriorRoutineWrite) {
        assert.equal(routineToolCalls, 1, `${opts.label}: routine_save must not be re-invoked`);
        assert.equal(
          env.workspace.routines.list(env.owner).routines.length,
          1,
          `${opts.label}: prior routine write must never be duplicated`,
        );
        assert.match(
          seenPass2Settlement,
          /scheduled routine updates \(1\)/,
          `${opts.label}: finishing resume context must note completed prior routine write`,
        );
      }

      assert.match(
        String((finished.result as { assistantMessage?: { content?: string } }).assistantMessage?.content),
        /calculated 4/i,
        opts.label,
      );
    } finally {
      await env.cleanup();
    }
  };

  // 1. Approval case (unguarded) with a prior completed routine write
  await runStagedReviewOutageScenario({
    label: 'approve-unguarded',
    guarded: false,
    verdict: 'approved',
    includePriorRoutineWrite: true,
  });

  // 2. Approval case (GuardedInferenceProvider)
  await runStagedReviewOutageScenario({
    label: 'approve-guarded',
    guarded: true,
    verdict: 'approved',
  });

  // 3. Dismissal case (unguarded)
  await runStagedReviewOutageScenario({
    label: 'dismiss-unguarded',
    guarded: false,
    verdict: 'dismissed',
  });

  // 4. Mixed waiting_review (saveWaits) + unrelated waiting_permission (notebook_read) on sandbox outage:
  //    waiting_permission must NEVER override waiting_review or strand the staged approval.
  await runStagedReviewOutageScenario({
    label: 'mixed-review-and-permission',
    guarded: true,
    verdict: 'approved',
    includeUnrelatedPermissionWait: true,
  });

  // 5. Permission-only wait (NO staged record review) + sandbox outage must STILL propagate retryable 503
  //    SANDBOX_EXEC_ERROR and must NOT mask the outage as waiting_permission.
  let permOnlySandboxCalls = 0;
  let permOnlyRounds = 0;
  let permOnlySawPermissionWait = false;
  const permOnlyProvider = createMockTinfoilProvider(async messages => {
    permOnlyRounds++;
    if (permOnlyRounds === 1) {
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'nb-only-1',
            type: 'function',
            function: { name: 'notebook_read', arguments: JSON.stringify({}) },
          },
        ],
      };
    }
    if (permOnlyRounds === 2) {
      permOnlySawPermissionWait = messages
        .filter(m => m.role === 'tool')
        .some(m => m.content?.includes('"status":"waiting_permission"'));
      return {
        content: '',
        reasoningDetails: [],
        usage: { promptTokens: 10, completionTokens: 6, totalTokens: 16 },
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'calc-only-1',
            type: 'function',
            function: { name: 'run_code', arguments: JSON.stringify({ code: 'return 2 + 2;' }) },
          },
        ],
      };
    }
    return {
      content: 'Should not reach round 3.',
      reasoningDetails: [],
      usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
      finishReason: 'stop',
      toolCalls: [],
    };
  });

  const permOnlyEnv = await createWorkspaceTestEnv({
    prefix: 'sbx-perm-only',
    inference: new GuardedInferenceProvider(permOnlyProvider, allowAllSafety()),
    workspace: {
      codeSandboxRetryDelaysMs: [2, 4],
      codeSandbox: {
        run: (input, signal) =>
          executeCodeLocally(input, {
            signal,
            sandboxExecutor: async (workDir, cmd, execOpts) => {
              permOnlySandboxCalls++;
              return {
                command: [...cmd],
                cwd: workDir,
                exitCode: 128,
                stdout: '',
                stderr: '',
                durationMs: 1,
                isolationMode: 'gvisor-runsc',
                profile: execOpts.profile,
              };
            },
          }),
      },
    },
  });

  try {
    permOnlyEnv.workspace.start();
    const permOnlyJob = permOnlyEnv.workspace.coordinator.jobs.enqueue({
      ownerDid: permOnlyEnv.owner,
      kind: 'assistant.turn',
      title: 'Read notebook and calculate 2+2',
      input: {
        text: 'Read my notebook and calculate 2+2 using code.',
        conversationKey: 'conv-perm-only-sbx-1',
      },
      idempotencyKey: 'job-perm-only-sbx-1',
      maxAttempts: 1,
    });
    permOnlyEnv.workspace.coordinator.jobRunner.tick();
    const failedPermOnly = await permOnlyEnv.untilJob(permOnlyJob.id, 'failed', {
      timeoutMs: 15_000,
      failOnUnexpectedWaiting: true,
    });
    assert.equal(failedPermOnly.error?.code, 'SANDBOX_EXEC_ERROR');
    assert.equal(failedPermOnly.error?.retryable, true);
    assert.equal(permOnlySawPermissionWait, true, 'permission wait must have been recorded before run_code failed');
    assert.equal(permOnlySandboxCalls, 3);
    assert.equal(permOnlyRounds, 2);
  } finally {
    await permOnlyEnv.cleanup();
  }
});
