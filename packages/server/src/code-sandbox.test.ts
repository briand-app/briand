import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sniffImageMimeType } from '@briand/shared/attachments';
import {
  executeCodeLocally,
  rasterizeSvgToPng,
  RemoteCodeSandboxRunner,
  sanitizeSvgForRaster,
} from './code-sandbox.js';
import { startBuilderServer } from './builder-machine-main.js';
import { executeWorkerLotCommand, resolveWorkerLotLayout, WorkerSandboxSecurityError } from './worker-sandbox.js';

test('executeCodeLocally computes exact portfolio math, stats helpers, and stdout cleanly', async () => {
  const prevSecret = process.env.SUPER_SECRET_TEST_KEY;
  process.env.SUPER_SECRET_TEST_KEY = 'must-never-leak-into-sandbox';
  try {
    const out = await executeCodeLocally(
      {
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
      },
      { useBwrap: 'auto' },
    );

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

test('executeCodeLocally parses RFC-4180 CSV attachments with quoted commas/newlines and exports CSV + PNG charts', async () => {
  const csvContent = [
    'Date,"Merchant, Note",Category,Amount',
    '2026-11-01,"Whole Foods\nAustin, TX",Groceries,142.55',
    '2026-11-02,"Acme ""Cloud""",Software,49.00',
    '2026-11-03,"Trader Joe\'s",Groceries,87.45',
  ].join('\n');

  const out = await executeCodeLocally(
    {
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
        writeChart('spending-pie.svg', charts.pie({ title: 'Spending by Category', labels, values, valuePrefix: '$' }));
        writeChart('spending-bars.svg', charts.bar({ title: 'Spending Bars', labels, values, horizontal: true, valuePrefix: '$' }));
        writeChart('spending-line.svg', charts.line({ title: 'Daily Trend', labels: rows.map(r => r.Date), values: rows.map(r => Number(r.Amount)), valuePrefix: '$' }));
        const summaryRows = labels.map((category, idx) => ({ category, total: values[idx] }));
        writeFile('summary.csv', csv.stringify(summaryRows));
        return { rowCount: rows.length, groceries: byCategory.get('Groceries'), note: rows[0]['Merchant, Note'] };
      `,
    },
    { useBwrap: 'auto' },
  );

  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.result, {
    rowCount: 3,
    groceries: 230,
    note: 'Whole Foods\nAustin, TX',
  });
  assert.equal(out.files.length, 4);

  const pie = out.files.find(f => f.filename === 'spending-pie.png');
  const bars = out.files.find(f => f.filename === 'spending-bars.png');
  const line = out.files.find(f => f.filename === 'spending-line.png');
  const csvOut = out.files.find(f => f.filename === 'summary.csv');
  assert.ok(pie && bars && line && csvOut);
  assert.equal(pie.mimeType, 'image/png');
  assert.equal(sniffImageMimeType(Buffer.from(pie.data, 'base64')), 'image/png');
  assert.equal(sniffImageMimeType(Buffer.from(bars.data, 'base64')), 'image/png');
  assert.equal(sniffImageMimeType(Buffer.from(line.data, 'base64')), 'image/png');
  assert.equal(csvOut.mimeType, 'text/csv');
  const csvDecoded = Buffer.from(csvOut.data, 'base64').toString('utf8');
  assert.match(csvDecoded, /category,total\nGroceries,230\nSoftware,49/);
});

test('executeCodeLocally chart helpers escape XML special characters via shared escapeHtml', async () => {
  const out = await executeCodeLocally(
    {
      code: `
        const svg = charts.bar({
          title: 'R&D <Q4> "Net" & Joe\\'s',
          labels: ['A & B', 'C < D'],
          values: [12, 34],
          valuePrefix: '$',
        });
        writeChart('escaped.svg', svg);
        return { hasEscapedAmp: svg.includes('&amp;'), hasEscapedLt: svg.includes('&lt;') };
      `,
    },
    { useBwrap: 'auto' },
  );
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.result, { hasEscapedAmp: true, hasEscapedLt: true });
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0]?.mimeType, 'image/png');
  assert.equal(sniffImageMimeType(Buffer.from(out.files[0]!.data, 'base64')), 'image/png');
});

test('sanitizeSvgForRaster rejects unsafe SVG constructs and rasterizeSvgToPng produces valid PNG', async () => {
  for (const evil of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="fetch(1)"></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a xlink:href="https://evil.example"><rect width="10" height="10"/></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///etc/passwd"/></svg>',
  ]) {
    assert.throws(() => sanitizeSvgForRaster(evil));
  }

  const valid =
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160"><rect width="320" height="160" fill="#fbf8f2"/><rect x="20" y="40" width="60" height="80" fill="#2c4f7c"/></svg>';
  const png = await rasterizeSvgToPng(valid);
  assert.equal(sniffImageMimeType(png.bytes), 'image/png');
  assert.ok(png.width >= 320 && png.height >= 160);
});

test('executeCodeLocally terminates infinite loops via timeout', async () => {
  const out = await executeCodeLocally(
    {
      code: 'while (true) {}',
      timeoutMs: 600,
    },
    { useBwrap: 'auto' },
  );
  assert.equal(out.ok, false);
  assert.match(out.error ?? '', /timed out/i);
});

test('RemoteCodeSandboxRunner round-trips POST /run-code against builder server', async () => {
  const server = await startBuilderServer({ HOST: '127.0.0.1', PORT: '0' });
  const addr = server.address() as AddressInfo;
  const runner = new RemoteCodeSandboxRunner({ remoteUrl: `http://127.0.0.1:${addr.port}/run-code` });
  try {
    const out = await runner.run({
      data: { params: { x: 21 } },
      code: `
        writeFile('double.json', { result: input.params.x * 2 });
        return input.params.x * 2;
      `,
    });
    assert.equal(out.ok, true);
    assert.equal(out.result, 42);
    assert.equal(out.files.length, 1);
    assert.equal(out.files[0].filename, 'double.json');
    assert.equal(out.files[0].mimeType, 'application/json');
  } finally {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  }
});

test('executeCodeLocally blocks host-realm vm escapes, out-of-workdir fs reads, and child_process spawning even without bwrap', async () => {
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
        label: 'global built-in constructor escape (Object / Promise / URLSearchParams)',
        code: `
          for (const Ctor of [Object, Promise, URLSearchParams, stats.sum, charts.bar]) {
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
      const out = await executeCodeLocally(
        {
          files: [{ name: 'sample.json', content: '{"hello":"world"}' }],
          code,
        },
        { useBwrap: false },
      );
      assert.equal(out.ok, false, `Expected escape attempt to fail: ${label}`);
      const combined = `${out.stdout}\n${out.stderr}\n${out.error ?? ''}\n${JSON.stringify(out.result ?? '')}`;
      assert.ok(!combined.includes('root:'), `Must never leak /etc/passwd (${label})`);
      assert.ok(!combined.includes('TOP_SECRET_SIBLING_SENTINEL'), `Must never leak sibling secret (${label})`);
    }

    // Verify legitimate readTextFile / readJson / URLSearchParams / stats / charts still work cleanly without bwrap.
    const legit = await executeCodeLocally(
      {
        files: [
          { name: 'note.txt', content: 'hello world' },
          { name: 'meta.json', content: '{"k":"v"}' },
        ],
        code: `
          const qs = new URLSearchParams({ a: '1', b: 'hello world' });
          qs.append('c', '3');
          writeFile('out.txt', readTextFile('note.txt') + ':' + qs.toString());
          return { text: readTextFile('note.txt'), meta: readJson('meta.json'), q: qs.get('b'), qs: qs.toString() };
        `,
      },
      { useBwrap: false },
    );
    assert.equal(legit.ok, true, legit.error);
    assert.deepEqual(legit.result, {
      text: 'hello world',
      meta: { k: 'v' },
      q: 'hello world',
      qs: 'a=1&b=hello+world&c=3',
    });
    assert.equal(legit.files.length, 1);
    assert.equal(Buffer.from(legit.files[0]!.data, 'base64').toString('utf8'), 'hello world:a=1&b=hello+world&c=3');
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
    const layout = resolveWorkerLotLayout(join(baseDir, 'lots'), 1, 'perm-check');
    const res = await executeWorkerLotCommand(
      layout,
      [
        process.execPath,
        '--permission',
        `--allow-fs-read=${layout.workDir}`,
        `--allow-fs-write=${layout.workDir}`,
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
      { useBwrap: false, timeoutMs: 5_000 },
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

test('executeWorkerLotCommand kills entire POSIX process group on timeout and exit so detached grandchildren cannot survive', async t => {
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
    const layout = resolveWorkerLotLayout(join(baseDir, 'lots'), 1, 'pgid-test');
    // 1. Timeout kills both leader and lingering grandchild in its process group.
    await assert.rejects(
      () =>
        executeWorkerLotCommand(
          layout,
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
          { useBwrap: false, timeoutMs: 400 },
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
    const exitRes = await executeWorkerLotCommand(
      layout,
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
      { useBwrap: false, timeoutMs: 3_000 },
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
