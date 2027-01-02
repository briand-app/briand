import assert from 'node:assert/strict';
import test from 'node:test';
import {
  METERING_ERROR_CODES,
  formatMeteringErrorMessage,
  isMeteringBucket,
  isMeteringErrorCode,
  type AccountOverviewResponse,
  type MeteringBucket,
  type MeteringErrorCode,
} from './account-overview.js';
import { projectPendingMedia, quoteExternalMedia } from './external-media.js';
import {
  IMAGE_GEN_WEEKLY_ALLOWANCE_MICRO_USD,
  PRIVATE_AI_WEEKLY_ALLOWANCE_MICRO_USD,
  VIDEO_GEN_WEEKLY_ALLOWANCE_MICRO_USD,
  computeTinfoilMicroUsd,
  estimateMediaUsagePercent,
} from './tinfoil-pricing.js';

test('formatMeteringErrorMessage is strictly dollar-free and credit-free across all codes and buckets', () => {
  assert.equal(METERING_ERROR_CODES.size, 10);
  const buckets: Array<MeteringBucket | undefined> = [undefined, 'private_ai', 'image_gen', 'video_gen'];
  for (const code of METERING_ERROR_CODES as ReadonlySet<MeteringErrorCode>) {
    assert.equal(isMeteringErrorCode(code), true);
    for (const bucket of buckets) {
      const msg = formatMeteringErrorMessage(code, { bucket });
      assert.ok(msg.length > 0);
      assert.doesNotMatch(msg, /\$|\bUSD\b|\bcents?\b|\bcredits?\b/i, `${code}/${bucket} leaked currency/credits`);
    }
  }
  assert.equal(isMeteringErrorCode('LLM_CREDITS_REQUIRED'), false);
  assert.equal(isMeteringBucket('private_ai'), true);
  assert.equal(isMeteringBucket('image_gen'), true);
  assert.equal(isMeteringBucket('video_gen'), true);
  assert.equal(isMeteringBucket('unknown'), false);

  const sample: AccountOverviewResponse = {
    accountId: 'ac_0123456789abcdef0123456789abcdef',
    suspended: false,
    plan: {
      active: true,
      vmSeatActive: true,
      weekNumber: 3,
      totalWeeks: 13,
      aiExpiresAt: '2027-04-01T00:00:00.000Z',
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      weekResetsAt: '2027-01-09T00:00:00.000Z',
    },
    usage: {
      privateAi: { percent: 42, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
      imageGen: { percent: 10, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
      videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt: '2027-01-09T00:00:00.000Z' },
    },
  };
  assert.doesNotMatch(JSON.stringify(sample), /\$|\bcredits?\b|Micros/i);
});

test('computeTinfoilMicroUsd prices tokens, cached tokens, and per-request audio models accurately', () => {
  assert.equal(PRIVATE_AI_WEEKLY_ALLOWANCE_MICRO_USD, 12_500_000);
  assert.equal(IMAGE_GEN_WEEKLY_ALLOWANCE_MICRO_USD, 3_750_000);
  assert.equal(VIDEO_GEN_WEEKLY_ALLOWANCE_MICRO_USD, 7_500_000);

  // deepseek-v4-1-flash-1214: $0.60/1M input, $0.01/1M cached, $1.45/1M output
  // 1000 uncached (600) + 1000 cached (10) + 1000 output (1450) = 2060 micro-USD
  assert.equal(
    computeTinfoilMicroUsd('deepseek-v4-1-flash-1214', {
      promptTokens: 2000,
      cachedPromptTokens: 1000,
      completionTokens: 1000,
    }),
    2060,
  );
  // Cached prompt tokens clamped to promptTokens
  assert.equal(
    computeTinfoilMicroUsd('deepseek-v4-1-flash', {
      promptTokens: 1000,
      cachedPromptTokens: 5000,
      completionTokens: 0,
    }),
    10,
  );
  // Audio flat-rate models
  assert.equal(computeTinfoilMicroUsd('whisper-large-v3-turbo'), 10_000);
  assert.equal(computeTinfoilMicroUsd('voxtral-tts'), 2_000);
  assert.equal(computeTinfoilMicroUsd('qwen-embed-text', { promptTokens: 500 }), 10);
  assert.equal(computeTinfoilMicroUsd('unknown-model', { promptTokens: 1000, completionTokens: 1000 }), 2050);
  assert.equal(
    computeTinfoilMicroUsd('deepseek-v4-1-flash-1214', { promptTokens: -10, completionTokens: Number.NaN }),
    0,
  );
});

test('estimateMediaUsagePercent and projectPendingMedia attach weekly % against $3.75 image / $7.50 video', () => {
  assert.equal(estimateMediaUsagePercent('image', 50_000), 1.3);
  assert.equal(estimateMediaUsagePercent('video', 300_000), 4);
  assert.equal(estimateMediaUsagePercent('video', 1_600_000), 21.3);
  assert.equal(estimateMediaUsagePercent('image', 100), 0.1);
  assert.equal(estimateMediaUsagePercent('image', 0), 0);
  assert.equal(estimateMediaUsagePercent('video', -5), 0);

  const imgQuote = quoteExternalMedia({
    kind: 'image',
    model: 'google/gemini-nano-banana-3',
    aspectRatio: '1:1',
  });
  const projected = projectPendingMedia({
    requestId: 'req-1',
    revision: 1,
    draft: {
      kind: 'image',
      prompt: 'A sailboat',
      model: imgQuote.model,
      filename: 'boat.png',
      aspectRatio: imgQuote.aspectRatio,
      resolution: imgQuote.resolution,
      quote: imgQuote,
    },
  });
  assert.equal(projected.estimatedUsagePercent, 1.3);
  assert.equal(projected.draft.estimatedUsagePercent, 1.3);
});
