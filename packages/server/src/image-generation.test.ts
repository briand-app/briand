import assert from 'node:assert/strict';
import test from 'node:test';
import { IMAGE_ASPECT_RATIOS, ImageGenerationError, TinfoilEhbpImageGenerator } from './image-generation.js';

test('TinfoilEhbpImageGenerator strictly fails closed with zero OpenRouter fallback and honors cancellation', async () => {
  assert.ok(IMAGE_ASPECT_RATIOS.includes('16:9'));
  const gen = new TinfoilEhbpImageGenerator();
  assert.equal(gen.model, 'unqualified-confidential-image-generation');

  await assert.rejects(
    gen.generate({ prompt: 'A cozy library at dusk', aspectRatio: '16:9' }, { signal: new AbortController().signal }),
    err => err instanceof ImageGenerationError && err.code === 'unavailable' && err.status === 503,
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    gen.generate({ prompt: 'Cancelled prompt' }, { signal: aborted.signal }),
    err => err instanceof ImageGenerationError && err.code === 'cancelled' && err.status === 408,
  );
});
