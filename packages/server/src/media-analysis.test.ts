import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AttachmentAnalyzer,
  AttachmentAnalysisError,
  DEFAULT_MEDIA_MODEL,
  MAX_MEDIA_BYTES,
  type AttachmentAnalysisInput,
} from './media-analysis.js';
import { SafetyClassifierError, type SafetyCheck, type SafetyChecker } from './safety-classifier.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter, withUsageScope } from './usage-meter.js';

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
    model: 'provider-model',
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

test('all supported media uses isolated data URLs, native PDF handling and checks before releasing bounded observations', async () => {
  for (const mimeType of Object.keys(media)) {
    const order: string[] = [];
    const checks: SafetyCheck[] = [];
    let sent: any;
    let request: RequestInit | undefined;
    const analyzer = new AttachmentAnalyzer({
      apiKey: 'synthetic-provider-secret',
      safety: {
        async check(value) {
          checks.push(value);
          order.push(value.stage);
          return check().check(value);
        },
      },
      fetch: async (url, init) => {
        assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
        request = init;
        sent = JSON.parse(String(init?.body));
        order.push('media');
        return response();
      },
    });
    const result = await analyzer.analyze(input(mimeType), { signal: signal() });
    assert.deepEqual(order, ['input', 'media', 'context']);
    assert.equal(result.status, 'ready');
    assert.equal(result.text, verdict.text);
    assert.ok(result.coverage.startsWith('Partial AI observations;'));
    assert.ok(result.coverage.length <= 500);
    assert.equal(result.model, DEFAULT_MEDIA_MODEL);
    assert.equal(result.usage.totalTokens, 19);
    assert.equal(result.usage.cost, 0.004);
    assert.equal(request?.redirect, 'error');
    assert.equal(new Headers(request?.headers).get('x-enbox-usage-purpose'), 'media');
    assert.equal(sent.model, DEFAULT_MEDIA_MODEL);
    assert.equal(sent.stream, false);
    assert.equal(sent.tools, undefined);
    assert.equal(sent.messages.length, 2);
    assert.equal(sent.messages[0].role, 'system');
    assert.equal(sent.messages[1].role, 'user');
    assert.equal(sent.response_format.json_schema.strict, true);
    assert.equal(JSON.stringify(sent).includes('synthetic-provider-secret'), false);
    assert.equal(JSON.stringify(sent).includes('PRIVATE_FILENAME'), false);
    const part = sent.messages[1].content[1];
    if (mimeType === 'application/pdf') {
      assert.deepEqual(sent.plugins, [{ id: 'file-parser', pdf: { engine: 'native' } }]);
      assert.deepEqual(part, {
        type: 'file',
        file: { filename: 'attachment.pdf', file_data: `data:${mimeType};base64,${input(mimeType).data}` },
      });
    } else {
      assert.equal(sent.plugins, undefined);
      const type = mimeType.startsWith('video/') ? 'video_url' : 'image_url';
      assert.deepEqual(part, { type, [type]: { url: `data:${mimeType};base64,${input(mimeType).data}` } });
    }
    assert.equal(
      JSON.stringify(checks).includes(input(mimeType).data),
      false,
      'A text classifier must not pretend base64 is visual inspection.',
    );
  }
});

