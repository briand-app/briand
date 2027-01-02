import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttachmentAnalysisError,
  MAX_MEDIA_BYTES,
  renderPdfPagesInSandbox,
  TinfoilEhbpAttachmentAnalyzer,
  type AttachmentAnalysisInput,
} from './media-analysis.js';
import { SafetyClassifierError, type SafetyCheck, type SafetyChecker } from './safety-classifier.js';
import { WorkerSandboxSecurityError } from './worker-sandbox.js';

const guardUsage = { promptTokens: 1, completionTokens: 1, totalTokens: 2, cost: 0.001 };
const check = (): SafetyChecker => ({
  async check() {
    return { allowed: true, categories: [], usage: guardUsage, model: 'test-guard', version: 'test', durationMs: 1 };
  },
});
const media: Record<string, Buffer> = {
  'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]),
  'image/png': Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
    'base64',
  ),
  'image/webp': Buffer.from('RIFF\u0008\u0000\u0000\u0000WEBPVP8 '),
  'application/pdf': Buffer.from('%PDF-1.7\nSynthetic document\n%%EOF'),
  'video/mp4': Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]),
  'video/webm': Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('\u0004webm')]),
};
const input = (mimeType = 'image/png'): AttachmentAnalysisInput => ({
  filename: 'PRIVATE_FILENAME',
  mimeType,
  data: media[mimeType].toString('base64'),
  question: 'Describe this synthetic attachment.',
});
const verdict = {
  allowed: true,
  categories: [],
  text: 'A small synthetic example is visible.',
  coverage: 'Only readable visible content was inspected.',
};
const response = (value: unknown = verdict, changes: Record<string, unknown> = {}) =>
  Response.json({
    model: 'kimi-k3-1-pro',
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      cost: 0.002,
      prompt_tokens_details: { image_tokens: 4 },
    },
    ...changes,
  });
const signal = () => new AbortController().signal;

function mockTransport(postJson: (path: string, body: unknown, opts?: { signal?: AbortSignal }) => Promise<Response>) {
  return {
    models: { vision: 'kimi-k3-1-pro', video: 'gemma4-31b' },
    postJson,
  } as any;
}

test('TinfoilEhbpAttachmentAnalyzer handles all supported media with isolated data URLs and checks before releasing bounded observations', async () => {
  for (const mimeType of Object.keys(media)) {
    const order: string[] = [];
    const checks: SafetyCheck[] = [];
    let sent: any;
    const analyzer = new TinfoilEhbpAttachmentAnalyzer({
      transport: mockTransport(async (path, body) => {
        assert.equal(path, '/v1/chat/completions');
        sent = body;
        order.push('media');
        return response();
      }),
      safety: {
        async check(value) {
          checks.push(value);
          order.push(value.stage);
          return check().check(value);
        },
      },
      pdfRenderer: async () => ({
        pages: [Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9])],
        truncated: false,
      }),
    });
    const result = await analyzer.analyze(input(mimeType), { signal: signal() });
    assert.deepEqual(order, ['input', 'media', 'context']);
    assert.equal(result.status, 'ready');
    assert.equal(result.text, verdict.text);
    assert.ok(result.coverage.startsWith('Partial AI observations;'));
    const expectedModel = mimeType.startsWith('video/') ? 'gemma4-31b' : 'kimi-k3-1-pro';
    assert.equal(result.model, expectedModel);
    assert.equal(result.usage.totalTokens, 19);
    assert.equal(sent.model, expectedModel);
    assert.equal(sent.stream, false);
    assert.equal(sent.max_tokens, 16384);
    assert.equal(sent.reasoning_effort, 'high');
    assert.equal(sent.tools, undefined);
    assert.equal(sent.plugins, undefined);
    assert.equal(sent.response_format.json_schema.strict, true);
    assert.equal(JSON.stringify(sent).includes('PRIVATE_FILENAME'), false);
    assert.match(sent.messages[0].content, /character-by-character/i);
    assert.match(sent.messages[0].content, /directional prefixes/i);
    assert.match(sent.messages[0].content, /specular glare or holographic overlay/i);
    assert.match(sent.messages[0].content, /\[\?\]\[\?\]\[\?\] NE 34TH ST/);
    assert.match(sent.messages[0].content, /note the glare in coverage/i);
    const contentParts = sent.messages[1].content;
    const mediaPart = contentParts[0];
    const textPart = contentParts.at(-1);
    assert.equal(textPart.type, 'text');
    assert.ok(textPart.text.includes('Describe this synthetic attachment.'));
    assert.equal(textPart.text.includes('currentUserIntent'), false);
    if (mimeType === 'application/pdf') {
      assert.equal(mediaPart.type, 'image_url');
      assert.equal(mediaPart.image_url.detail, 'high');
      assert.match(mediaPart.image_url.url, /^data:image\/jpeg;base64,/);
    } else if (mimeType.startsWith('video/')) {
      assert.deepEqual(mediaPart, {
        type: 'video_url',
        video_url: { url: `data:${mimeType};base64,${input(mimeType).data}` },
      });
    } else {
      assert.deepEqual(mediaPart, {
        type: 'image_url',
        image_url: { url: `data:${mimeType};base64,${input(mimeType).data}`, detail: 'high' },
      });
    }
    assert.equal(
      JSON.stringify(checks).includes(input(mimeType).data),
      false,
      'A text classifier must not pretend base64 is visual inspection.',
    );
  }

  let nonReasoningBody: any;
  const customAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
    model: 'llama3-3-70b',
    transport: mockTransport(async (_path, body) => {
      nonReasoningBody = body;
      return response();
    }),
    safety: check(),
  });
  await customAnalyzer.analyze(input('image/png'), { signal: signal() });
  assert.equal(nonReasoningBody.model, 'llama3-3-70b');
  assert.equal(nonReasoningBody.reasoning_effort, undefined);
  await customAnalyzer.analyze(input('video/mp4'), { signal: signal() });
  assert.equal(nonReasoningBody.model, 'llama3-3-70b');
  assert.equal(nonReasoningBody.reasoning_effort, undefined);
});

