import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeTinfoilChatCostMicroUsd,
  computeTinfoilSttCostMicroUsd,
  computeTinfoilTtsCostMicroUsd,
  estimateAbortedChatCostMicroUsd,
  MAX_TINFOIL_SETTLE_MICRO_USD,
  TINFOIL_MODEL_RATES,
  TINFOIL_PRICING_VERSION,
} from './tinfoil-pricing.js';

test('TINFOIL_MODEL_RATES is versioned and prices catalogued models as usage_calculated', () => {
  assert.match(TINFOIL_PRICING_VERSION, /^\d{4}-\d{2}-\d{2}\.v\d+$/);
  assert.ok(TINFOIL_MODEL_RATES['deepseek-v4-1-flash-1214']);
  assert.ok(TINFOIL_MODEL_RATES['inkling-2-small']);
  assert.ok(TINFOIL_MODEL_RATES['gpt-oss-safeguard-120b']);
  assert.ok(TINFOIL_MODEL_RATES['qwen-embed-text']);

  // deepseek-v4-1-flash-1214: $0.28/1M uncached in, $0.07/1M cached in, $0.42/1M out
  const uncached = computeTinfoilChatCostMicroUsd('deepseek-v4-1-flash-1214', {
    promptTokens: 1_000_000,
    completionTokens: 500_000,
  });
  assert.deepEqual(uncached, {
    actualMicroUsd: 280_000 + 210_000,
    costSource: 'usage_calculated',
  });

  // Cached prompt tokens get the discounted cached input rate
  const cached = computeTinfoilChatCostMicroUsd('deepseek-v4-1-flash-1214', {
    promptTokens: 1_000_000,
    cachedPromptTokens: 500_000,
    completionTokens: 0,
  });
  assert.deepEqual(cached, {
    actualMicroUsd: 140_000 + 35_000,
    costSource: 'usage_calculated',
  });

  // Embeddings usage with totalTokens only
  const embed = computeTinfoilChatCostMicroUsd('qwen-embed-text', { totalTokens: 100_000 });
  assert.deepEqual(embed, {
    actualMicroUsd: 2_000,
    costSource: 'usage_calculated',
  });

  // Zero usage produces 0 microUsd
  assert.deepEqual(
    computeTinfoilChatCostMicroUsd('deepseek-v4-1-flash-1214', { promptTokens: 0, completionTokens: 0 }),
    {
      actualMicroUsd: 0,
      costSource: 'usage_calculated',
    },
  );
});

test('computeTinfoilChatCostMicroUsd falls back to $0.60/$1.50 per 1M tokens as estimated for uncatalogued models', () => {
  const res = computeTinfoilChatCostMicroUsd('future/unknown-model-v9', {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
  });
  assert.deepEqual(res, {
    actualMicroUsd: 600_000 + 1_500_000,
    costSource: 'estimated',
  });

  // Clamped to MAX_TINFOIL_SETTLE_MICRO_USD ($2.50 = 2_500_000)
  const huge = computeTinfoilChatCostMicroUsd('future/unknown-model-v9', {
    promptTokens: 10_000_000,
    completionTokens: 10_000_000,
  });
  assert.deepEqual(huge, {
    actualMicroUsd: MAX_TINFOIL_SETTLE_MICRO_USD,
    costSource: 'estimated',
  });
});

test('computeTinfoilTtsCostMicroUsd prices by character count as usage_calculated', () => {
  // 1,000 chars @ $15/1M chars = $0.015 = 15,000 microUsd
  assert.deepEqual(computeTinfoilTtsCostMicroUsd(1_000), {
    actualMicroUsd: 15_000,
    costSource: 'usage_calculated',
  });
  assert.deepEqual(computeTinfoilTtsCostMicroUsd(0), {
    actualMicroUsd: 0,
    costSource: 'usage_calculated',
  });
});

test('computeTinfoilSttCostMicroUsd prices usage.seconds as usage_calculated and falls back to byte length as estimated', () => {
  // 60 seconds @ 3,000 microUsd/min = 3,000 microUsd
  assert.deepEqual(computeTinfoilSttCostMicroUsd(60, 1_000_000), {
    actualMicroUsd: 3_000,
    costSource: 'usage_calculated',
  });

  // Missing usage.seconds -> byte-length fallback (160,000 bytes / 16,000 B/s = 10s -> 500 microUsd)
  assert.deepEqual(computeTinfoilSttCostMicroUsd(undefined, 160_000), {
    actualMicroUsd: 500,
    costSource: 'estimated',
  });

  // Tiny non-empty audio fallback clamps minimum duration to 1s
  assert.deepEqual(computeTinfoilSttCostMicroUsd(undefined, 1_000), {
    actualMicroUsd: 50,
    costSource: 'estimated',
  });
});

test('estimateAbortedChatCostMicroUsd estimates from prompt + streamed chars as estimated', () => {
  // 4,000 prompt chars -> 1,000 tokens; 2,000 streamed chars -> 500 tokens
  // Uncatalogued fallback $0.60/$1.50: 1000*0.6 + 500*1.5 = 600 + 750 = 1350 microUsd
  assert.deepEqual(estimateAbortedChatCostMicroUsd(4_000, 2_000), {
    actualMicroUsd: 1_350,
    costSource: 'estimated',
  });

  // With catalogued model deepseek-v4-1-flash-1214 ($0.28/$0.42): 1000*0.28 + 500*0.42 = 280 + 210 = 490
  assert.deepEqual(estimateAbortedChatCostMicroUsd(4_000, 2_000, 'deepseek-v4-1-flash-1214'), {
    actualMicroUsd: 490,
    costSource: 'estimated',
  });
});
