import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobWaitError } from './background-job-runner.js';
import { buildCodeSandboxTools } from './chat/tools/code-sandbox.js';
import type { ChatTurnContext } from './chat/types.js';
import { executeCodeLocally } from './code-sandbox.js';
import { buildRunSystemPrompt } from './inference/prompts.js';
import { SAFETY_RULES } from './safety-classifier.js';
import { executeSandboxedCommand, WorkerSandboxSecurityError } from './worker-sandbox.js';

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