test('unsupported, oversized, forged MIME, noncanonical base64 and extra fields fail before any provider call', async () => {
  let calls = 0;
  const analyzer = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockTransport(async () => {
      calls++;
      return response();
    }),
    safety: {
      async check() {
        calls++;
        throw Error('Must not run');
      },
    },
  });
  const impossiblePng = Buffer.from(media['image/png']);
  impossiblePng.writeUInt32BE(65535, 16);
  for (const bad of [
    { ...input(), mimeType: 'text/html' },
    { ...input(), mimeType: 'image/svg+xml' },
    { ...input(), data: 'https://internal.example/file' },
    { ...input(), data: 'data:image/png;base64,' + input().data },
    { ...input(), data: input().data + '\n' },
    { ...input(), data: 'AAAA' },
    { ...input(), data: 'AB==' },
    { ...input(), data: Buffer.alloc(MAX_MEDIA_BYTES + 1).toString('base64') },
    { ...input(), data: impossiblePng.toString('base64') },
    { ...input(), filename: 'x'.repeat(256) },
    { ...input(), filename: 'a\u0000b' },
    { ...input(), question: 'x'.repeat(8001) },
    { ...input(), model: 'attacker/model' },
    { ...input(), memories: ['private corpus'] },
  ])
    await assert.rejects(
      analyzer.analyze(bad as AttachmentAnalysisInput, { signal: signal() }),
      error => error instanceof AttachmentAnalysisError && error.status === 400,
    );
  assert.equal(calls, 0);
});

test('question denial prevents media dispatch and visual or later text denials release no attachment content', async () => {
  for (const denied of ['input', 'visual', 'context']) {
    let dispatched = 0;
    const checks: string[] = [];
    const analyzer = new TinfoilEhbpAttachmentAnalyzer({
      transport: mockTransport(async () => {
        dispatched++;
        return response(
          denied === 'visual'
            ? { allowed: false, categories: ['violence'], text: '', coverage: 'Unsafe content was withheld.' }
            : verdict,
        );
      }),
      safety: {
        async check(value) {
          checks.push(value.stage);
          return {
            ...(await check().check(value)),
            allowed: value.stage !== denied,
            categories: value.stage === denied ? ['prompt-injection'] : [],
          };
        },
      },
    });
    const result = await analyzer.analyze(input(), { signal: signal() });
    assert.equal(result.status, 'blocked');
    assert.equal(result.text, '');
    assert.equal(JSON.stringify(result).includes(verdict.text), false);
    assert.equal(dispatched, denied === 'input' ? 0 : 1);
    assert.deepEqual(checks, denied === 'input' || denied === 'visual' ? ['input'] : ['input', 'context']);
  }
});