test('unsupported, oversized, forged MIME, noncanonical base64 and client configuration fail before any provider call', async () => {
  let calls = 0;
  const analyzer = new AttachmentAnalyzer({
    apiKey: 'key',
    safety: {
      async check() {
        calls++;
        throw Error('Must not run');
      },
    },
    fetch: async () => {
      calls++;
      return response();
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
    const analyzer = new AttachmentAnalyzer({
      apiKey: 'key',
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
      fetch: async () => {
        dispatched++;
        return response(
          denied === 'visual'
            ? { allowed: false, categories: ['violence'], text: '', coverage: 'Unsafe content was withheld.' }
            : verdict,
        );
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
  const fetchers = values.map(value => async () => response(value));
  fetchers.push(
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
  for (const fetcher of fetchers)
    await assert.rejects(
      new AttachmentAnalyzer({ apiKey: secret, safety: check(), fetch: fetcher }).analyze(input(), {
        signal: signal(),
      }),
      error =>
        error instanceof AttachmentAnalysisError &&
        error.code === 'unavailable' &&
        !JSON.stringify(error).includes(secret) &&
        !error.message.includes(secret),
    );
});

test('service credentials are never released or sent in inspection prompts and failed safety accounting remains available', async () => {
  const secret = 'synthetic-private-service-key';
  let calls = 0;
  const analyzer = new AttachmentAnalyzer({
    apiKey: secret,
    safety: check(),
    fetch: async () => {
      calls++;
      return response({ ...verdict, text: secret });
    },
  });
  assert.equal((await analyzer.analyze({ ...input(), question: secret }, { signal: signal() })).status, 'blocked');
  assert.equal(calls, 0);
  const result = await analyzer.analyze(input(), { signal: signal() });
  assert.equal(result.status, 'blocked');
  assert.equal(result.text, '');
  assert.equal(result.usage.totalTokens, 17);
  const failing = new AttachmentAnalyzer({
    apiKey: 'key',
    fetch: async () => response(),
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
});

test('cancellation prevents dispatch and bounds uncooperative checks, transport and response streams', async () => {
  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  const initial = new AttachmentAnalyzer({
    apiKey: 'key',
    safety: check(),
    fetch: async () => {
      calls++;
      return response();
    },
  });
  await assert.rejects(
    initial.analyze(input(), { signal: abort.signal }),
    error => error instanceof AttachmentAnalysisError && error.code === 'cancelled',
  );
  assert.equal(calls, 0);
  const hold = setInterval(() => {}, 1000);
  try {
    for (const options of [
      { safety: { check: async () => new Promise<never>(() => {}) }, fetch: async () => response() },
      { safety: check(), fetch: async () => new Promise<Response>(() => {}) },
      { safety: check(), fetch: async () => new Response(new ReadableStream()) },
      {
        safety: check(),
        fetch: async () => new Response(new ReadableStream({ cancel: async () => new Promise<void>(() => {}) })),
      },
    ])
      await assert.rejects(
        new AttachmentAnalyzer({ apiKey: 'key', timeoutMs: 10, ...options }).analyze(input(), { signal: signal() }),
        error => error instanceof AttachmentAnalysisError && error.code === 'unavailable',
      );
  } finally {
    clearInterval(hold);
  }
});

test('media inference accounting records token details while omitting filenames, bytes, questions and observations', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'key',
    fetch: async () => response({ ...verdict, text: 'PRIVATE_OBSERVATIONS' }),
  });
  try {
    const analyzer = new AttachmentAnalyzer({ apiKey: 'key', safety: check(), fetch: meter.fetch });
    await withUsageScope({ accountId: 'test-owner', operationId: 'test-media', purpose: 'answer' }, () =>
      analyzer.analyze({ ...input(), question: 'PRIVATE_QUESTION' }, { signal: signal() }),
    );
    const rows = ledger.list('test-owner').entries;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, 'media');
    assert.equal(rows[0].inputTokens, 10);
    assert.equal((rows[0].usage?.prompt_tokens_details as any).image_tokens, 4);
    assert.equal(JSON.stringify(rows).includes('PRIVATE_'), false);
    assert.equal(JSON.stringify(rows).includes(input().data), false);
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('attachment analysis surfaces valid identity document portrait boxes for images and ignores non-images or invalid boxes', async () => {
  const withPortrait = {
    ...verdict,
    documentPortrait: { detected: true, documentType: 'drivers-licence', ymin: 220, xmin: 60, ymax: 760, xmax: 360 },
  };
  const imgAnalyzer = new AttachmentAnalyzer({
    apiKey: 'key',
    safety: check(),
    fetch: async () => response(withPortrait),
  });
  const imgResult = await imgAnalyzer.analyze(input('image/jpeg'), { signal: signal() });
  assert.deepEqual(imgResult.documentPortrait, {
    detected: true,
    documentType: 'drivers-licence',
    box: { ymin: 220, xmin: 60, ymax: 760, xmax: 360 },
  });

  const pdfResult = await imgAnalyzer.analyze(input('application/pdf'), { signal: signal() });
  assert.equal(pdfResult.documentPortrait, undefined);

  const badBox = {
    ...verdict,
    documentPortrait: { detected: true, documentType: 'passport', ymin: 10, xmin: 10, ymax: 990, xmax: 990 },
  };
  const badBoxAnalyzer = new AttachmentAnalyzer({
    apiKey: 'key',
    safety: check(),
    fetch: async () => response(badBox),
  });
  const badResult = await badBoxAnalyzer.analyze(input('image/png'), { signal: signal() });
  assert.equal(badResult.documentPortrait, undefined);

  const badSchemaAnalyzer = new AttachmentAnalyzer({
    apiKey: 'key',
    safety: check(),
    fetch: async () => response({ ...verdict, documentPortrait: { detected: 'yes' } }),
  });
  await assert.rejects(
    badSchemaAnalyzer.analyze(input('image/png'), { signal: signal() }),
    error => error instanceof AttachmentAnalysisError,
  );
});
