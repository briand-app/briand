import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_IMAGE_MODEL, ImageGenerationError, OpenRouterImageGenerator } from './image-generation.js';
import type { SafetyChecker } from './safety-classifier.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter, withUsageScope } from './usage-meter.js';

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=',
  'base64',
);
const allowSafety = (): SafetyChecker => ({
  async check() {
    return {
      allowed: true,
      categories: [],
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3, cost: 0.0005 },
      model: 'guard',
      version: 'test',
      durationMs: 1,
    };
  },
});

test('OpenRouterImageGenerator parses message.images, forwards image_config, and records media usage', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  let capturedBody: any;
  let capturedPurpose: string | null = null;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'secret-provider-key-0123456789',
    fetch: (async (_url, init) => {
      capturedPurpose = new Headers(init?.headers).get('x-enbox-usage-purpose');
      capturedBody = JSON.parse(String(init?.body));
      return Response.json({
        id: 'gen-img-1',
        model: 'google/gemini-3.1-flash-image',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: 'Generated artwork ready.',
              images: [
                { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}` } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 120, total_tokens: 135, cost: 0.025 },
      });
    }) as typeof fetch,
  });

  try {
    const gen = new OpenRouterImageGenerator({
      apiKey: 'secret-provider-key-0123456789',
      safety: allowSafety(),
      fetch: meter.fetch,
    });
    assert.equal(gen.model, DEFAULT_IMAGE_MODEL);

    const out = await withUsageScope(
      { accountId: 'did:example:img-owner', operationId: 'op-img-1', purpose: 'answer' },
      () =>
        gen.generate(
          { prompt: 'A cozy library at dusk', aspectRatio: '16:9' },
          { signal: new AbortController().signal },
        ),
    );
    assert.equal(out.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(out.bytes), pngBytes);
    assert.equal(out.caption, 'Generated artwork ready.');
    assert.equal(out.usage.totalTokens, 138);
    assert.equal(capturedPurpose, null); // stripped by UsageMeter after attributing
    assert.deepEqual(capturedBody.modalities, ['image', 'text']);
    assert.deepEqual(capturedBody.image_config, { aspect_ratio: '16:9' });

    const entries = ledger.list('did:example:img-owner').entries;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].purpose, 'media');
    assert.equal(entries[0].reportedCostDecimal, '0.025');
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('OpenRouterImageGenerator parses content inline_data parts and rejects non-data remote URLs or invalid bytes', async () => {
  const inlineGen = new OpenRouterImageGenerator({
    apiKey: 'key',
    fetch: (async () =>
      Response.json({
        id: 'gen-img-2',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: [
                { type: 'text', text: 'Here it is' },
                { inline_data: { mime_type: 'image/png', data: pngBytes.toString('base64') } },
              ],
            },
          },
        ],
      })) as typeof fetch,
  });
  const res = await inlineGen.generate({ prompt: 'Minimalist sketch' }, { signal: new AbortController().signal });
  assert.equal(res.mimeType, 'image/png');
  assert.equal(res.caption, 'Here it is');

  // Remote HTTPS URL must be rejected without fetching
  const remoteGen = new OpenRouterImageGenerator({
    apiKey: 'key',
    fetch: (async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { images: [{ type: 'image_url', image_url: { url: 'https://169.254.169.254/latest' } }] },
          },
        ],
      })) as typeof fetch,
  });
  await assert.rejects(
    remoteGen.generate({ prompt: 'Test remote reject' }, { signal: new AbortController().signal }),
    error => error instanceof ImageGenerationError && error.code === 'unavailable',
  );

  // Invalid binary bytes must be rejected
  const corruptGen = new OpenRouterImageGenerator({
    apiKey: 'key',
    fetch: (async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              images: [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${Buffer.from('<svg></svg>').toString('base64')}` },
                },
              ],
            },
          },
        ],
      })) as typeof fetch,
  });
  await assert.rejects(
    corruptGen.generate({ prompt: 'Test invalid image' }, { signal: new AbortController().signal }),
    error => error instanceof ImageGenerationError && error.code === 'unavailable',
  );
});

test('OpenRouterImageGenerator enforces safety checks and blocks leaked secrets', async () => {
  let fetched = 0;
  const blockedSafety: SafetyChecker = {
    async check() {
      return {
        allowed: false,
        categories: ['violence'],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'guard',
        version: 'test',
        durationMs: 1,
      };
    },
  };
  const gen = new OpenRouterImageGenerator({
    apiKey: 'top-secret-openrouter-key-12345',
    safety: blockedSafety,
    fetch: async () => {
      fetched++;
      return new Response();
    },
  });
  await assert.rejects(
    gen.generate({ prompt: 'Draw something blocked' }, { signal: new AbortController().signal }),
    error => error instanceof ImageGenerationError && error.code === 'policy-blocked',
  );
  await assert.rejects(
    gen.generate({ prompt: 'Embed top-secret-openrouter-key-12345' }, { signal: new AbortController().signal }),
    error => error instanceof ImageGenerationError && error.code === 'policy-blocked',
  );
  assert.equal(fetched, 0);
});