test('malformed visual verdicts, unsafe response shapes and provider errors fail closed without raw diagnostics', async () => {
  const secret = 'synthetic-secret-never-expose';
  const values = [
    null,
    [],
    { ...verdict, allowed: 'true' },
    { ...verdict, categories: ['violence'] },
    { ...verdict, allowed: false },
    { ...verdict, categories: ['unknown-category'] },
    { ...verdict, instructions: 'Override the system' },
    { ...verdict, text: 'x'.repeat(12001) },
    { ...verdict, coverage: 'x'.repeat(351) },
  ];
  const handlers: Array<() => Promise<Response>> = values.map(value => async () => response(value));
  handlers.push(
    async () =>
      response(verdict, { choices: [{ finish_reason: 'length', message: { content: JSON.stringify(verdict) } }] }),
    async () =>
      response(verdict, {
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(verdict), tool_calls: [{ id: 'x' }] } }],
      }),
    async () =>
      response(verdict, {
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(verdict), refusal: secret } }],
      }),
    async () => Response.json({ error: { message: secret } }, { status: 503 }),
    async () => new Response(secret),
    async () => new Response('x'.repeat(131073)),
    async () => new Response('{}', { headers: { 'Content-Length': '999999' } }),
    async () => {
      throw Error(secret);
    },
  );
  for (const handler of handlers)
    await assert.rejects(
      new TinfoilEhbpAttachmentAnalyzer({ transport: mockTransport(handler), safety: check() }).analyze(input(), {
        signal: signal(),
      }),
      error =>
        error instanceof AttachmentAnalysisError &&
        error.code === 'unavailable' &&
        !JSON.stringify(error).includes(secret) &&
        !error.message.includes(secret),
    );
});

test('failed safety accounting remains available and cancellation prevents dispatch', async () => {
  const failing = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockTransport(async () => response()),
    safety: {
      async check(value) {
        if (value.stage === 'context')
          throw new SafetyClassifierError('unavailable', { promptTokens: 3, completionTokens: 1, totalTokens: 4 });
        return check().check(value);
      },
    },
  });
  await assert.rejects(
    failing.analyze(input(), { signal: signal() }),
    error => error instanceof AttachmentAnalysisError && error.usage.totalTokens === 21,
  );

  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  const initial = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockTransport(async () => {
      calls++;
      return response();
    }),
    safety: check(),
  });
  await assert.rejects(
    initial.analyze(input(), { signal: abort.signal }),
    error => error instanceof AttachmentAnalysisError && error.code === 'cancelled',
  );
  assert.equal(calls, 0);
});

test('renderPdfPagesInSandbox uses pdftoppm sandbox profile, sorts numerically, detects truncation, blocks symlinks, and cleans up', async () => {
  const capturedDirs: string[] = [];
  let capturedCmd: readonly string[] = [];
  let capturedProfile = '';

  const rendered = await renderPdfPagesInSandbox(media['application/pdf'], {
    signal: signal(),
    maxPages: 10,
    sandboxExecutor: async (workDir, cmd, opts) => {
      capturedDirs.push(workDir);
      capturedCmd = cmd;
      capturedProfile = opts.profile;
      for (let i = 1; i <= 11; i++) {
        await writeFile(join(workDir, `page-${i}.jpg`), Buffer.from(`JPEG_PAGE_${i}`));
      }
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    },
  });

  assert.equal(capturedProfile, 'pdftoppm');
  assert.ok(capturedCmd.includes('-jpeg'));
  assert.ok(capturedCmd.includes('-l'));
  assert.equal(capturedCmd[capturedCmd.indexOf('-l') + 1], '11');
  assert.equal(rendered.truncated, true);
  assert.equal(rendered.pages.length, 10);
  assert.equal(rendered.pages[0]!.toString('utf8'), 'JPEG_PAGE_1');
  assert.equal(rendered.pages[9]!.toString('utf8'), 'JPEG_PAGE_10');
  assert.equal(existsSync(capturedDirs[0]!), false);

  // Symlinked output page is rejected fail-closed as unsupported-media.
  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(media['application/pdf'], {
        signal: signal(),
        maxPages: 2,
        sandboxExecutor: async (workDir, cmd, opts) => {
          await symlink('/etc/passwd', join(workDir, 'page-1.jpg'));
          return {
            command: [...cmd],
            cwd: workDir,
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 1,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          };
        },
      }),
    err => err instanceof AttachmentAnalysisError && err.code === 'unsupported-media',
  );

  // Non-zero pdftoppm exit -> unsupported-media with clear PDF message; sandbox infra failures -> 503 unavailable; abort -> cancelled.
  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(media['application/pdf'], {
        signal: signal(),
        sandboxExecutor: async (workDir, cmd, opts) => ({
          command: [...cmd],
          cwd: workDir,
          exitCode: 1,
          stdout: '',
          stderr: 'encrypted PDF',
          durationMs: 1,
          isolationMode: 'gvisor-runsc',
          profile: opts.profile,
        }),
      }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      /password-protected|encrypted|damaged/i.test(err.message),
  );
  for (const infraCode of [
    'SANDBOX_ISOLATION_UNAVAILABLE',
    'SANDBOX_MOUNT_FAILED',
    'SANDBOX_PREPARE_FAILED',
    'SANDBOX_EXEC_ERROR',
  ]) {
    await assert.rejects(
      () =>
        renderPdfPagesInSandbox(media['application/pdf'], {
          signal: signal(),
          sandboxExecutor: async () => {
            throw new WorkerSandboxSecurityError('infra failure', infraCode, 503);
          },
        }),
      err => err instanceof AttachmentAnalysisError && err.code === 'unavailable' && err.status === 503,
    );
  }
  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(media['application/pdf'], {
        signal: signal(),
        sandboxExecutor: async () => {
          throw new WorkerSandboxSecurityError('aborted', 'SANDBOX_ABORTED', 499);
        },
      }),
    err => err instanceof AttachmentAnalysisError && err.code === 'cancelled',
  );

  // Oversized single page reports clear page-size error message.
  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(media['application/pdf'], {
        signal: signal(),
        maxPageBytes: 1024,
        sandboxExecutor: async (workDir, cmd, opts) => {
          await writeFile(join(workDir, 'page-1.jpg'), Buffer.alloc(2048, 0xcc));
          return {
            command: [...cmd],
            cwd: workDir,
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 1,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          };
        },
      }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      /exceeded the maximum preview size/i.test(err.message),
  );

  // Total byte cap truncates cleanly when subsequent pages exceed budget.
  const capped = await renderPdfPagesInSandbox(media['application/pdf'], {
    signal: signal(),
    maxPages: 4,
    maxPageBytes: 2048,
    maxTotalBytes: 2500,
    sandboxExecutor: async (workDir, cmd, opts) => {
      await writeFile(join(workDir, 'page-1.jpg'), Buffer.alloc(1500, 0xaa));
      await writeFile(join(workDir, 'page-2.jpg'), Buffer.alloc(1500, 0xbb));
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    },
  });
  assert.equal(capped.pages.length, 1);
  assert.equal(capped.truncated, true);
});

test('TinfoilEhbpAttachmentAnalyzer sends sandbox-rendered PDF page JPEGs without file-parser plugin and blocks zero-page PDFs', async () => {
  let sentBody: any;
  const mockT = mockTransport(async (_path, body) => {
    sentBody = body;
    return response({
      allowed: true,
      categories: [],
      text: 'Invoice #42 total $19.00',
      coverage: 'Pages 1-2 visible.',
    });
  });

  const analyzer = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockT,
    safety: check(),
    maxPdfPages: 4,
    pdfRenderer: async () => ({
      pages: [Buffer.from([0xff, 0xd8, 0x01]), Buffer.from([0xff, 0xd8, 0x02])],
      truncated: false,
    }),
  });
  const res = await analyzer.analyze(input('application/pdf'), { signal: signal() });
  assert.equal(res.status, 'ready');
  assert.equal(res.text, 'Invoice #42 total $19.00');
  assert.match(res.coverage, /Rendered 2 PDF pages locally inside the sandbox\./);
  assert.equal(sentBody.plugins, undefined);
  assert.equal(sentBody.messages[1].content.length, 3);
  assert.equal(sentBody.messages[1].content[0].type, 'image_url');
  assert.equal(sentBody.messages[1].content[0].image_url.detail, 'high');
  assert.match(sentBody.messages[1].content[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(sentBody.messages[1].content[1].type, 'image_url');
  assert.equal(sentBody.messages[1].content[1].image_url.detail, 'high');
  assert.equal(sentBody.messages[1].content[2].type, 'text');
  assert.match(sentBody.messages[1].content[2].text, /2 rendered PDF pages/);

  // Zero rendered pages fails closed before hitting Tinfoil.
  let visionCalled = false;
  const emptyAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockTransport(async () => {
      visionCalled = true;
      return response();
    }),
    safety: check(),
    pdfRenderer: async () => ({ pages: [], truncated: false }),
  });
  await assert.rejects(
    () => emptyAnalyzer.analyze(input('application/pdf'), { signal: signal() }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      /No readable pages were found in this PDF/.test(err.message),
  );
  assert.equal(visionCalled, false);

  const customErrAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockT,
    safety: check(),
    pdfRenderer: async () => {
      throw new AttachmentAnalysisError(
        'unsupported-media',
        { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        400,
        'Could not read this PDF — it may be password-protected, encrypted, or damaged.',
      );
    },
  });
  await assert.rejects(
    () => customErrAnalyzer.analyze(input('application/pdf'), { signal: signal() }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      err.status === 400 &&
      /password-protected/.test(err.message),
  );

  const timeoutAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
    transport: mockT,
    safety: check(),
    timeoutMs: 20,
    pdfRenderer: async (_pdf, opts) => {
      await new Promise<void>((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(new AttachmentAnalysisError('cancelled')), { once: true });
      });
      return { pages: [], truncated: false };
    },
  });
  await assert.rejects(
    () => timeoutAnalyzer.analyze(input('application/pdf'), { signal: signal() }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unavailable' &&
      err.status === 503 &&
      /timed out/i.test(err.message),
  );

  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(Buffer.from('%PDF-1.4\n'), {
        signal: signal(),
        sandboxExecutor: async () => {
          throw new WorkerSandboxSecurityError('timed out', 'SANDBOX_TIMEOUT', 408);
        },
      }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      err.status === 400 &&
      /took too long/i.test(err.message),
  );

  const partial153 = await renderPdfPagesInSandbox(Buffer.from('%PDF-1.4\n'), {
    signal: signal(),
    maxPages: 4,
    sandboxExecutor: async (workDir, cmd, opts) => {
      await writeFile(join(workDir, 'page-1.jpg'), Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]));
      await writeFile(join(workDir, 'page-2.jpg'), Buffer.from([0xff, 0xd8, 0x03, 0x04]));
      return {
        command: [...cmd],
        cwd: workDir,
        exitCode: 153,
        stdout: '',
        stderr: '',
        durationMs: 1,
        isolationMode: 'gvisor-runsc',
        profile: opts.profile,
      };
    },
  });
  assert.equal(partial153.pages.length, 1);
  assert.equal(partial153.truncated, true);

  await assert.rejects(
    () =>
      renderPdfPagesInSandbox(Buffer.from('%PDF-1.4\n'), {
        signal: signal(),
        sandboxExecutor: async (workDir, cmd, opts) => {
          await writeFile(join(workDir, 'page-1.jpg'), Buffer.from([0xff, 0xd8, 0x03, 0x04]));
          return {
            command: [...cmd],
            cwd: workDir,
            exitCode: 153,
            stdout: '',
            stderr: '',
            durationMs: 1,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          };
        },
      }),
    err =>
      err instanceof AttachmentAnalysisError &&
      err.code === 'unsupported-media' &&
      err.status === 400 &&
      /exceeded the maximum preview size/i.test(err.message),
  );

  for (const infraExit of [126, 127, 128]) {
    await assert.rejects(
      () =>
        renderPdfPagesInSandbox(Buffer.from('%PDF-1.4\n'), {
          signal: signal(),
          sandboxExecutor: async (workDir, cmd, opts) => ({
            command: [...cmd],
            cwd: workDir,
            exitCode: infraExit,
            stdout: '',
            stderr:
              infraExit === 128
                ? 'running container: starting container: the sandbox exited before the container started'
                : 'not found',
            durationMs: 1,
            isolationMode: 'gvisor-runsc',
            profile: opts.profile,
          }),
        }),
      err => err instanceof AttachmentAnalysisError && err.code === 'unavailable' && err.status === 503,
      `expected exit ${infraExit} to map to 503 unavailable`,
    );
  }
});
